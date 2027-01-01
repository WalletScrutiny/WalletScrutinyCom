/**
 * Test 7d: the build's own download list (issue 1000, step 2; JavaScript: issue 1045).
 *
 * A reproducible build verification may carry `build-lock.json` as an output
 * file (`["output-file", "build-lock.json", <sha256>]`, see
 * scripts/rb/README.md for the format): every artifact the verifier's Gradle
 * build downloaded, written by scripts/rb/ws-buildlock.sh. Gradle's own
 * resolution (test 7b) lists what the build files ask for; this file lists
 * what the build really fetched, so modules only it knows get the same
 * known-vulnerability check (test 10) as every other row. The same goes for
 * its JavaScript packages (`npm` entries, ws-buildlock.sh 0.4.0 and later) and
 * its Dart and Rust packages (`pub` and `cargo` entries, 0.5.0 and later).
 *
 * The file is fetched by its sha256 from files.nostr.info and read only when
 * the hash matches; a copy that matched is kept next to the database
 * (buildLockDir) and read first next time. Its app, version and platform must be the verification
 * event's: a file of another build is reported and not used, so an old list
 * can neither add nor hide advisories. Nor is a file that does not say which
 * build it is (schema 1, or a field left null): "not tied to a build". Only
 * the verifiers listed in config.mjs (BUILD_LOCK_VERIFIERS) count: another
 * key's file is reported and never downloaded. An output file named like one
 * (`build-lock (1).json`) is reported as misnamed and never downloaded.
 *
 * Runs on the host: it reads JSON, nothing of the repository runs.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { DEFAULT_BRANCH_REF, BUILD_LOCK_VERIFIERS } from '../config.mjs';
import { berryResolution, queryName, uncheckableReason } from './osv.mjs';
import { COUNTED_TARGETS, buildLockLockfile, targetOfLockfileInRepository } from '../products.mjs';

export const BLOSSOM_SERVER = 'https://files.nostr.info';
export const BUILD_LOCK_LOCKFILE = 'build-lock.json';
const REQUEST_TIMEOUT_MS = 30000;
const MAX_BYTES = 64 * 1024 * 1024;
// how many module names a stored difference keeps; the counts stay exact
const LIST_LIMIT = 200;

const sha256Of = (buf) => createHash('sha256').update(buf).digest('hex');

/** Where the hash-checked copies are kept: build-locks/ next to the database. */
export const buildLockDir = (db) => process.env.SOURCE_ANALYSIS_BUILD_LOCK_DIR || path.join(path.dirname(db.name), 'build-locks');

/**
 * The file with this sha256: the kept copy, else files.nostr.info. Returns
 * { text } when the bytes match, { mismatch: actual } when the server sent
 * something else (nothing of it is read or kept), { problem } when asking
 * again this pass will not help and the release must not stay unchecked for
 * it: the server does not have it ('not-found'), refuses it (another 4xx,
 * 'unavailable'; both asked for again a day later, buildLockRetryDue), or it
 * is larger than MAX_BYTES ('too-large', not read past the limit). Throws
 * on a network error, 429 or 5xx: the analysis fails and runs again next
 * pass, rather than storing a result without the build's rows.
 */
export async function loadBuildLock(sha256, { dir, fetchImpl = globalThis.fetch, server = BLOSSOM_SERVER } = {}) {
  const kept = path.join(dir, `${sha256}.json`);
  try {
    const buf = fs.readFileSync(kept);
    if (sha256Of(buf) === sha256) return { text: buf.toString('utf8'), source: 'kept' };
  } catch { /* not kept yet */ }
  const response = await fetchImpl(`${server}/${sha256}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (response.status === 404) return { problem: 'not-found' };
  if (response.status >= 400 && response.status < 500 && response.status !== 429) return { problem: 'unavailable', status: response.status };
  if (!response.ok) throw new Error(`build-lock.json ${sha256.slice(0, 12)}: ${server} answered HTTP ${response.status}`);
  const buf = await readCapped(response, MAX_BYTES);
  if (!buf) return { problem: 'too-large' };
  const actual = sha256Of(buf);
  if (actual !== sha256) return { mismatch: actual };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${kept}.tmp`, buf);
  fs.renameSync(`${kept}.tmp`, kept);
  return { text: buf.toString('utf8'), source: 'fetched' };
}

// The body, or null once it is larger than max (read no further).
async function readCapped(response, max) {
  if (Number(response.headers?.get?.('content-length')) > max) return null;
  if (!response.body?.getReader) {
    const buf = Buffer.from(await response.arrayBuffer());
    return buf.length > max ? null : buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * What a file says about itself, or { problem: 'not-a-build-lock' } when it
 * is not one ws-buildlock.sh wrote.
 */
export function parseBuildLock(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return { problem: 'not-a-build-lock' }; }
  if (!doc || typeof doc !== 'object' || doc.tool !== 'ws-buildlock' || !Array.isArray(doc.artifacts)) return { problem: 'not-a-build-lock' };
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    schema: Number(doc.schema) || null,
    toolVersion: str(doc.version),
    appId: doc.schema >= 2 ? str(doc.appId) : null,
    appVersion: doc.schema >= 2 ? str(doc.appVersion) : null,
    platform: doc.schema >= 2 ? str(doc.platform) : null,
    commit: doc.schema >= 2 ? str(doc.commit) : null,
    generatedAt: str(doc.generatedAt),
    artifacts: doc.artifacts.filter(a => a && typeof a === 'object'),
    // the release's JavaScript lockfiles and whether the build left them as committed (0.4.0 and later)
    jsLockfiles: (Array.isArray(doc.jsLockfiles) ? doc.jsLockfiles : [])
      .filter(j => j && typeof j.path === 'string' && j.path)
      .map(j => ({ path: j.path, sameAsCommitted: typeof j.sameAsCommitted === 'boolean' ? j.sameAsCommitted : null })),
  };
}

/**
 * Whether a file belongs to the build its event verifies: 'ok', 'another-build'
 * with the fields that differ, or 'not-tied' when the file does not say
 * (schema 1, or a field the script did not pass).
 */
export function matchBuild(file, ref) {
  const fields = [['appId', 'appId'], ['appVersion', 'version'], ['platform', 'platform']];
  if (fields.some(([f]) => file[f] === null)) return { match: 'not-tied' };
  const differ = fields
    .filter(([f, r]) => String(file[f]).toLowerCase() !== String(ref[r] ?? '').trim().toLowerCase())
    .map(([f, r]) => ({ field: f, file: file[f], event: ref[r] ?? null }));
  return differ.length ? { match: 'another-build', differ } : { match: 'ok' };
}

/** group:artifact@version -> the module's artifacts (jar, aar, pom, module), from the gradle entries. */
export function gradleModules(artifacts) {
  const modules = new Map();
  for (const a of artifacts) {
    if (a.ecosystem !== 'gradle' || typeof a.name !== 'string' || !a.name.includes(':') || !a.version) continue;
    const key = `${a.name}@${a.version}`;
    if (!modules.has(key)) modules.set(key, { name: a.name, version: String(a.version), files: [] });
    modules.get(key).files.push({ file: a.file || null, sha256: a.sha256 || null });
  }
  return modules;
}

/**
 * name@version -> the JavaScript package, from the npm entries, with the
 * files of the checkout it was read from (`from`). A package from git or a
 * URL is not the registry package of the same name and version (a fork may
 * claim both): it is kept beside it, under name@version@source, and stays
 * one the vulnerability check cannot look up. A registry package installed
 * under another one's name (a Yarn 1 alias) is kept apart too, under
 * name@version@real name, and looked up as the package it is.
 */
export function npmPackages(artifacts) {
  const packages = new Map();
  for (const a of artifacts) {
    if (a.ecosystem !== 'npm' || typeof a.name !== 'string' || !a.name || !a.version) continue;
    const resolved = typeof a.resolved === 'string' ? a.resolved : '';
    const version = String(a.version);
    const real = registryName({ name: a.name, version, resolved });
    const key = `${a.name}@${version}${real === a.name ? '' : `@${real ?? resolved}`}`;
    if (!packages.has(key)) {
      packages.set(key, { name: a.name, version, resolved, integrity: typeof a.integrity === 'string' ? a.integrity : '', from: [] });
    }
    const p = packages.get(key);
    if (typeof a.from === 'string' && !p.from.includes(a.from)) p.from.push(a.from);
    if (!p.integrity && typeof a.integrity === 'string') p.integrity = a.integrity;
  }
  return packages;
}

// Yarn 1 and bun keep no list of what they installed, so ws-buildlock.sh
// reads their lockfile as the build left it (and pnpm's, or yarn berry's,
// when node_modules is gone): such a list can name more than was installed,
// packages for other platforms and developer tools.
const LOCKFILE_LIST = /(^|\/)(yarn\.lock|bun\.lock|pnpm-lock\.yaml)$/;

// A yarn berry patch of a registry package
// (`resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d`)
// as the registry package it patches (`resolve@npm:1.22.8`), so the
// vulnerability check looks it up: a patch rarely fixes an advisory, and OSV
// cannot look up a patch. The same string for anything else.
function patchBase(resolved, version) {
  const b = berryResolution(resolved);
  if (!b || !b.ref.startsWith('patch:')) return resolved;
  let inner;
  try { inner = decodeURIComponent(b.ref.slice('patch:'.length).split('#')[0]); } catch { return resolved; }
  const base = berryResolution(inner);
  return base && base.ref === `npm:${version}` ? inner : resolved;
}

// The registry package an npm row is, by its real name (queryName, as the
// vulnerability check asks OSV); null for one from git or a URL.
function registryName({ name, version, resolved }) {
  const e = { ecosystem: 'npm', name, version, resolved: patchBase(resolved, version) };
  return uncheckableReason(e) === 'git-or-path' ? null : queryName(e);
}

// Where a package from git or a URL comes from, the same for the ways two
// lockfiles write it: its commit, else its address, without the `#<sha1>` of
// the file that Yarn 1 adds to a tarball's. A patched one is told apart by the whole string.
function npmSource(resolved) {
  if (berryResolution(resolved)?.ref.startsWith('patch:')) return resolved;
  const address = /^https?:.*[./]t(ar\.)?gz.*#/.test(resolved) ? resolved.replace(/#[0-9a-f]{40}$/, '') : resolved;
  return address.match(/[#=/:]([0-9a-f]{40})(?![0-9a-f])/)?.[1] ?? address;
}

/**
 * The npm rows one platform's build adds, and both differences with the npm
 * rows the checkout gave (pinning, before the build): packages the build
 * lists that no row has at that version and from that source (rows of
 * `lockfile`, so test 10 checks them), and packages a row has at an exact
 * version that the build does not list. `fromLockfile` names the build's
 * lists read from a lockfile (LOCKFILE_LIST), which the page says may hold
 * more.
 */
export function compareNpm(packages, pinning, { lockfile = BUILD_LOCK_LOCKFILE, inPlatform = () => true } = {}) {
  const rows = (pinning || []).filter(a => a.ecosystem === 'npm').flatMap(a => a.entries || [])
    .filter(e => e.ecosystem === 'npm' && inPlatform(e));
  // The same package on both sides, whatever name it is installed under: the
  // lockfile row of a yarn berry alias keeps the alias, the build's list names
  // the package installed. A fork from git is not the registry package whose
  // name and version it claims, nor another fork.
  const id = (e) => {
    const real = registryName(e);
    return real === null ? `${e.name}@${e.version}@${npmSource(e.resolved)}` : `${real}@${e.version}`;
  };
  const listed = new Set(rows.map(id));
  const built = new Set([...packages.values()].map(id));
  const added = [];
  for (const p of packages.values()) {
    if (listed.has(id(p))) continue;
    added.push({
      ecosystem: 'npm',
      lockfile,
      name: p.name,
      version: p.version,
      resolved: patchBase(p.resolved, p.version),
      integrity: p.integrity,
      direct: null,
      dev: null,
      scope: null,
      dependants: null,
      tier: p.integrity ? 'hash-pinned' : 'version-pinned',
    });
  }
  const notBuilt = [...new Set(rows
    .filter(e => uncheckableReason(e) === null && !built.has(id(e)))
    .map(e => `${e.name}@${e.version}`))].sort();
  const fromLockfile = [...new Set([...packages.values()].flatMap(p => p.from).filter(f => LOCKFILE_LIST.test(f)))].sort();
  return { added, builtNotResolved: added.map(r => `${r.name}@${r.version}`).sort(), resolvedNotBuilt: notBuilt, fromLockfile };
}

// The lists of the build that name packages by registry or git commit, with
// the name the log gives them (issue 992).
const LOCKED = { pub: 'Dart', cargo: 'Rust' };

const gitCommit = (resolved) => (/^git\+/.test(resolved || '') ? resolved.split('#')[1] || resolved : null);
// The same package on both sides: name and version, and for one from git its
// commit too, since a fork may claim the name and version of a registry package.
const lockedId = (e) => `${e.name}@${e.version}${gitCommit(e.resolved) ? `#${gitCommit(e.resolved)}` : ''}`;

/**
 * The Dart (`pub`) or Rust (`cargo`) packages of the build, by lockedId.
 * Dart packages that come with the Flutter SDK (`source` `sdk`) are left out,
 * as pinning leaves them out: they are no download and have no version.
 */
export function lockedPackages(artifacts, ecosystem) {
  const packages = new Map();
  for (const a of artifacts) {
    if (a.ecosystem !== ecosystem || typeof a.name !== 'string' || !a.name || !a.version || a.source === 'sdk') continue;
    const p = {
      name: a.name,
      version: String(a.version),
      resolved: typeof a.resolved === 'string' ? a.resolved : '',
      integrity: typeof a.sha256 === 'string' && a.sha256 ? `sha256:${a.sha256}` : '',
    };
    if (!packages.has(lockedId(p))) packages.set(lockedId(p), p);
  }
  return packages;
}

/**
 * The Dart or Rust rows one platform's build adds, and both differences with
 * the rows the checkout gave, as compareNpm does for JavaScript. `fromGit`
 * counts the build's packages from git: listed, but the vulnerability check
 * cannot look them up.
 */
export function compareLocked(ecosystem, packages, pinning, { lockfile = BUILD_LOCK_LOCKFILE, inPlatform = () => true } = {}) {
  const rows = (pinning || []).filter(a => a.ecosystem === ecosystem).flatMap(a => a.entries || [])
    .filter(e => e.ecosystem === ecosystem && inPlatform(e));
  const listed = new Set(rows.map(lockedId));
  const added = [...packages].filter(([id]) => !listed.has(id)).map(([, p]) => ({
    ecosystem,
    lockfile,
    name: p.name,
    version: p.version,
    resolved: p.resolved,
    integrity: p.integrity,
    direct: null,
    dev: null,
    scope: null,
    dependants: null,
    tier: p.integrity ? 'hash-pinned' : gitCommit(p.resolved) ? 'source-ref-pinned' : 'version-pinned',
  }));
  const notBuilt = [...new Set(rows
    .filter(e => uncheckableReason(e) === null && !packages.has(lockedId(e)))
    .map(e => `${e.name}@${e.version}`))].sort();
  return {
    added,
    builtNotResolved: added.map(r => `${r.name}@${r.version}`).sort(),
    resolvedNotBuilt: notBuilt,
    fromGit: [...packages.values()].filter(p => gitCommit(p.resolved)).length,
  };
}

// A file with code: a library (jar, aar, klib) or a program the build runs
// (protoc's .exe). A .pom or .module only describes a module: parent POMs,
// BOMs and versions Gradle read but did not pick.
const CODE_FILE = /\.(jar|aar|klib|exe)$/i;
const hasCode = (m) => m.files.some(f => CODE_FILE.test(f.file || ''));

// The file whose hash a row keeps: the jar or aar, else another file with
// code, else the first one listed.
function mainFile(files) {
  return files.find(f => /\.(jar|aar)$/i.test(f.file || '')) || files.find(f => CODE_FILE.test(f.file || '')) || files[0] || {};
}

/**
 * The rows one platform's build adds and both differences with the gradle
 * rows the checkout gave (pinning + gradle-resolution) for that platform:
 * modules the build downloaded that no row lists at that version (they
 * become rows of `lockfile`), and modules a row lists at an exact version
 * that the build never downloaded. A module the rows already list keeps its
 * row: the build confirms it, it is not counted twice. A module the build
 * downloaded only descriptions of (no file with code) becomes no row: none of
 * its code ships or runs; it is named in `descriptionsOnly`. `inPlatform` keeps
 * the rows of files that platform's page counts (all rows by default).
 *
 * Gradle resolution lists the release runtime classpaths ('app') and the
 * build script's classpath, so once it found the app's modules, a module
 * only the build downloaded is a build tool (AGP's aapt2, lint, R8):
 * 'build', which still counts (issue 1000, Leo 2026-10-26). Without
 * resolved app rows nothing says what ships, and the scope stays unknown.
 */
export function compareWithResolution(modules, pinning, { lockfile = BUILD_LOCK_LOCKFILE, inPlatform = () => true } = {}) {
  const rows = (pinning || []).filter(a => a.ecosystem === 'gradle').flatMap(a => a.entries || [])
    .filter(e => e.ecosystem === 'gradle' && inPlatform(e));
  const listed = new Set(rows.map(e => `${e.name}@${e.version}`));
  const appKnown = rows.some(e => e.scope === 'app');
  const added = [];
  const descriptionsOnly = [];
  for (const [key, m] of modules) {
    if (listed.has(key)) continue;
    if (!hasCode(m)) { descriptionsOnly.push(key); continue; }
    const f = mainFile(m.files);
    added.push({
      ecosystem: 'gradle',
      lockfile,
      name: m.name,
      version: m.version,
      resolved: '',
      integrity: f.sha256 ? `sha256:${f.sha256}` : '',
      direct: null,
      dev: appKnown ? true : null,
      scope: appKnown ? 'build' : null,
      dependants: null,
      tier: f.sha256 ? 'hash-pinned' : 'version-pinned',
    });
  }
  const notBuilt = [...new Set(rows
    // only rows with an exact version, the ones test 10 can look up
    .filter(e => uncheckableReason(e) === null && !modules.has(`${e.name}@${e.version}`))
    .map(e => `${e.name}@${e.version}`))].sort();
  return { added, builtNotResolved: added.map(r => `${r.name}@${r.version}`).sort(), descriptionsOnly: descriptionsOnly.sort(), resolvedNotBuilt: notBuilt };
}

// how many module names the wallet page gets per difference
const READER_LIMIT = 20;

/**
 * What the wallet page shows of a stored result (analyses.build_lock): per
 * file whether it was used and why not, the misnamed names, and per platform
 * both differences with at most READER_LIMIT names each. Each file and name
 * keeps its verification's platform, so a page shows only its own
 * (src/dependencies-panel-model.mjs). Null when there is none.
 */
export function buildLockForReaders(stored) {
  if (!stored || !Array.isArray(stored.files)) return null;
  const diff = (d) => (d ? { count: d.count, names: (d.names || []).slice(0, READER_LIMIT) } : { count: 0, names: [] });
  return {
    files: stored.files.map(f => ({
      platform: f.platform || null,
      verifier: f.verifier || 'listed', match: f.match || null, problem: f.problem || null, differ: f.differ || null,
      schema: f.schema ?? null, commit: f.commit || null, modules: f.modules ?? null,
      ...(f.npmPackages ? { npmPackages: f.npmPackages } : {}),
      ...(f.pubPackages ? { pubPackages: f.pubPackages } : {}),
      ...(f.cargoPackages ? { cargoPackages: f.cargoPackages } : {}),
      ...(f.changedLockfiles?.length ? { changedLockfiles: f.changedLockfiles } : {}),
    })),
    misnamed: (stored.misnamed || []).map(m => ({ name: m.name, platform: m.platform || null })),
    platforms: Object.fromEntries(Object.entries(stored.platforms || {}).map(([p, d]) => [p, {
      modules: d.modules, builtNotResolved: diff(d.builtNotResolved), descriptionsOnly: diff(d.descriptionsOnly), resolvedNotBuilt: diff(d.resolvedNotBuilt),
      ...(d.npm ? { npm: { packages: d.npm.packages, builtNotResolved: diff(d.npm.builtNotResolved), resolvedNotBuilt: diff(d.npm.resolvedNotBuilt), fromLockfile: d.npm.fromLockfile || [] } } : {}),
      ...Object.fromEntries(Object.keys(LOCKED).filter(e => d[e]).map(e => [e, { packages: d[e].packages, fromGit: d[e].fromGit || 0, builtNotResolved: diff(d[e].builtNotResolved), resolvedNotBuilt: diff(d[e].resolvedNotBuilt) }])),
    }])),
  };
}

const limited = (list) => (list.length > LIST_LIMIT ? list.slice(0, LIST_LIMIT) : list);

/**
 * Read every build-lock.json of a release and fold the usable ones into
 * pinning's result (a new gradle analysis, so test 10 checks its rows).
 * Each platform's files are compared on their own, with the rows that
 * platform's page counts (the rules of opts.repoUrl), and their rows are that
 * platform's ("build-lock.json (android)", products.mjs): one app id can
 * have an Android and an iPhone verification of the same version.
 * Returns what the analyses row keeps, or null when the release has none.
 */
export async function checkBuildLocks({ locks = [], misnamed = [] }, pinning, opts = {}) {
  if (!locks.length && !misnamed.length) return null;
  console.log('\n--- Test 7d: the build\'s own download list (build-lock.json) ---');
  const files = [];
  // platform -> group:artifact@version -> module
  const byPlatform = new Map();
  // platform -> name@version -> JavaScript package
  const npmByPlatform = new Map();
  // platform -> { pub, cargo }: lockedId -> Dart or Rust package
  const lockedByPlatform = new Map();
  const seen = new Set();
  for (const ref of locks) {
    if (seen.has(`${ref.sha256}\n${ref.eventId}`)) continue;
    seen.add(`${ref.sha256}\n${ref.eventId}`);
    const listed = BUILD_LOCK_VERIFIERS.has(ref.pubkey);
    const entry = { sha256: ref.sha256, eventId: ref.eventId, pubkey: ref.pubkey, platform: ref.platform ? String(ref.platform).toLowerCase() : null, verifier: listed ? 'listed' : 'unlisted' };
    files.push(entry);
    if (!listed) {
      console.log(`  ${ref.sha256.slice(0, 12)}: from a verifier not on the list (${String(ref.pubkey).slice(0, 12)}); not used`);
      continue;
    }
    const loaded = await loadBuildLock(ref.sha256, opts);
    if (loaded.problem) {
      entry.problem = loaded.problem;
      console.log(`  ${ref.sha256.slice(0, 12)}: ${loaded.problem}${loaded.status ? ` (HTTP ${loaded.status})` : ''}; not read`);
      continue;
    }
    if (loaded.mismatch) {
      Object.assign(entry, { problem: 'hash-mismatch', actual: loaded.mismatch });
      console.log(`  ${ref.sha256.slice(0, 12)}: files.nostr.info sent a file with sha256 ${loaded.mismatch.slice(0, 12)}; not read`);
      continue;
    }
    const file = parseBuildLock(loaded.text);
    if (file.problem) {
      entry.problem = file.problem;
      console.log(`  ${ref.sha256.slice(0, 12)}: not a file ws-buildlock.sh wrote; not read`);
      continue;
    }
    const { match, differ } = matchBuild(file, ref);
    Object.assign(entry, { schema: file.schema, appId: file.appId, appVersion: file.appVersion, platform: file.platform, commit: file.commit, generatedAt: file.generatedAt, match });
    if (match === 'another-build') {
      entry.differ = differ;
      console.log(`  ${ref.sha256.slice(0, 12)}: belongs to another build (${differ.map(d => `${d.field} ${d.file}, event ${d.event}`).join('; ')}); not used`);
      continue;
    }
    if (match === 'not-tied') {
      console.log(`  ${ref.sha256.slice(0, 12)}: not tied to a build (schema ${file.schema}: no app, version or platform); not used`);
      continue;
    }
    const own = gradleModules(file.artifacts);
    entry.modules = own.size;
    const ownNpm = npmPackages(file.artifacts);
    if (ownNpm.size) entry.npmPackages = ownNpm.size;
    const ownLocked = Object.fromEntries(Object.keys(LOCKED).map(e => [e, lockedPackages(file.artifacts, e)]));
    for (const e of Object.keys(LOCKED)) if (ownLocked[e].size) entry[`${e}Packages`] = ownLocked[e].size;
    // a lockfile the build rewrote: it installed other versions than the release commits
    const changed = file.jsLockfiles.filter(j => j.sameAsCommitted === false).map(j => j.path);
    if (changed.length) entry.changedLockfiles = changed;
    // a matched file's platform is its event's, so never null here
    if (!byPlatform.has(entry.platform)) byPlatform.set(entry.platform, new Map());
    const modules = byPlatform.get(entry.platform);
    for (const [k, m] of own) {
      if (!modules.has(k)) modules.set(k, { ...m, files: [] });
      modules.get(k).files.push(...m.files);
    }
    if (!npmByPlatform.has(entry.platform)) npmByPlatform.set(entry.platform, new Map());
    const npm = npmByPlatform.get(entry.platform);
    for (const [k, p] of ownNpm) {
      if (!npm.has(k)) npm.set(k, { ...p, from: [] });
      const kept = npm.get(k);
      for (const f of p.from) if (!kept.from.includes(f)) kept.from.push(f);
      if (!kept.integrity) kept.integrity = p.integrity;
    }
    if (!lockedByPlatform.has(entry.platform)) lockedByPlatform.set(entry.platform, Object.fromEntries(Object.keys(LOCKED).map(e => [e, new Map()])));
    const locked = lockedByPlatform.get(entry.platform);
    for (const e of Object.keys(LOCKED)) for (const [k, p] of ownLocked[e]) if (!locked[e].has(k)) locked[e].set(k, p);
    console.log(`  ${ref.sha256.slice(0, 12)}: ${own.size} Gradle modules, ${ownNpm.size} JavaScript, ${ownLocked.pub.size} Dart and ${ownLocked.cargo.size} Rust packages, commit ${file.commit || 'not recorded'}` +
      (changed.length ? `; the build changed ${changed.join(', ')}` : ''));
  }
  for (const m of misnamed) console.log(`  misnamed output file "${m.name}": only "${BUILD_LOCK_LOCKFILE}" is read`);

  const platforms = {};
  const analyses = [];
  for (const [platform, modules] of [...byPlatform].sort(([x], [y]) => x.localeCompare(y))) {
    const lockfile = buildLockLockfile(platform);
    const counted = COUNTED_TARGETS[platform];
    const inPlatform = counted ? (e) => counted.includes(targetOfLockfileInRepository(e.lockfile, opts.repoUrl)) : undefined;
    const diff = compareWithResolution(modules, pinning, { lockfile, inPlatform });
    if (diff.added.length) analyses.push({ ecosystem: 'gradle', lockfiles: [lockfile], resolutionNotes: [], entries: diff.added });
    platforms[platform] = {
      modules: modules.size,
      builtNotResolved: { count: diff.builtNotResolved.length, names: limited(diff.builtNotResolved) },
      descriptionsOnly: { count: diff.descriptionsOnly.length, names: limited(diff.descriptionsOnly) },
      resolvedNotBuilt: { count: diff.resolvedNotBuilt.length, names: limited(diff.resolvedNotBuilt) },
    };
    console.log(`  ${platform}: ${modules.size} modules downloaded, ${diff.builtNotResolved.length} not in the resolved rows (added for the vulnerability check), ` +
      `${diff.descriptionsOnly.length} more only as descriptions without code (not counted), ` +
      `${diff.resolvedNotBuilt.length} resolved modules never downloaded`);
    const packages = npmByPlatform.get(platform);
    if (packages?.size) {
      const js = compareNpm(packages, pinning, { lockfile, inPlatform });
      if (js.added.length) analyses.push({ ecosystem: 'npm', lockfiles: [lockfile], resolutionNotes: [], entries: js.added });
      platforms[platform].npm = {
        packages: packages.size,
        builtNotResolved: { count: js.builtNotResolved.length, names: limited(js.builtNotResolved) },
        resolvedNotBuilt: { count: js.resolvedNotBuilt.length, names: limited(js.resolvedNotBuilt) },
        fromLockfile: js.fromLockfile,
      };
      console.log(`  ${platform}: ${packages.size} JavaScript packages, ${js.builtNotResolved.length} not in the resolved rows (added for the vulnerability check), ` +
        `${js.resolvedNotBuilt.length} resolved packages not in the build's list` +
        (js.fromLockfile.length ? `; read from ${js.fromLockfile.join(', ')}, which may list more than was installed` : ''));
    }
    for (const [ecosystem, label] of Object.entries(LOCKED)) {
      const own = lockedByPlatform.get(platform)[ecosystem];
      if (!own.size) continue;
      const d = compareLocked(ecosystem, own, pinning, { lockfile, inPlatform });
      if (d.added.length) analyses.push({ ecosystem, lockfiles: [lockfile], resolutionNotes: [], entries: d.added });
      platforms[platform][ecosystem] = {
        packages: own.size,
        fromGit: d.fromGit,
        builtNotResolved: { count: d.builtNotResolved.length, names: limited(d.builtNotResolved) },
        resolvedNotBuilt: { count: d.resolvedNotBuilt.length, names: limited(d.resolvedNotBuilt) },
      };
      console.log(`  ${platform}: ${own.size} ${label} packages (${d.fromGit} from git), ${d.builtNotResolved.length} not in the resolved rows (added for the vulnerability check), ` +
        `${d.resolvedNotBuilt.length} resolved packages not in the build's list`);
    }
  }
  // after every comparison, so one platform's rows are not another's resolved list
  if (Array.isArray(pinning)) pinning.push(...analyses);
  return {
    files,
    misnamed: misnamed.map(m => ({ name: m.name, sha256: m.sha256, eventId: m.eventId, platform: m.platform ? String(m.platform).toLowerCase() : null })),
    platforms,
  };
}

/**
 * The build-lock.json files of the verified version this tag is the check
 * of: the version the pass resolved to this tag (verified_refs, which saw
 * every tag of the repository and the platform). Before the pass mapped it
 * (a newest-release analysis runs first), only a tag that is the version
 * itself, or `v` and the version, counts: guessing from this one tag would
 * take `desktop-v2.8.2` for the Android verification of 2.8.2.
 */
export function buildLockRefsForTag(db, appId, tag, { getVerifiedRefs, getReproducibleVersions }) {
  const mapped = getVerifiedRefs(db, appId).get(tag);
  const out = { locks: [], misnamed: [] };
  for (const v of getReproducibleVersions(db).get(appId) || []) {
    if (mapped !== undefined ? v.version !== mapped : ![v.version, `v${v.version}`].includes(tag)) continue;
    out.locks.push(...(v.buildLocks || []));
    out.misnamed.push(...(v.misnamedLocks || []));
  }
  return out;
}

/**
 * Whether the build-lock.json files a release's verifications carry now
 * (buildLockRefsForTag) differ from the ones its analysis read (`stored`,
 * the analyses row's build_lock, null when it read none): a verification
 * with the file was published, replaced or deleted after the analysis.
 */
export function buildLocksChanged(stored, { locks = [], misnamed = [] }) {
  const keys = (list, key) => [...new Set(list.map(key))].sort().join('\n');
  const lockKey = (r) => `${r.sha256} ${r.eventId}`;
  const misnamedKey = (r) => `${r.name} ${r.sha256} ${r.eventId}`;
  return keys(stored?.files || [], lockKey) !== keys(locks, lockKey)
    || keys(stored?.misnamed || [], misnamedKey) !== keys(misnamed, misnamedKey);
}

// Problems loadBuildLock may not hit again: the server lost or refused the
// file that day (files.nostr.info down, a blob uploaded late).
const RETRIED_PROBLEMS = new Set(['not-found', 'unavailable']);
// how long a release waits before such a file is asked for again
export const BUILD_LOCK_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Why a release whose build-lock.json files did not change (buildLocksChanged)
 * is due again anyway: 'newly-listed' when a file was skipped as from an
 * unlisted verifier that is now in BUILD_LOCK_VERIFIERS, 'retry' when a file
 * could not be downloaded ('not-found', 'unavailable') and the analysis
 * (`analysedAt`, the analyses row's UTC DATETIME) is a day old, so a dead
 * blob costs one run a day, not one per pass. Null otherwise.
 */
export function buildLockRetryDue(stored, analysedAt, { now = Date.now(), listed = BUILD_LOCK_VERIFIERS } = {}) {
  const files = stored?.files || [];
  if (files.some(f => f.verifier === 'unlisted' && listed.has(f.pubkey))) return 'newly-listed';
  if (!files.some(f => f.verifier !== 'unlisted' && RETRIED_PROBLEMS.has(f.problem))) return null;
  const at = Date.parse(`${String(analysedAt).replace(' ', 'T')}Z`);
  return Number.isNaN(at) || now - at >= BUILD_LOCK_RETRY_MS ? 'retry' : null;
}

// Test 7d: reads the build-lock.json of a verified release and adds the
// modules only the build downloaded to pinning's rows, before test 10 looks
// them up. Nothing for the default branch, or a release without the file.
export default {
  description: 'Test 7d: the build\'s own download list (build-lock.json)',
  requires: ['pinning'],
  async host({ name, version, db, repoUrl, results }) {
    if (!db || !version || version === DEFAULT_BRANCH_REF) return undefined;
    const { getVerifiedRefs, getReproducibleVersions } = await import('../ddbbUtils.mjs');
    const refs = buildLockRefsForTag(db, name, version, { getVerifiedRefs, getReproducibleVersions });
    const result = await checkBuildLocks(refs, results.pinning, { dir: buildLockDir(db), repoUrl });
    return result === null ? undefined : result;
  },
};
