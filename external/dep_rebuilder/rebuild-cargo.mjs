// Rebuild one crates.io version in the sandbox and compare it with the .crate the registry
// serves. A crate is a source archive: `cargo publish` packs the files of the repository,
// writes a normalised Cargo.toml (the original stays as Cargo.toml.orig), a Cargo.lock and
// .cargo_vcs_info.json, which names the commit it packed. Rebuilding it is running that same
// step, `cargo package`, on that commit (cargo-sandbox.sh) with the cargo of the time.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { parse as parseToml } from 'smol-toml';
import { tgzFiles, failureLine, CLONE_IMAGE } from '../source_analysis/rebuildNpm.mjs';
import { resolveRepo } from '../source_analysis/sourceRepos.mjs';
import { lsRemoteTags, identityOf } from '../source_analysis/sourceIdentity.mjs';
import { sandboxArgs, runPhase, removeTree, CONTAINER_CLI, LIMITS } from './sandbox.mjs';
import { boundedLog } from './rebuild.mjs';

const CARGO_LOCATE = fs.readFileSync(new URL('./cargo-locate.js', import.meta.url), 'utf8');
if (CARGO_LOCATE.includes("'")) throw new Error('cargo-locate.js must not contain a single quote: it is passed to node -e in single quotes');
export const CARGO_SCRIPT = fs.readFileSync(new URL('./cargo-sandbox.sh', import.meta.url), 'utf8').replace('__CARGO_LOCATE__', () => CARGO_LOCATE);
// git, curl, tar with xz and node (cargo-locate.js) are all it needs; the image the npm builds clone with has them
export const CARGO_IMAGE = CLONE_IMAGE;
const MAX_CRATE_BYTES = 256 * 2 ** 20; // the host reads the rebuilt crate into memory to compare it
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const isCommit = (c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c);
const plainPath = (d) => typeof d === 'string' && /^[\w.@/-]+$/.test(d) && !d.split('/').includes('..') && !d.startsWith('/');
// Name and version end up in addresses, in file names and in the sandbox's environment.
export const isCrateName = (n) => typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(n);
export const isCrateVersion = (v) => typeof v === 'string' && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(v) && v.length <= 64;

// crates.io asks for at most one request per second per client, and for a client that names itself.
let apiNext = 0;
async function apiSlot() {
  const at = Math.max(Date.now(), apiNext);
  apiNext = at + 1100;
  if (at > Date.now()) await new Promise(res => setTimeout(res, at - Date.now()));
}

/**
 * What the registry says of one version: { checksum, published, crateUrl }. Throws 'HTTP 404'
 * (as the last words of the message) when crates.io does not have it.
 */
export async function fetchCrateVersion(name, version, fetchImpl = fetch) {
  await apiSlot();
  const url = `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(60000), headers: { 'user-agent': 'walletscrutiny-dep-rebuilder' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const v = (await r.json())?.version || {};
  return {
    checksum: /^[0-9a-f]{64}$/.test(v.checksum || '') ? v.checksum : null,
    published: /^\d{4}-\d\d-\d\dT/.test(v.created_at || '') ? v.created_at : null,
    crateUrl: `https://static.crates.io/crates/${encodeURIComponent(name)}/${encodeURIComponent(name)}-${encodeURIComponent(version)}.crate`,
  };
}

// Rust has shipped a stable release every 42 days since 1.1 (2015-06-25); the release manifests
// agree from 1.20 on. A release whose day has not come yet is not asked for.
const RUST_1_1 = Date.UTC(2015, 5, 25), CYCLE_MS = 42 * 24 * 3600 * 1000;
export const OLDEST_CARGO = 31; // 1.31, December 2018
/** The stable Rust (so cargo) minor that was current on a day: 75 for 1.75. */
export function rustMinorAt(when, now = Date.now()) {
  const day = new Date(when).getTime();
  const t = Number.isFinite(day) ? Math.min(day, now) : now; // no day that can be read: today's
  return Math.max(OLDEST_CARGO, Math.floor((t - RUST_1_1) / CYCLE_MS) + 1);
}
// Which cargo the publisher ran is not recorded anywhere. The stable one of the day is tried
// first; then newer ones (the beta and nightly of that day are the next two releases) and older
// ones. What differs between them is how the normalised Cargo.toml is written (the order of its
// tables and keys), and that changes every few releases only: two steps each way first.
const CARGO_TRIES = [0, 2, -2, 1, -1, -4];
/**
 * The cargo minors to package with, in order, for a crate published on a day. None that is not released yet.
 * `pinned`: the release the repository names for itself (pinnedMinor), tried before the others.
 */
export function cargoMinorsFor(published, now = Date.now(), pinned = null) {
  const guess = rustMinorAt(published || now, now), newest = rustMinorAt(now, now);
  return [...new Set([pinned, ...CARGO_TRIES.map(d => guess + d)].filter(m => Number.isInteger(m) && m >= OLDEST_CARGO && m <= newest))];
}
/**
 * The minor of the Rust release a repository pins in rust-toolchain.toml (81 for "1.81" or "1.81.0"),
 * as the clone step reports it, else null. A publisher who keeps such a file packs with that cargo
 * whatever the day: it can be years behind. A channel name or a nightly says no release, and is not used.
 */
export function pinnedMinor(said) {
  const m = /^1\.(\d{1,3})(?:\.\d{1,3})?$/.exec(String(said ?? '').trim());
  return m ? Number(m[1]) : null;
}

/**
 * What a crate says of where it came from: { commit, dir } of .cargo_vcs_info.json (null each
 * when it has none or says something else than a commit and a plain path). The publisher's
 * word, as the gitHead of an npm package is.
 */
export function vcsInfoOf(files) {
  const raw = files.get('.cargo_vcs_info.json');
  if (!raw || raw.length > 65536) return { commit: null, dir: null };
  try {
    const j = JSON.parse(raw.toString('utf8'));
    const dir = typeof j.path_in_vcs === 'string' && j.path_in_vcs !== '' && plainPath(j.path_in_vcs) ? j.path_in_vcs.replace(/\/+$/, '') : null;
    return { commit: isCommit(j.git?.sha1) ? j.git.sha1 : null, dir };
  } catch { return { commit: null, dir: null }; }
}

/**
 * The files of a crate, as tgzFiles reads them, for an archive cargo reads the same way.
 * Throws on a second gzip member or anything else after the first: cargo unpacks the first
 * member only, the reader here all of them, so files could be compared that no build ever
 * sees. And on a link entry, which a crate does not have.
 */
export function crateFiles(buf) {
  const flags = buf[3];
  let at = 10; // the gzip header: fixed part, then what the flags say follows
  if (buf.length < 18 || buf[0] !== 0x1f || buf[1] !== 0x8b || buf[2] !== 8) throw new Error('Not a gzip file');
  if (flags & 4) at += 2 + (at + 2 <= buf.length ? buf.readUInt16LE(at) : 0);
  for (const named of [8, 16]) if (flags & named) { while (at < buf.length && buf[at] !== 0) at++; at++; }
  if (flags & 2) at += 2;
  if (at >= buf.length) throw new Error('Not a gzip file');
  const { engine } = zlib.inflateRawSync(buf.subarray(at), { info: true, maxOutputLength: 1024 * 2 ** 20 });
  if (at + engine.bytesWritten + 8 !== buf.length) throw new Error('Not a plain crate: more than one gzip member, or data after it');
  return tgzFiles(buf, { bodies: true, links: false });
}

// Files `cargo package` writes itself and no build of a dependant reads: Cargo.lock of a
// dependency is ignored by cargo (only `cargo install --locked` of the crate itself reads it),
// and .cargo_vcs_info.json is a record. Without a Cargo.lock in the repository, the one cargo
// writes holds the newest versions of the day it runs, so the publisher's cannot be had again.
export const NOT_READ = ['Cargo.lock', '.cargo_vcs_info.json'];

const lf = (b) => b.toString('latin1').replace(/\r\n/g, '\n');

// The Cargo.toml of a crate is written by cargo when it packs, and each cargo writes it its own
// way: the comment at the top, the layout of arrays, how table names are quoted. So that file is
// also compared as data. Two differences in the data are known not to change what a dependant
// builds, and are let through (the note names them):
//   - the order of the entries of a target list ([[bin]], [[example]], [[test]], [[bench]]): the
//     nightly cargo of April and May 2024 listed the targets it found in the order the
//     publisher's disk gave the files (rust-lang/cargo#13989 sorts them since). A target is
//     known by its name; the same entries in another order are the same targets.
//   - package.resolver: cargo takes the resolver of the top-level package only and ignores the
//     one a dependency names (Cargo reference, "Resolver versions").
// Everything else that differs in the data is a difference: dependencies, features, the build
// script, the edition.
// The comparison is only as good as the parser agrees with cargo's. A file with a multi-line
// string (three quotes in a row, anywhere) is therefore not compared as data at all: that is
// where smol-toml 1.9.1 reads other than cargo (in """build.rs\<line break>"""" it loses the
// quote that belongs to the value), and no manifest that needed this comparison so far had one.
const TARGET_LISTS = ['bin', 'example', 'test', 'bench'];
const MAX_MANIFEST_BYTES = 2 ** 20;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); // bytes that are no text are no manifest
// (a byte order mark stays in the text and is refused below: cargo writes none, and not every cargo reads past one)
const manifestOf = (buf) => {
  const text = utf8.decode(buf);
  if (text.startsWith('\uFEFF')) throw new Error('byte order mark');
  if (text.includes('"""') || text.includes("'''")) throw new Error('multi-line string');
  return parseToml(text, { integersAsBigInt: true });
};

// One spelling per value: the keys of a table sorted (a table has no order), an integer never the same as a float.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v instanceof Date) return `date:${JSON.stringify(v.toISOString())}`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  if (typeof v === 'bigint') return `int:${v}`;
  if (typeof v === 'number') return `float:${Object.is(v, -0) ? '-0' : v}`;
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return String(v);
  throw new Error('not a TOML value');
}

/**
 * Whether two Cargo.toml files that differ as text say the same: null when they do not (or when
 * one of them cannot be read as TOML), else the list of what differs in the data and builds the
 * same, of 'target-order' and 'resolver'. An empty list: the same data, written differently.
 */
export function manifestSameData(want, got) {
  if (want.length > MAX_MANIFEST_BYTES || got.length > MAX_MANIFEST_BYTES) return null;
  try {
    const [a, b] = [want, got].map(manifestOf);
    const same = () => canonical(a) === canonical(b);
    if (same()) return [];
    const why = [];
    // The resolver a package names: one cargo knows ("1", "2", "3"), or none. Any other value there is a difference like any other.
    const names = (doc) => Boolean(doc.package) && typeof doc.package === 'object' && !Array.isArray(doc.package) && 'resolver' in doc.package;
    const resolver = (doc) => (names(doc) ? doc.package.resolver : null);
    const known = (doc) => !names(doc) || ['1', '2', '3'].includes(doc.package.resolver);
    if (resolver(a) !== resolver(b) && known(a) && known(b)) {
      why.push('resolver');
      for (const doc of [a, b]) if (names(doc)) delete doc.package.resolver;
      if (same()) return why;
    }
    const sorted = (list) => list.map(e => [canonical(e), e]).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, e]) => e);
    for (const doc of [a, b]) for (const k of TARGET_LISTS) if (Array.isArray(doc[k])) doc[k] = sorted(doc[k]);
    return same() ? ['target-order', ...why] : null;
  } catch { return null; }
}

/**
 * Compare the registry's crate with ours, file by file. Throws when one of them is not a plain
 * archive. `lineEndings`: files that are equal once CRLF reads as LF (a Windows checkout was
 * published); as for npm packages these count as reproduced, and the note says so.
 */
export function compareCrates(registryBuf, rebuiltBuf) {
  const read = (buf, whose) => { try { return crateFiles(buf); } catch (e) { throw new Error(`${whose} crate: ${e.message}`); } };
  const want = read(registryBuf, 'The registry\'s'), got = read(rebuiltBuf, 'The rebuilt');
  const all = [...new Set([...want.keys(), ...got.keys()])].sort();
  const differs = (f) => !want.has(f) || !got.has(f) || !got.get(f).equals(want.get(f));
  const real = (f) => !NOT_READ.includes(f);
  const both = all.filter(f => real(f) && want.has(f) && got.has(f) && differs(f));
  // (the manifest only when it also reads the same: a line ending inside one of its strings is part of a value)
  const lineEndings = both.filter(f => lf(want.get(f)) === lf(got.get(f)) && (f !== 'Cargo.toml' || manifestSameData(want.get(f), got.get(f))?.length === 0));
  // the crate's own manifest, when it differs by more than line endings: the same as data, or not (manifestSameData)
  const manifest = both.includes('Cargo.toml') && !lineEndings.includes('Cargo.toml') ? manifestSameData(want.get('Cargo.toml'), got.get('Cargo.toml')) : null;
  return {
    identical: sha256(registryBuf) === sha256(rebuiltBuf),
    files: want.size,
    missing: all.filter(f => real(f) && want.has(f) && !got.has(f)),
    extra: all.filter(f => real(f) && !want.has(f) && got.has(f)),
    changed: both.filter(f => !lineEndings.includes(f) && !(manifest && f === 'Cargo.toml')),
    lineEndings,
    manifest, // null, or why Cargo.toml counts as the same although its text differs
    notRead: all.filter(f => !real(f) && differs(f)), // of NOT_READ, the ones that differ or are on one side only
  };
}

/** The note of a comparison that counts as reproduced, else null. What differs is said, so the claim stays exact. */
export function crateReproducedNote(cmp) {
  if (cmp.missing.length || cmp.extra.length || cmp.changed.length) return null;
  if (cmp.identical) return 'Byte-identical crate';
  const n = cmp.lineEndings.length;
  const endings = n ? ` apart from line endings in ${n} ${n === 1 ? 'file' : 'files'}` : '';
  if (!cmp.notRead.length && !cmp.manifest) return n ? `All ${cmp.files} files identical${endings}` : `All ${cmp.files} files identical; archive metadata differs`;
  const manifest = cmp.manifest ? `; ${manifestNote(cmp.manifest)}` : '';
  const notRead = cmp.notRead.length ? `; ${cmp.notRead.join(' and ')} ${cmp.notRead.length === 1 ? 'differs' : 'differ'} (written by cargo, not read when the crate is a dependency)` : '';
  return `All other files identical${endings}${manifest}${notRead}`;
}

const MANIFEST_DIFFERENCE = {
  'target-order': 'the order of a target list (the same targets)',
  resolver: 'resolver (ignored when the crate is a dependency)',
};
/** What manifestSameData found, in words. */
function manifestNote(why) {
  if (!why.length) return 'Cargo.toml holds the same data, written as another cargo writes it';
  return `Cargo.toml holds the same data apart from ${why.map(w => MANIFEST_DIFFERENCE[w]).join(' and ')}`;
}

/**
 * The line of a cargo log that says why it failed: its last `error` line (the one that ended
 * the run) with the causes it gives below ("Caused by:"), else what failureLine finds.
 */
export function cargoFailureLine(log) {
  const lines = String(log).split('\n').map(l => l.trim());
  const at = lines.findLastIndex(l => /^error(\[\w+\])?:/.test(l));
  if (at < 0) return failureLine(log);
  const parts = [lines[at]];
  for (let i = at + 1; i < lines.length && i < at + 40; i++) {
    if (/^(error|warning)(\[\w+\])?:|^=== phase /.test(lines[i])) break;
    if (lines[i] === 'Caused by:') { const cause = lines.slice(i + 1).find(Boolean); if (cause) parts.push(cause); }
    else if (parts.length === 1 && lines[i] && i === at + 1) parts.push(lines[i]); // the line under the error says what it is about
  }
  return [...new Set(parts)].join(': ');
}

/** One line on why a comparison failed, naming at most three files per kind. */
export function crateDiffNote(cmp) {
  const list = (a) => a.slice(0, 3).join(', ') + (a.length > 3 ? ` and ${a.length - 3} more` : '');
  const parts = [];
  if (cmp.changed.length) parts.push(`${cmp.changed.length} of ${cmp.files} files differ (${list(cmp.changed)})`);
  if (cmp.missing.length) parts.push(`${cmp.missing.length} missing (${list(cmp.missing)})`);
  if (cmp.extra.length) parts.push(`${cmp.extra.length} extra (${list(cmp.extra)})`);
  return parts.join('; ');
}

/**
 * Repository of a crate (the registry's, cached in db.sources) and the tag of this version, for
 * a crate that names no commit itself. `unlisted` as in rebuild.mjs sourceOf.
 */
export async function cargoSourceOf(db, name, version, { resolve = resolveRepo, lsRemote = lsRemoteTags } = {}) {
  let src = db.prepare(`SELECT repo_url FROM sources WHERE ecosystem = 'cargo' AND name = ?`).get(name);
  if (!src) {
    const r = await resolve({ ecosystem: 'cargo', name, version });
    db.prepare(`INSERT OR REPLACE INTO sources (ecosystem, name, repo_url) VALUES ('cargo', ?, ?)`).run(name, r.url || null);
    src = { repo_url: r.url || null };
  }
  if (!src.repo_url) return null;
  return {
    repoUrl: src.repo_url,
    // asked only when the crate names no commit (rebuildCargo): most do
    tagOf: async () => {
      let unlisted = null;
      const tags = await lsRemote(src.repo_url).catch((e) => { unlisted = e.message || 'git ls-remote failed'; return null; });
      const id = identityOf({ ecosystem: 'cargo', name, version }, tags, null);
      return { ref: id.tag || (isCommit(id.commit) ? id.commit : null), commit: isCommit(id.commit) ? id.commit : null, unlisted };
    },
  };
}

/**
 * Never throws for a failed build, only for a registry the host cannot reach. The row's `phase`
 * says where a failure happened: source, clone, package (the steps that need the network, which
 * the service tries a second time later) or compare. `unsupported`: crates.io does not have the
 * version (a git or path dependency), so there is nothing to compare with.
 */
export async function rebuildCargo({ name, version, source, workRoot, fetchImpl = fetch, cli = CONTAINER_CLI, limits = LIMITS, now = Date.now }) {
  const skip = (note) => ({ ecosystem: 'cargo', name, version, result: 'unsupported', note, phase: 'source', seconds: 0 });
  if (!isCrateName(name) || !isCrateVersion(version)) return skip('Not a crates.io name and version');
  let facts;
  try { facts = await fetchCrateVersion(name, version, fetchImpl); } catch (e) {
    if (/HTTP 404$/.test(e.message)) return skip('Not on crates.io');
    throw e;
  }
  const slug = `cargo+${name}@${version.replace(/[^a-zA-Z0-9.-]/g, '_')}`; // (+: no npm package's work folder has it before the @)
  const dir = path.join(workRoot, slug);
  removeTree(dir);
  try {
    return await rebuildIn(dir, { name, version, source, facts, slug, fetchImpl, cli, limits, now });
  } catch (e) {
    removeTree(dir); // nothing of a build that could not be judged stays on disk
    throw e;
  }
}

async function rebuildIn(dir, { name, version, source, facts, slug, fetchImpl, cli, limits, now }) {
  const workDir = path.join(dir, 'work'), outDir = path.join(dir, 'out');
  fs.mkdirSync(workDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(dir, 'build.log');
  const t0 = Date.now();

  const r = await fetchImpl(facts.crateUrl, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${facts.crateUrl}: HTTP ${r.status}`);
  const registryBuf = Buffer.from(await r.arrayBuffer());
  const x = sha256(registryBuf);
  if (facts.checksum && facts.checksum !== x) throw new Error(`${name}@${version}: the downloaded crate does not have the registry's checksum`);
  const artifact = `${name}-${version}.crate`;
  const row = { ecosystem: 'cargo', name, version, sha256: x, artifact, commit: null, ref: null, repoUrl: source?.repoUrl || null, toolchain: null, sandbox: 'clone+package: network, no code of the repository runs', log: logFile };
  const done = (result, note, phase = null) => {
    removeTree(workDir);
    return { ...row, result, note, phase, seconds: Math.round((Date.now() - t0) / 1000) };
  };

  let published;
  try { published = crateFiles(registryBuf); } catch (e) { return done('failed', `The registry's crate could not be read: ${String(e.message).slice(0, 120)}`, 'compare'); }
  if (!source?.repoUrl) return done('failed', 'No source repository found for this crate');
  const vcs = vcsInfoOf(published);
  let ref = vcs.commit;
  if (!ref) {
    const tag = await source.tagOf();
    if (!tag.ref) {
      return tag.unlisted
        ? done('failed', `The source repository could not be read: ${tag.unlisted.slice(0, 160)}`, 'source')
        : done('failed', 'The crate names no commit, and the repository has no tag for this version');
    }
    ref = tag.ref; row.commit = tag.commit;
  } else row.commit = vcs.commit;
  row.ref = ref;
  fs.writeFileSync(logFile, `== ${name}@${version} registry sha256 ${x}\n== image ${CARGO_IMAGE}\n== published ${facts.published || 'unknown'}\n`);
  // No commit record: the published crate was packed where cargo saw no git repository (cargo-sandbox.sh packs that way too).
  const outsideGit = !published.has('.cargo_vcs_info.json');
  const env = { REPO: source.repoUrl, REF: ref, NAME: name, VERSION: version, DIR: vcs.dir || '', NOGIT: outsideGit ? '1' : '' };
  const cname = `dr-${process.pid}-${slug.replace(/[^a-zA-Z0-9.-]/g, '_')}`.slice(0, 100);
  const runIn = (phase, more = {}) => {
    fs.appendFileSync(logFile, `\n=== phase ${phase}${more.CARGOV ? ` with cargo ${more.CARGOV}` : ''} (network, no code of the repository runs)\n`);
    const name2 = `${cname}-${phase}`;
    const out = phase === 'package' ? outDir : null;
    return runPhase({
      cli, name: name2, logFile, workDir, outDir: out, limits,
      args: sandboxArgs({ image: CARGO_IMAGE, name: name2, workDir, outDir: out, env: { ...env, ...more, PHASE: phase }, network: 'default', cli, limits, script: CARGO_SCRIPT }),
    });
  };
  const stopped = (run, phase) => run.timedOut ? done('failed', `The ${phase} step did not finish in ${limits.phaseMs / 60000} minutes`, phase)
    : run.tooBig ? done('failed', `The ${phase} step used more than ${Math.round(limits.diskBytes / 2 ** 30)} GB of disk`, phase)
      : run.code !== 0 ? done('failed', `${phase} failed: ${failureLine(boundedLog(logFile)).slice(0, 160)}`, phase) : null;

  let run = await runIn('clone');
  if (stopped(run, 'clone')) return stopped(run, 'clone');
  // What the clone step says (cargo-sandbox.sh): whole lines, the last of each.
  const said = (what) => boundedLog(logFile).split('\n').filter(l => l.startsWith(what)).pop()?.slice(what.length);
  const cloned = /^[0-9a-f]{40}(?= |$)/.exec(said('commit ') || '')?.[0];
  if (cloned) row.commit = cloned;
  const at = said('== package directory: ');
  if (at != null && !plainPath(at)) return done('failed', 'The source repository does not have exactly one crate of this name at that commit');
  if (at) env.DIR = at === '.' ? '' : at;
  // The cargo of the publish day and its neighbours; before them the release the repository pins, when it pins one.
  const pinned = pinnedMinor(said('== toolchain file: '));
  const minors = cargoMinorsFor(facts.published, now(), pinned);
  fs.appendFileSync(logFile, `== cargo to try: ${minors.map(m => `1.${m}`).join(', ')}${minors[0] === pinned ? ` (1.${pinned} is the one the repository pins)` : ''}\n`);

  // Packaged with one cargo after the other until the crate is the published one. Else the
  // closest one is judged (fewest files that differ); when none packed, the first failure.
  // A Cargo.toml that only says the same (manifestSameData) does not end the search: another
  // cargo may write the very file, and that try is then the one judged.
  const differing = (c) => c.changed.length + c.missing.length + c.extra.length;
  const distance = (c) => [differing(c), c.manifest ? 1 + c.manifest.length : 0];
  const closer = (c, than) => { const [a, b] = [distance(c), distance(than)]; return a[0] !== b[0] ? a[0] < b[0] : a[1] < b[1]; };
  const packedFile = path.join(outDir, artifact), packedOutsideGit = path.join(outDir, `${name}-${version}.nogit.crate`);
  // Whatever is in the output directory: only a regular file is read, and only up to the size limit.
  const unreadable = (file) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return 'The package step left something other than a file as its crate';
    if (stat.size > MAX_CRATE_BYTES) return `The rebuilt crate is larger than ${MAX_CRATE_BYTES / 2 ** 20} MB`;
    return null;
  };
  let cmp = null, how = '', firstFailure = null;
  for (const minor of minors) {
    for (const f of [packedFile, packedOutsideGit]) removeTree(f); // of the try before, or whatever else has that name
    run = await runIn('package', { CARGOV: `1.${minor}` });
    // This try's part of the log. A log that outgrew its limit was cut in the middle (boundedLog) and may
    // have lost the line this try starts with: then the cargo is named as it was asked for.
    const text = boundedLog(logFile), from = text.lastIndexOf(`\n=== phase package with cargo 1.${minor} (`), tryLog = text.slice(Math.max(0, from));
    const cargoUsed = `cargo ${(from >= 0 && /^== cargo (\d[\w.-]{0,30})(?= |$)/m.exec(tryLog)?.[1]) || `1.${minor}`}`;
    const fail = (note, phase = 'package') => { firstFailure ??= { note, phase, toolchain: cargoUsed }; };
    if (run.timedOut || run.tooBig) {
      if (cmp) break; // a crate of an earlier try was compared: that is the result, not this try's end
      row.toolchain = cargoUsed;
      return stopped(run, 'package');
    }
    if (run.code !== 0 || !fs.readdirSync(outDir).includes(artifact)) { fail(`package failed: ${cargoFailureLine(tryLog).slice(0, 160)}`); continue; }
    if (unreadable(packedFile)) { fail(unreadable(packedFile)); continue; }
    let c, saying = '';
    try { c = compareCrates(registryBuf, fs.readFileSync(packedFile)); } catch (e) { fail(`The crates could not be compared: ${String(e.message).slice(0, 120)}`, 'compare'); continue; }
    // the same packed outside git, for a published crate that was: judged when it is closer; unreadable, it changes nothing
    if (outsideGit && !(crateReproducedNote(c) && !c.manifest) && fs.readdirSync(outDir).includes(path.basename(packedOutsideGit)) && !unreadable(packedOutsideGit)) {
      try {
        const c2 = compareCrates(registryBuf, fs.readFileSync(packedOutsideGit));
        if (closer(c2, c)) { c = c2; saying = ', packed outside git as the published crate was'; }
      } catch { /* the first comparison stands */ }
    }
    fs.appendFileSync(logFile, `== comparison with ${cargoUsed}${saying} ${JSON.stringify({ ...c, missing: c.missing.slice(0, 50), extra: c.extra.slice(0, 50), changed: c.changed.slice(0, 50), lineEndings: c.lineEndings.slice(0, 50) }).slice(0, 20000)}\n`);
    if (!cmp || closer(c, cmp)) { cmp = c; how = saying; row.toolchain = cargoUsed; }
    if (crateReproducedNote(c) && !c.manifest) break;
  }
  if (!cmp) { row.toolchain = firstFailure.toolchain; return done('failed', firstFailure.note, firstFailure.phase); }
  const ok = crateReproducedNote(cmp);
  if (ok) return done('reproduced', `${ok}${how}`);
  return done('failed', `Rebuilt tarball differs${how}: ${crateDiffNote(cmp)}`.slice(0, 400), 'compare');
}
