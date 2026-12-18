// The cargo build: what the host does with a crate and with the package step's output.
// The container is faked (fake-cargo-cli.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { rebuildCargo, cargoSourceOf, compareCrates, crateFiles, crateReproducedNote, crateDiffNote, cargoFailureLine, vcsInfoOf, rustMinorAt, cargoMinorsFor, pinnedMinor, manifestSameData, isCrateName, isCrateVersion, CARGO_SCRIPT, OLDEST_CARGO } from '../rebuild-cargo.mjs';
import { openDb, saveCandidates, saveRebuild, pending, labelOf, ECOSYSTEMS } from '../db.mjs';
import { serveLoop } from '../worker.mjs';
import { feedRows } from '../site-export.mjs';
import { LIMITS } from '../sandbox.mjs';

const cli = fileURLToPath(new URL('./fake-cargo-cli.mjs', import.meta.url));
const COMMIT = 'a'.repeat(40);
const NOW = Date.UTC(2026, 11, 1);

// A minimal ustar archive under <root>/, as cargo names a crate's top directory
// (a body that is { link } makes a symbolic link entry to that path)
function tar(files, root = 'x-1.0.0', { end = true } = {}) {
  const blocks = [];
  for (const [name, body] of Object.entries(files)) {
    const link = typeof body === 'object' ? body.link : null, h = Buffer.alloc(512), b = Buffer.from(link ? '' : body);
    h.write(`${root}/${name}`, 0, 100, 'utf8');
    h.write(b.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('        ', 148); h.write(link ? '2' : '0', 156); if (link) h.write(link, 157, 100, 'utf8'); h.write('ustar\0' + '00', 257);
    let sum = 0; for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, b, Buffer.alloc((512 - (b.length % 512)) % 512));
  }
  if (end) blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
const crate = (files, root) => zlib.gzipSync(tar(files, root));
const vcs = (more = {}) => JSON.stringify({ git: { sha1: COMMIT }, path_in_vcs: 'crates/x', ...more });
const FILES = { 'Cargo.toml': '[package]\nname = "x"\nversion = "1.0.0"\n', 'Cargo.toml.orig': '[package]\nname = "x"\n', 'src/lib.rs': 'pub fn one() {}\n', 'Cargo.lock': 'version = 3\n', '.cargo_vcs_info.json': vcs() };

async function build(fake = {}, { files = FILES, published = '2024-01-10T00:00:00.000000Z', checksum = null, source, apiStatus = 200, phaseMs = 20000, name = 'x', version = '1.0.0', registryCrate = null, rewritten = `# written by another cargo\n${files['Cargo.toml']}` } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-cargo-'));
  const registry = registryCrate || crate(files, `${name}-${version}`);
  fs.writeFileSync(path.join(root, 'registry.crate'), registry);
  fs.writeFileSync(path.join(root, 'other.crate'), crate({ ...files, 'src/lib.rs': 'pub fn two() {}\n' }, `${name}-${version}`));
  fs.writeFileSync(path.join(root, 'far.crate'), crate({ 'Cargo.toml': 'x', 'junk.rs': '' }, `${name}-${version}`));
  fs.writeFileSync(path.join(root, 'rewritten.crate'), crate({ ...files, 'Cargo.toml': rewritten }, `${name}-${version}`));
  fs.writeFileSync(path.join(root, 'commented.crate'), crate({ ...files, 'Cargo.toml': `# in other words\n${files['Cargo.toml']}` }, `${name}-${version}`));
  Object.assign(process.env, { FAKE_CARGO: JSON.stringify(fake), FAKE_CRATE: path.join(root, 'registry.crate'), FAKE_OTHER_CRATE: path.join(root, 'other.crate'), FAKE_FAR_CRATE: path.join(root, 'far.crate'), FAKE_REWRITTEN_CRATE: path.join(root, 'rewritten.crate'), FAKE_COMMENTED_CRATE: path.join(root, 'commented.crate'), FAKE_CALLS: path.join(root, 'calls') });
  const asked = [];
  const fetchImpl = async (url, opts) => {
    asked.push({ url: String(url), agent: opts?.headers?.['user-agent'] });
    if (String(url).endsWith('.crate')) return { ok: true, arrayBuffer: async () => registry };
    if (apiStatus !== 200) return { ok: false, status: apiStatus };
    return { ok: true, json: async () => ({ version: { checksum: checksum ?? (await import('crypto')).createHash('sha256').update(registry).digest('hex'), created_at: published } }) };
  };
  const src = source === undefined ? { repoUrl: 'https://github.com/x/x', tagOf: async () => ({ ref: 'v1.0.0', commit: null, unlisted: null }) } : source;
  const r = await rebuildCargo({ name, version, source: src, workRoot: path.join(root, 'work'), fetchImpl, cli, limits: { ...LIMITS, phaseMs }, now: () => NOW });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { r, root, calls, asked };
}

test('a crate packed again from the commit it names is reproduced', async () => {
  const { r, calls, asked } = await build();
  assert.equal(r.result, 'reproduced');
  assert.equal(r.note, 'Byte-identical crate');
  assert.equal(r.ecosystem, 'cargo');
  assert.equal(r.commit, 'c'.repeat(40), 'the commit that was checked out');
  assert.equal(r.ref, COMMIT, 'asked for by the commit of .cargo_vcs_info.json');
  assert.equal(r.artifact, 'x-1.0.0.crate');
  assert.equal(r.toolchain, 'cargo 1.75.0');
  assert.equal(r.phase, null);
  assert.deepEqual(calls.map(c => [c.PHASE, c.network, c.out]), [['clone', 'default', false], ['package', 'default', true]]);
  assert.equal(calls[0].REF, COMMIT);
  assert.equal(calls[0].DIR, 'crates/x', 'the directory the crate names');
  assert.equal(calls[1].CARGOV, '1.75', 'the stable cargo of the day it was published');
  assert.ok(asked[0].url.startsWith('https://crates.io/api/v1/crates/x/1.0.0') && asked[0].agent, 'crates.io wants a client that names itself');
  assert.equal(asked[1].url, 'https://static.crates.io/crates/x/x-1.0.0.crate');
  assert.ok(!fs.existsSync(path.join(path.dirname(r.log), 'work')), 'the checkout is removed');
});

test('another cargo is tried when the first one does not pack the published crate, and the one that does is named', async () => {
  const later = await build({ packs: { 1.75: 'other' } });
  assert.equal(later.r.result, 'reproduced');
  assert.equal(later.r.toolchain, 'cargo 1.77.0');
  assert.deepEqual(later.calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV), ['1.75', '1.77']);
  const refuses = await build({ packs: { 1.75: 'fails', 1.77: 'fails' } });
  assert.equal(refuses.r.result, 'reproduced', 'a cargo that cannot read the manifest is one try, not the end');
  assert.equal(refuses.r.toolchain, 'cargo 1.73.0');
  assert.deepEqual(refuses.calls.filter(c => c.PHASE === 'clone').length, 1, 'cloned once');
});

test('no cargo packs the published crate: failed, with the closest try and what differs', async () => {
  const all = Object.fromEntries(['1.75', '1.77', '1.73', '1.76', '1.74', '1.71'].map(v => [v, 'far']));
  const { r, calls } = await build({ packs: { ...all, 1.73: 'other' } });
  assert.equal(r.result, 'failed');
  assert.equal(r.phase, 'compare');
  assert.equal(r.note, 'Rebuilt tarball differs: 1 of 5 files differ (src/lib.rs)');
  assert.equal(r.toolchain, 'cargo 1.73.0');
  assert.deepEqual(calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV), ['1.75', '1.77', '1.73', '1.76', '1.74', '1.71']);
});

test('no cargo packs anything: failed in the package step with the first failure', async () => {
  const all = Object.fromEntries(['1.75', '1.77', '1.73', '1.76', '1.74', '1.71'].map(v => [v, 'fails']));
  const { r } = await build({ packs: all });
  assert.equal(r.result, 'failed');
  assert.equal(r.phase, 'package');
  assert.match(r.note, /^package failed: error: failed to parse manifest/);
  assert.equal(r.toolchain, 'cargo 1.75.0');
  const none = await build({ packs: Object.fromEntries(Object.keys(all).map(v => [v, 'none'])) });
  assert.equal(none.r.phase, 'package');
});

test('what the package step leaves is only read when it is a plain file and a plain archive', async () => {
  const all = (how) => Object.fromEntries(['1.75', '1.77', '1.73', '1.76', '1.74', '1.71'].map(v => [v, how]));
  const link = await build({ packs: all('link') });
  assert.equal(link.r.result, 'failed');
  assert.match(link.r.note, /something other than a file/);
  const garbage = await build({ packs: all('garbage') });
  assert.equal(garbage.r.result, 'failed');
  assert.equal(garbage.r.phase, 'compare');
  assert.match(garbage.r.note, /^The crates could not be compared: The rebuilt crate: /);
});

test('a package step that never ends is stopped, and the result says so', async () => {
  const { r } = await build({ packs: { 1.75: 'hangs' } }, { phaseMs: 1500 });
  assert.equal(r.result, 'failed');
  assert.equal(r.phase, 'package');
  assert.match(r.note, /^The package step did not finish in /);
  const later = await build({ packs: { 1.75: 'other', 1.77: 'hangs' } }, { phaseMs: 1500 });
  assert.equal(later.r.phase, 'compare', 'a crate was compared before the try that hung: that comparison is the result');
  assert.equal(later.r.note, 'Rebuilt tarball differs: 1 of 5 files differ (src/lib.rs)');
  assert.equal(later.r.toolchain, 'cargo 1.75.0');
});

test('the clone step: a failure keeps its name; the commit and the directory are taken from it only', async () => {
  const fails = await build({ clone: 'fails' });
  assert.equal(fails.r.result, 'failed');
  assert.equal(fails.r.phase, 'clone');
  assert.match(fails.r.note, /^clone failed: fatal: unable to access/);
  const moved = await build({ directory: 'other/place' });
  assert.equal(moved.calls[1].DIR, 'other/place', 'found by name where the crate\'s record does not lead');
  assert.equal((await build({ directory: '.' })).calls[1].DIR, '');
  const twice = await build({ directory: '?' });
  assert.equal(twice.r.result, 'failed');
  assert.match(twice.r.note, /does not have exactly one crate of this name/);
  assert.equal(twice.calls.length, 1, 'nothing is packed then');
  const forged = await build({ packs: { 1.75: 'claims' } });
  assert.equal(forged.r.commit, 'c'.repeat(40), 'a commit line of the package step changes nothing');
  assert.equal(forged.calls[2].DIR, 'crates/x', 'nor does a directory line');
  assert.deepEqual(forged.calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV).slice(0, 2), ['1.75', '1.77'], 'nor a toolchain line');
});

test('a crate that names no commit is built from the tag of its version; without one it fails before any container', async () => {
  const files = { ...FILES }; delete files['.cargo_vcs_info.json'];
  const tagged = await build({}, { files });
  assert.equal(tagged.calls[0].REF, 'v1.0.0');
  assert.equal(tagged.calls[0].DIR, '');
  assert.equal(tagged.r.result, 'reproduced');
  const untagged = await build({}, { files, source: { repoUrl: 'https://github.com/x/x', tagOf: async () => ({ ref: null, commit: null, unlisted: null }) } });
  assert.equal(untagged.r.result, 'failed');
  assert.match(untagged.r.note, /names no commit, and the repository has no tag/);
  assert.equal(untagged.calls.length, 0);
  const gone = await build({}, { files, source: { repoUrl: 'https://github.com/x/x', tagOf: async () => ({ ref: null, commit: null, unlisted: 'remote: Repository not found.' }) } });
  assert.equal(gone.r.phase, 'source');
  assert.equal((await build({}, { source: null })).r.note, 'No source repository found for this crate');
});

test('a published crate without a commit record is also packed outside git, and that one is judged when it is closer', async () => {
  const files = { ...FILES }; delete files['.cargo_vcs_info.json'];
  const all = (how) => Object.fromEntries(['1.75', '1.77', '1.73', '1.76', '1.74', '1.71'].map(v => [v, how]));
  const outside = await build({ packs: all('other'), nogit: 'published' }, { files });
  assert.equal(outside.calls[1].NOGIT, '1');
  assert.equal(outside.r.result, 'reproduced');
  assert.equal(outside.r.note, 'Byte-identical crate, packed outside git as the published crate was');
  assert.equal(outside.calls.filter(c => c.PHASE === 'package').length, 1, 'no other cargo is tried after that');
  const inGit = await build({ nogit: 'far' }, { files });
  assert.equal(inGit.r.note, 'Byte-identical crate', 'the crate packed in git is the published one: the other is not looked at');
  const farther = await build({ packs: all('other'), nogit: 'far' }, { files });
  assert.equal(farther.r.note, 'Rebuilt tarball differs: 1 of 4 files differ (src/lib.rs)', 'farther from the published crate: the first comparison stands');
  for (const nogit of ['link', 'garbage']) {
    const bad = await build({ packs: all('other'), nogit }, { files });
    assert.equal(bad.r.note, 'Rebuilt tarball differs: 1 of 4 files differ (src/lib.rs)', `${nogit}: unreadable, so it changes nothing`);
  }
  const named = await build({ packs: all('other'), nogit: 'unasked' });
  assert.equal(named.calls[1].NOGIT, '', 'a crate that names its commit was packed in git');
  assert.equal(named.r.result, 'failed', 'and a file of that name in the output is not read');
});

test('the failure line of a cargo log is its first error with the causes below it', () => {
  assert.equal(cargoFailureLine('warning: manifest has no description\nerror: failed to prepare local package for uploading\n\nCaused by:\n  could not execute process `rustc -vV` (never executed)\n\nCaused by:\n  No such file or directory (os error 2)\n'),
    'error: failed to prepare local package for uploading: could not execute process `rustc -vV` (never executed): No such file or directory (os error 2)');
  assert.equal(cargoFailureLine('error: all dependencies must have a version specified when packaging.\ndependency `x` does not specify a version\nNote: more\n'),
    'error: all dependencies must have a version specified when packaging.: dependency `x` does not specify a version');
  assert.equal(cargoFailureLine('error: one\n\nCaused by:\n  of one\nerror: two\n\nCaused by:\n  of two\n'), 'error: two: of two', 'the error that ended the run');
  assert.equal(cargoFailureLine('Error: no release manifest for Rust 1.75\n'), 'Error: no release manifest for Rust 1.75', 'the script\'s own errors, as before');
  assert.equal(cargoFailureLine('fatal: unable to access\n'), 'fatal: unable to access');
});

test('what the crate says of itself is only used when it is a commit and a plain path', async () => {
  const read = (json) => vcsInfoOf(new Map([['.cargo_vcs_info.json', Buffer.from(json)]]));
  assert.deepEqual(read(vcs()), { commit: COMMIT, dir: 'crates/x' });
  assert.deepEqual(read(JSON.stringify({ git: { sha1: COMMIT, dirty: true }, path_in_vcs: '' })), { commit: COMMIT, dir: null });
  for (const dir of ['../x', '/etc', 'a/../../b', 'a b', '$(id)', 'a\nb']) assert.equal(read(vcs({ path_in_vcs: dir })).dir, null, dir);
  for (const sha1 of ['v1.0.0', '--upload-pack=x', COMMIT.slice(1), `${COMMIT}0`, 1]) assert.equal(read(JSON.stringify({ git: { sha1 } })).commit, null, String(sha1));
  assert.deepEqual(read('not json'), { commit: null, dir: null });
  assert.deepEqual(vcsInfoOf(new Map()), { commit: null, dir: null });
  const hostile = await build({}, { files: { ...FILES, '.cargo_vcs_info.json': vcs({ path_in_vcs: '../../etc' }) } });
  assert.equal(hostile.calls[0].DIR, '');
});

test('names and versions that are not crates.io\'s never reach an address or a container', async () => {
  for (const n of ['x', 'serde_json', 'a-b', 'X9']) assert.ok(isCrateName(n), n);
  for (const n of ['', '@scope/x', 'a/b', '../x', 'a b', '-x', 'x'.repeat(65), 'ä']) assert.ok(!isCrateName(n), n);
  for (const v of ['1.0.0', '0.6.0-pre.1', '1.0.0+build.5', '2.0.0-rc.3']) assert.ok(isCrateVersion(v), v);
  for (const v of ['', '1.0', '^1.0.0', '1.0.0/..', '1.0.0 ', 'v1.0.0']) assert.ok(!isCrateVersion(v), v);
  const bad = await build({}, { name: 'a/b' });
  assert.equal(bad.r.result, 'unsupported');
  assert.equal(bad.asked.length, 0);
  assert.equal(bad.calls.length, 0);
});

test('a version crates.io does not have is unsupported; a registry that cannot be reached, or a crate that is not the registry\'s, throws', async () => {
  const absent = await build({}, { apiStatus: 404 });
  assert.equal(absent.r.result, 'unsupported');
  assert.equal(absent.r.note, 'Not on crates.io');
  assert.equal(absent.calls.length, 0);
  await assert.rejects(build({}, { apiStatus: 503 }), /HTTP 503/);
  await assert.rejects(build({}, { checksum: 'f'.repeat(64) }), /does not have the registry's checksum/);
});

test('comparison: files cargo writes and no dependant reads may differ, line endings too, anything else may not', () => {
  const a = crate(FILES);
  const same = compareCrates(a, a);
  assert.equal(crateReproducedNote(same), 'Byte-identical crate');
  const lock = compareCrates(a, crate({ ...FILES, 'Cargo.lock': 'version = 4\n' }));
  assert.deepEqual([lock.changed, lock.notRead], [[], ['Cargo.lock']]);
  assert.equal(crateReproducedNote(lock), 'All other files identical; Cargo.lock differs (written by cargo, not read when the crate is a dependency)');
  const noLock = { ...FILES }; delete noLock['Cargo.lock'];
  const both = compareCrates(a, crate({ ...noLock, '.cargo_vcs_info.json': vcs({ path_in_vcs: '' }) }));
  assert.deepEqual([both.missing, both.extra, both.notRead], [[], [], ['.cargo_vcs_info.json', 'Cargo.lock']]);
  assert.match(crateReproducedNote(both), /; \.cargo_vcs_info\.json and Cargo\.lock differ \(/);
  const crlf = compareCrates(crate({ ...FILES, 'src/lib.rs': 'pub fn one() {}\r\n' }), a);
  assert.deepEqual([crlf.changed, crlf.lineEndings], [[], ['src/lib.rs']]);
  assert.equal(crateReproducedNote(crlf), 'All 5 files identical apart from line endings in 1 file');
  assert.equal(crateReproducedNote(compareCrates(crate({ ...FILES, 'src/lib.rs': 'pub fn one() {}\r\n', 'Cargo.lock': '' }), a)),
    'All other files identical apart from line endings in 1 file; Cargo.lock differs (written by cargo, not read when the crate is a dependency)');
  // tar metadata only: another gzip level
  const repacked = zlib.gzipSync(zlib.gunzipSync(a), { level: 1 });
  assert.equal(crateReproducedNote(compareCrates(a, repacked)), 'All 5 files identical; archive metadata differs');
  for (const [files, note] of [
    [{ ...FILES, 'src/lib.rs': 'pub fn evil() {}\n' }, '1 of 5 files differ (src/lib.rs)'],
    [{ ...FILES, 'Cargo.toml': '[package]\nname = "x"\nversion = "1.0.0"\nbuild = "b.rs"\n' }, '1 of 5 files differ (Cargo.toml)'],
    [{ ...FILES, 'Cargo.toml.orig': '' }, '1 of 5 files differ (Cargo.toml.orig)'],
    [{ ...FILES, 'build.rs': 'fn main() {}' }, '1 extra (build.rs)'],
    [{ 'Cargo.toml': FILES['Cargo.toml'], 'Cargo.toml.orig': FILES['Cargo.toml.orig'], 'Cargo.lock': FILES['Cargo.lock'], '.cargo_vcs_info.json': FILES['.cargo_vcs_info.json'] }, '1 missing (src/lib.rs)'],
  ]) {
    const cmp = compareCrates(a, crate(files));
    assert.equal(crateReproducedNote(cmp), null, note);
    assert.equal(crateDiffNote(cmp), note);
  }
  assert.throws(() => compareCrates(a, Buffer.from('x')), /^Error: The rebuilt crate: /);
});

const MANIFEST = `# THIS FILE IS AUTOMATICALLY GENERATED BY CARGO
[package]
edition = "2021"
name = "x"
version = "1.0.0"
build = "build.rs"
keywords = ["a", "b"]

[lib]
name = "x"
path = "src/lib.rs"

[[test]]
name = "one"
path = "tests/one.rs"

[[test]]
name = "two"
path = "tests/two.rs"
required-features = ["std"]

[dependencies.libc]
version = "0.2.150"
features = ["extra_traits"]
default-features = false

[target.'cfg(unix)'.dependencies.rand]
version = "0.8"

[features]
default = ["std"]
std = []
`;

test('Cargo.toml as data: the same when only how it is written differs, the order of a target list, or resolver', () => {
  const same = (ours) => manifestSameData(Buffer.from(MANIFEST), Buffer.from(ours));
  const swap = (a, b) => MANIFEST.replace(a, b);
  // written differently: the comment, the layout of an array, the quotes of a table name, tables and keys in another order
  const rewritten = `# another comment

[features]
std = []
default = [
    "std",
]

[package]
name = "x"
version = '1.0.0'
edition = "2021"
build = "build.rs"
keywords = [
    "a",
    "b",
]

[lib]
path = "src/lib.rs"
name = "x"

[dependencies]
libc = { version = "0.2.150", default-features = false, features = ["extra_traits"] }

[target."cfg(unix)".dependencies.rand]
version = "0.8"

[[test]]
name = "one"
path = "tests/one.rs"

[[test]]
name = "two"
path = "tests/two.rs"
required-features = ["std"]
`;
  assert.deepEqual(same(rewritten), []);
  assert.deepEqual(same(swap('edition = "2021"', 'edition = "2021"\nresolver = "2"')), ['resolver']);
  assert.deepEqual(manifestSameData(Buffer.from(swap('edition = "2021"', 'edition = "2021"\nresolver = "2"')), Buffer.from(MANIFEST)), ['resolver'], 'on either side');
  const reordered = swap('[[test]]\nname = "one"\npath = "tests/one.rs"\n\n[[test]]\nname = "two"\npath = "tests/two.rs"\nrequired-features = ["std"]\n', '[[test]]\nname = "two"\npath = "tests/two.rs"\nrequired-features = ["std"]\n\n[[test]]\nname = "one"\npath = "tests/one.rs"\n');
  assert.notEqual(reordered, MANIFEST);
  assert.deepEqual(same(reordered), ['target-order']);
  assert.deepEqual(same(reordered.replace('edition = "2021"', 'edition = "2021"\nresolver = "2"')), ['target-order', 'resolver']);
  // everything else in the data is a difference
  for (const [what, ours] of [
    ['a dependency version', swap('0.2.150', '0.2.151')],
    ['a dependency feature', swap('features = ["extra_traits"]', 'features = ["extra_traits", "std"]')],
    ['default features of a dependency', swap('default-features = false\n', '')],
    ['another dependency', swap('[features]', '[dependencies.evil]\nversion = "1"\n\n[features]')],
    ['a feature', swap('default = ["std"]', 'default = []')],
    ['the order of an array that is no target list', swap('keywords = ["a", "b"]', 'keywords = ["b", "a"]')],
    ['the build script', swap('build = "build.rs"', 'build = "other.rs"')],
    ['no build script', swap('build = "build.rs"\n', '')],
    ['build = false', swap('build = "build.rs"', 'build = false')],
    ['the library path', swap('path = "src/lib.rs"', 'path = "src/other.rs"')],
    ['the edition', swap('edition = "2021"', 'edition = "2018"')],
    ['one test target more', `${MANIFEST}\n[[test]]\nname = "three"\npath = "tests/three.rs"\n`],
    ['a test target with another path', swap('path = "tests/one.rs"', 'path = "tests/evil.rs"')],
    ['autolib', swap('edition = "2021"', 'edition = "2021"\nautolib = false')],
    ['a resolver that is not the package\'s', swap('[features]', '[workspace]\nresolver = "2"\n\n[features]')],
    ['a links key', swap('edition = "2021"', 'edition = "2021"\nlinks = "z"')],
    ['a resolver cargo does not know', swap('edition = "2021"', 'edition = "2021"\nresolver = "9"')],
    ['a resolver that is a number', swap('edition = "2021"', 'edition = "2021"\nresolver = 2')],
    ['a resolver that is a table', `${MANIFEST}\n[package.resolver]\nversion = "2"\n`],
    ['resolver and another key of the package', swap('edition = "2021"', 'edition = "2018"\nresolver = "2"')],
    ['a target dependency under another condition', swap("cfg(unix)", "cfg(windows)")],
    ['an integer where a float was', `${MANIFEST}\n[package.metadata.x]\nn = 1\n`.replace('n = 1', 'n = 1.0')],
    ['no TOML', `${MANIFEST}\n[package]\nname = "y"\n`],
    ['a key twice', swap('version = "1.0.0"', 'version = "1.0.0"\nversion = "1.0.0"')],
    ['nothing', ''],
  ]) assert.equal(what === 'an integer where a float was' ? manifestSameData(Buffer.from(`${MANIFEST}\n[package.metadata.x]\nn = 1\n`), Buffer.from(ours)) : same(ours), null, what);
  assert.deepEqual(manifestSameData(Buffer.from(`${MANIFEST}\n[package.metadata.x]\nn = 1\n`), Buffer.from(`${MANIFEST}\n[package.metadata.x]\nn = 0x1\n`)), [], 'the same integer, written another way');
  // bytes that are no text, and a file too large to be a manifest
  assert.equal(manifestSameData(Buffer.concat([Buffer.from('a = "'), Buffer.from([0xff]), Buffer.from('"\n')]), Buffer.concat([Buffer.from('a = "'), Buffer.from([0xfe]), Buffer.from('"\n')])), null);
  assert.equal(manifestSameData(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(MANIFEST)]), Buffer.from(MANIFEST)), null, 'a byte order mark');
  const withResolver = (v) => Buffer.from(swap('edition = "2021"', `edition = "2021"\nresolver = ${v}`));
  assert.deepEqual(manifestSameData(withResolver('"1"'), withResolver('"2"')), ['resolver'], 'another resolver cargo knows');
  assert.equal(manifestSameData(withResolver('"9"'), withResolver('"2"')), null);
  assert.equal(manifestSameData(withResolver('"2"'), withResolver('2')), null);
  // A multi-line string: not compared as data at all. smol-toml 1.9.1 reads the first pair as the same; cargo
  // keeps the fourth quote as part of the value, so the published crate would name another build script.
  const q = '"'.repeat(3), l = "'".repeat(3), plain = '[package]\nname = "x"\nbuild = "build.rs"\n';
  assert.equal(manifestSameData(Buffer.from(`[package]\nname = "x"\nbuild = ${q}build.rs\\\n${q}"\n`), Buffer.from(plain)), null, 'a quote of the value after a line-ending backslash');
  assert.equal(manifestSameData(Buffer.from(`# c\n[package]\nname = "x"\nbuild = ${q}build.rs${q}\n`), Buffer.from(plain)), null, 'any multi-line string');
  assert.equal(manifestSameData(Buffer.from(plain), Buffer.from(`[package]\nname = "x"\nbuild = ${l}build.rs${l}\n`)), null, 'of either kind, on either side');
  assert.deepEqual(manifestSameData(Buffer.from(`# c\n${plain}`), Buffer.from(plain)), [], 'the same pair without one');
  const big = Buffer.from(`${MANIFEST}# ${'x'.repeat(2 ** 20)}\n`);
  assert.equal(manifestSameData(big, Buffer.from(MANIFEST)), null);
  assert.equal(manifestSameData(Buffer.from(MANIFEST), big), null);
  assert.equal(manifestSameData(Buffer.from(`a = ${'['.repeat(20000)}${']'.repeat(20000)}\n`), Buffer.from('a = []\n')), null, 'nested deeper than any manifest');
});

test('comparison: a Cargo.toml that says the same counts as reproduced and the note says what differs; only the crate\'s own', async () => {
  const files = { ...FILES, 'Cargo.toml': MANIFEST };
  const a = crate(files);
  const commented = compareCrates(a, crate({ ...files, 'Cargo.toml': `# other words\n${MANIFEST}` }));
  assert.deepEqual([commented.changed, commented.manifest, commented.identical], [[], [], false]);
  assert.equal(crateReproducedNote(commented), 'All other files identical; Cargo.toml holds the same data, written as another cargo writes it');
  const resolver = compareCrates(a, crate({ ...files, 'Cargo.toml': MANIFEST.replace('edition = "2021"', 'edition = "2021"\nresolver = "2"'), 'Cargo.lock': 'version = 4\n' }));
  assert.equal(crateReproducedNote(resolver), 'All other files identical; Cargo.toml holds the same data apart from resolver (ignored when the crate is a dependency); Cargo.lock differs (written by cargo, not read when the crate is a dependency)');
  const order = MANIFEST.replace('name = "one"\npath = "tests/one.rs"', 'name = "0"\npath = "tests/0.rs"').replace('name = "two"\npath = "tests/two.rs"\nrequired-features = ["std"]', 'name = "one"\npath = "tests/one.rs"').replace('name = "0"\npath = "tests/0.rs"', 'name = "two"\npath = "tests/two.rs"\nrequired-features = ["std"]');
  const reordered = compareCrates(crate({ ...files, 'src/lib.rs': 'pub fn one() {}\r\n' }), crate({ ...files, 'Cargo.toml': order }));
  assert.deepEqual(reordered.manifest, ['target-order']);
  assert.equal(crateReproducedNote(reordered), 'All other files identical apart from line endings in 1 file; Cargo.toml holds the same data apart from the order of a target list (the same targets)');
  assert.equal(compareCrates(a, a).manifest, null, 'nothing to say of a file that is the same');
  const crlfManifest = compareCrates(a, crate({ ...files, 'Cargo.toml': MANIFEST.replace(/\n/g, '\r\n') }));
  assert.deepEqual([crlfManifest.lineEndings, crlfManifest.manifest, crlfManifest.changed], [['Cargo.toml'], null, []], 'line endings are said as line endings');
  // but not a line ending inside a string of the manifest: that is part of a value, and which one depends on the cargo that reads it
  const text = (eol) => `[package]\nname = "x"\nversion = "1.0.0"\ndescription = ${'"'.repeat(3)}a${eol}b${'"'.repeat(3)}\n`;
  const inString = compareCrates(crate({ ...files, 'Cargo.toml': text('\r\n') }), crate({ ...files, 'Cargo.toml': text('\n') }));
  assert.deepEqual([inString.lineEndings, inString.manifest, inString.changed], [[], null, ['Cargo.toml']]);
  // a manifest deeper in the crate differs while the crate's own says the same: still a difference
  const deeper = compareCrates(crate({ ...files, 'fixture/Cargo.toml': MANIFEST }), crate({ ...files, 'Cargo.toml': `# other words\n${MANIFEST}`, 'fixture/Cargo.toml': `# other words\n${MANIFEST}` }));
  assert.deepEqual([deeper.changed, deeper.manifest], [['fixture/Cargo.toml'], []]);
  assert.equal(crateReproducedNote(deeper), null);
  // another file in the crate differs: the manifest's reason does not make it reproduced
  const andMore = compareCrates(a, crate({ ...files, 'Cargo.toml': `# other words\n${MANIFEST}`, 'src/lib.rs': 'pub fn evil() {}\n' }));
  assert.equal(crateReproducedNote(andMore), null);
  assert.equal(crateDiffNote(andMore), '1 of 5 files differ (src/lib.rs)');
  // a manifest deeper in the crate, and the publisher's original, are files like any other
  for (const other of ['fixture/Cargo.toml', 'Cargo.toml.orig']) {
    const cmp = compareCrates(crate({ ...files, [other]: MANIFEST }), crate({ ...files, [other]: `# other words\n${MANIFEST}` }));
    assert.deepEqual([cmp.changed, cmp.manifest], [[other], null], other);
    assert.equal(crateReproducedNote(cmp), null, other);
  }
  const real = compareCrates(a, crate({ ...files, 'Cargo.toml': MANIFEST.replace('0.2.150', '0.2.151') }));
  assert.deepEqual([real.changed, real.manifest], [['Cargo.toml'], null]);
  assert.equal(crateDiffNote(real), '1 of 5 files differ (Cargo.toml)');
  // through the build: the first cargo writes other data, the second the same data in other words
  const all = Object.fromEntries(['1.75', '1.77', '1.73', '1.76', '1.74', '1.71'].map(v => [v, 'rewritten']));
  const built = await build({ packs: { ...all, 1.75: 'other', 1.71: 'other' } }, { files });
  assert.equal(built.r.result, 'reproduced');
  assert.equal(built.r.note, 'All other files identical; Cargo.toml holds the same data, written as another cargo writes it');
  assert.equal(built.r.toolchain, 'cargo 1.77.0', 'the first cargo that came that close');
  assert.equal(built.calls.filter(c => c.PHASE === 'package').length, 6, 'the other cargos are still tried: one of them may write the very file');
  // and when one does, that one is judged: the same file says more than the same data
  const exact = await build({ packs: { 1.75: 'rewritten', 1.77: 'rewritten', 1.73: 'published' } }, { files });
  assert.equal(exact.r.note, 'Byte-identical crate');
  assert.equal(exact.r.toolchain, 'cargo 1.73.0');
  assert.deepEqual(exact.calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV), ['1.75', '1.77', '1.73'], 'nothing is tried after that');
  const fewer = await build({ packs: { ...all, 1.77: 'rewritten', 1.75: 'rewritten' } }, { files, rewritten: MANIFEST.replace('edition = "2021"', 'edition = "2021"\nresolver = "2"') });
  assert.equal(fewer.r.note, 'All other files identical; Cargo.toml holds the same data apart from resolver (ignored when the crate is a dependency)');
  assert.equal(fewer.r.toolchain, 'cargo 1.75.0', 'the same distance every time: the first try stands');
  // the same data in other words is closer than the same data apart from resolver
  const words = await build({ packs: { ...all, 1.73: 'commented' } }, { files, rewritten: MANIFEST.replace('edition = "2021"', 'edition = "2021"\nresolver = "2"') });
  assert.equal(words.r.note, 'All other files identical; Cargo.toml holds the same data, written as another cargo writes it');
  assert.equal(words.r.toolchain, 'cargo 1.73.0');
  // packed outside git: the very file there is taken before the same data in git
  const noRecord = { ...files }; delete noRecord['.cargo_vcs_info.json'];
  const outside = await build({ packs: all, nogit: 'published' }, { files: noRecord });
  assert.equal(outside.r.note, 'Byte-identical crate, packed outside git as the published crate was');
  assert.equal(outside.calls.filter(c => c.PHASE === 'package').length, 1, 'and nothing is tried after it');
  const differs = await build({ packs: all }, { files, rewritten: MANIFEST.replace('0.2.150', '0.2.151') });
  assert.equal(differs.r.result, 'failed');
  assert.equal(differs.r.note, 'Rebuilt tarball differs: 1 of 5 files differ (Cargo.toml)');
});

test('a crate is only compared when cargo would read the same files: one gzip member, no links', async () => {
  const a = crate(FILES);
  assert.equal(crateFiles(a).size, 5);
  // cargo unpacks the first member only; a reader of all members would also see src/extra.rs
  const two = Buffer.concat([zlib.gzipSync(tar(FILES, 'x-1.0.0', { end: false })), zlib.gzipSync(tar({ 'src/extra.rs': 'pub fn x() {}\n' }))]);
  assert.equal(zlib.gunzipSync(two).length, tar(FILES, 'x-1.0.0', { end: false }).length + tar({ 'src/extra.rs': 'pub fn x() {}\n' }).length, 'the fixture is what it says: two members, read as one archive by zlib');
  assert.throws(() => crateFiles(two), /more than one gzip member/);
  assert.throws(() => crateFiles(Buffer.concat([a, Buffer.from('x')])), /more than one gzip member, or data after it/);
  assert.throws(() => crateFiles(crate({ ...FILES, 'build.rs': { link: 'src/lib.rs' } })), /Not a plain tar archive: a link/);
  assert.throws(() => crateFiles(Buffer.from('not gzip at all, but long enough')), /Not a gzip file/);
  assert.throws(() => crateFiles(a.subarray(0, a.length - 12)), /./, 'cut short');
  // with a file name in the gzip header, as `gzip` writes one
  const named = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 3]), Buffer.from('x.tar\0'), a.subarray(10)]);
  assert.equal(crateFiles(named).size, 5);
  assert.throws(() => compareCrates(a, two), /^Error: The rebuilt crate: Not a plain crate/);
  const { r, calls } = await build({}, { registryCrate: two });
  assert.equal(r.result, 'failed');
  assert.match(r.note, /^The registry's crate could not be read: Not a plain crate: more than one gzip member/);
  assert.equal(calls.length, 0, 'nothing is cloned for it');
});

test('a publish day that is no date does not stop the build: today\'s cargo is tried', async () => {
  const { r, calls } = await build({}, { published: '2024-13-45T00:00:00Z' });
  assert.equal(r.result, 'reproduced');
  assert.equal(calls[1].CARGOV, `1.${rustMinorAt(NOW, NOW)}`);
});

test('the cargo of a day: the stable release then, never older than the oldest that works nor one that is not out yet', () => {
  // release days of the official manifests (channel-rust-1.N.0.toml)
  for (const [day, minor] of [['2018-12-06', 31], ['2019-12-19', 40], ['2021-10-21', 56], ['2023-03-09', 68], ['2023-12-28', 75], ['2025-02-20', 85], ['2026-07-09', 97]]) {
    assert.equal(rustMinorAt(`${day}T00:00:00Z`, NOW), minor, day);
    assert.equal(rustMinorAt(new Date(Date.parse(`${day}T00:00:00Z`) - 1000).toISOString(), NOW), Math.max(OLDEST_CARGO, minor - 1), `the second before ${day}`);
  }
  assert.equal(rustMinorAt('2016-05-08T00:00:00Z', NOW), OLDEST_CARGO);
  assert.equal(rustMinorAt('2030-01-01T00:00:00Z', NOW), rustMinorAt(NOW, NOW), 'a day to come');
  assert.equal(rustMinorAt('nonsense', NOW), rustMinorAt(NOW, NOW), 'a day that cannot be read: today\'s');
  assert.deepEqual(cargoMinorsFor('2024-13-45T00:00:00Z', NOW), cargoMinorsFor(null, NOW), 'a date that is none');
  assert.deepEqual(cargoMinorsFor('2024-01-10T00:00:00Z', NOW), [75, 77, 73, 76, 74, 71]);
  const newest = rustMinorAt(NOW, NOW);
  assert.deepEqual(cargoMinorsFor(new Date(NOW).toISOString(), NOW), [newest, newest - 2, newest - 1, newest - 4], 'no cargo that is not released yet');
  assert.deepEqual(cargoMinorsFor('2018-12-10T00:00:00Z', NOW), [31, 33, 32]);
  assert.deepEqual(cargoMinorsFor(null, NOW)[0], newest, 'no publish day known: today\'s');
  assert.deepEqual(cargoMinorsFor('2024-01-10T00:00:00Z', NOW, 60), [60, 75, 77, 73, 76, 74, 71], 'the release the repository pins comes first');
  assert.deepEqual(cargoMinorsFor('2024-01-10T00:00:00Z', NOW, 76), [76, 75, 77, 73, 74, 71], 'and is tried once');
  for (const none of [null, undefined, 30, newest + 1, 1.5, '75']) assert.deepEqual(cargoMinorsFor('2024-01-10T00:00:00Z', NOW, none), [75, 77, 73, 76, 74, 71], `no usable pin: ${none}`);
});

test('the release a repository pins is tried first, and only a plain release number is taken for one', async () => {
  for (const [said, minor] of [['1.81', 81], ['1.81.0', 81], [' 1.60 ', 60], ['1.7', 7]]) assert.equal(pinnedMinor(said), minor, said);
  for (const said of [undefined, null, '', 'stable', 'nightly-2024-05-01', '1', '2.0', '1.81.0.1', '1.8100', '1.81-beta', '1.81; id', '1.81\n1.60', 'v1.81']) assert.equal(pinnedMinor(said), null, String(said));
  const pinned = await build({ toolchain: '1.60', packs: { 1.75: 'other' } });
  assert.equal(pinned.r.result, 'reproduced');
  assert.equal(pinned.r.toolchain, 'cargo 1.60.0');
  assert.deepEqual(pinned.calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV), ['1.60'], 'packed with the pinned cargo, before the one of the publish day');
  assert.match(fs.readFileSync(pinned.r.log, 'utf8'), /^== cargo to try: 1\.60, 1\.75, 1\.77, 1\.73, 1\.76, 1\.74, 1\.71 \(1\.60 is the one the repository pins\)$/m);
  const wrong = await build({ toolchain: '1.60', packs: { '1.60': 'other' } });
  assert.equal(wrong.r.toolchain, 'cargo 1.75.0', 'a pin that does not pack the published crate is one try, the others follow');
  assert.deepEqual(wrong.calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV), ['1.60', '1.75']);
  for (const toolchain of ['nightly', '1.5', '1.999', '1.60 1.61']) {
    const { calls } = await build({ toolchain });
    assert.deepEqual(calls.filter(c => c.PHASE === 'package').map(c => c.CARGOV), ['1.75'], `${toolchain}: not a release there is a cargo for`);
  }
  const none = await build();
  assert.match(fs.readFileSync(none.r.log, 'utf8'), /^== cargo to try: 1\.75, 1\.77, 1\.73, 1\.76, 1\.74, 1\.71$/m);
});

test('the clone step reads the pinned release from the closest toolchain file, as text', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-toolchain-'));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  const from = CARGO_SCRIPT.indexOf('  d="${DIR:-.}"; case "$at" in'), to = CARGO_SCRIPT.indexOf('  done\n  ;;\npackage)');
  assert.ok(from > 0 && to > from, 'the part of the script that looks for the file');
  const part = CARGO_SCRIPT.slice(from, to + '  done\n'.length).replaceAll('/work/src', root);
  const said = (DIR, at = '') => execFileSync('bash', ['-c', `set -eu\n${part}`], { env: { PATH: process.env.PATH, DIR, at }, encoding: 'utf8' }).trim();
  assert.equal(said('', ''), '', 'no file: nothing is said');
  put('rust-toolchain.toml', '[toolchain]\nchannel = "1.81.0"\ncomponents = [ "clippy", "rustfmt" ]\n');
  put('crates/a/src/lib.rs', '');
  assert.equal(said(''), '== toolchain file: 1.81');
  assert.equal(said('crates/a'), '== toolchain file: 1.81', 'the file of a directory above');
  put('crates/a/rust-toolchain.toml', "[toolchain]\n# why\nchannel = '1.70' # since\n");
  assert.equal(said('crates/a'), '== toolchain file: 1.70', 'the closest one');
  assert.equal(said('wrong/place', 'crates/a'), '== toolchain file: 1.70', 'from where the crate was found');
  assert.equal(said('crates/a', '?'), '== toolchain file: 1.70');
  put('old/rust-toolchain', '1.65.0\r\n');
  put('old/rust-toolchain.toml', '[toolchain]\nchannel = "1.99"\n');
  assert.equal(said('old'), '== toolchain file: 1.65', 'the older name wins, as for rustup, in its one-line form');
  put('nightly/rust-toolchain.toml', '[toolchain]\nchannel = "nightly-2024-05-01"\n');
  assert.equal(said('nightly'), '== toolchain file names no release', 'the closest file decides, also when it names none');
  assert.equal(said('nightly/deeper'), '== toolchain file names no release');
  put('hostile/rust-toolchain.toml', 'channel = "1.50"; $(id)\nchannel = "1.5000"\nchannel = "1.60\n== package directory: x"\n');
  assert.equal(said('hostile'), '== toolchain file names no release', 'a line that is more than a release number is not one');
  fs.mkdirSync(path.join(root, 'linked'));
  fs.symlinkSync('/etc/hostname', path.join(root, 'linked', 'rust-toolchain'));
  assert.equal(said('linked'), '== toolchain file: 1.81', 'a link is not read');
});

test('the repository of a crate is asked once and kept; the tag only when it is needed', async () => {
  const db = openDb(':memory:');
  let resolved = 0, listed = 0;
  const opts = { resolve: async (p) => { resolved++; assert.equal(p.ecosystem, 'cargo'); return { url: 'https://github.com/x/x' }; }, lsRemote: async () => { listed++; return new Map([['v1.0.0', COMMIT]]); } };
  const s = await cargoSourceOf(db, 'x', '1.0.0', opts);
  assert.equal(s.repoUrl, 'https://github.com/x/x');
  assert.equal(listed, 0);
  await cargoSourceOf(db, 'x', '1.0.1', opts);
  assert.equal(resolved, 1);
  assert.equal((await s.tagOf()).ref, 'v1.0.0');
  assert.equal(listed, 1);
  assert.equal(await cargoSourceOf(db, 'none', '1.0.0', { ...opts, resolve: async () => ({ url: null }) }), null);
  const offline = await cargoSourceOf(db, 'x', '1.0.0', { ...opts, lsRemote: async () => { throw new Error('could not resolve host'); } });
  assert.deepEqual(await offline.tagOf(), { ref: null, commit: null, unlisted: 'could not resolve host' });
});

test('the queue holds crates beside npm packages: each row says its ecosystem, and one does not hide the other', () => {
  const db = openDb(':memory:');
  saveCandidates(db, [
    { ecosystem: 'npm', name: 'base64', version: '1.0.0', wallets: 2, wallets_any: 2 },
    { ecosystem: 'cargo', name: 'base64', version: '1.0.0', wallets: 3, wallets_any: 3 },
    { ecosystem: 'cargo', name: 'serde', version: '1.0.0', wallets: 1, wallets_any: 1 },
    { ecosystem: 'gradle', name: 'com.squareup.okhttp3:okhttp', version: '1.0.0', wallets: 9, wallets_any: 9 },
  ]);
  assert.deepEqual(pending(db).map(labelOf), ['base64@1.0.0'], 'npm when nothing is said, as before');
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf), ['cargo:base64@1.0.0', 'base64@1.0.0', 'cargo:serde@1.0.0'], 'most wallets first; nothing there is no build for');
  assert.deepEqual(pending(db, { ecosystem: 'cargo' }).map(c => c.ecosystem), ['cargo', 'cargo']);
  saveRebuild(db, { ecosystem: 'cargo', name: 'base64', version: '1.0.0', result: 'reproduced', note: 'Byte-identical crate' });
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf), ['base64@1.0.0', 'cargo:serde@1.0.0'], 'the crate is done, the npm package of that name is not');
  db.prepare(`INSERT INTO google (ecosystem, name, version) VALUES ('cargo', 'serde', '1.0.0')`).run();
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf), ['base64@1.0.0'], 'what Google attests is not built again');
  const feed = feedRows(db);
  assert.deepEqual(feed.map(r => [r.ecosystem, r.name, r.verdict, r.wallets]), [['cargo', 'base64', 'reproduced', 3]]);
});

test('a failed package step gets its second try a day later, like the other steps with a network', () => {
  const db = openDb(':memory:');
  saveCandidates(db, [{ ecosystem: 'cargo', name: 'x', version: '1.0.0', wallets: 1, wallets_any: 1 }]);
  saveRebuild(db, { ecosystem: 'cargo', name: 'x', version: '1.0.0', result: 'failed', note: 'package failed: spurious network error', phase: 'package' });
  assert.equal(pending(db, { ecosystem: 'cargo' }).length, 0, 'not the same day');
  db.prepare(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days')`).run();
  assert.equal(pending(db, { ecosystem: 'cargo' }).length, 1);
  saveRebuild(db, { ecosystem: 'cargo', name: 'x', version: '1.0.0', result: 'failed', note: 'package failed: spurious network error', phase: 'package' });
  db.prepare(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days')`).run();
  assert.equal(pending(db, { ecosystem: 'cargo' }).length, 0, 'the second failure stands');
});

test('a crate that differed before its Cargo.toml was compared as data is packed once more, and only such a one', () => {
  const db = openDb(':memory:');
  const rows = [
    ['cargo', 'differed', { result: 'failed', note: 'Rebuilt tarball differs: 1 of 8 files differ (Cargo.toml)', phase: 'compare' }],
    ['cargo', 'done', { result: 'reproduced', note: 'Byte-identical crate' }],
    ['cargo', 'no-commit', { result: 'failed', note: 'The crate names no commit, and the repository has no tag for this version' }],
    ['cargo', 'absent', { result: 'unsupported', note: 'Not on crates.io', phase: 'source' }],
    ['cargo', 'recipe', { result: 'failed', note: 'Rebuilt tarball differs: 1 of 8 files differ (Cargo.toml)', phase: 'compare', recipe: 'r1' }],
    ['npm', 'package', { result: 'failed', note: 'Rebuilt tarball differs: 1 of 8 files differ (package.json)', phase: 'compare' }],
  ];
  saveCandidates(db, rows.map(([ecosystem, name]) => ({ ecosystem, name, version: '1.0.0', wallets: 1, wallets_any: 1 })));
  for (const [ecosystem, name, r] of rows) saveRebuild(db, { ecosystem, name, version: '1.0.0', ...r });
  const names = () => pending(db, { ecosystem: ECOSYSTEMS, recipeKeys: ['r1'] }).map(labelOf);
  assert.ok(db.prepare(`SELECT value FROM meta WHERE key = 'cargo_manifest_as_data'`).get().value, 'a new database has the date of the rule');
  assert.deepEqual(names(), [], 'judged with the rule: stands');
  // (the rule on build scripts is older than these results: it asks for none of them again)
  db.exec(`UPDATE rebuilds SET finished_at = '2026-12-01 00:00:00'; UPDATE meta SET value = '2026-01-01 00:00:00' WHERE key = 'build_must_run'`);
  assert.deepEqual(names(), ['cargo:differed@1.0.0'], 'judged before the rule');
  assert.equal(feedRows(db).find(r => r.name === 'differed').verdict, 'unknown-command', 'until it is built again the result stays');
  saveRebuild(db, { ecosystem: 'cargo', name: 'differed', version: '1.0.0', result: 'failed', note: 'Rebuilt tarball differs: 1 of 8 files differ (Cargo.toml)', phase: 'compare' });
  assert.deepEqual(names(), [], 'differs again: not packed a third time');
  db.exec(`UPDATE rebuilds SET finished_at = '2026-12-01 00:00:00'; DELETE FROM meta WHERE key = 'cargo_manifest_as_data'`);
  assert.deepEqual(names(), [], 'without the date of the rule nothing counts as from before it');
});

test('a crate that is packed once more and then fails on the network still has its second try', () => {
  const db = openDb(':memory:');
  saveCandidates(db, [{ ecosystem: 'cargo', name: 'x', version: '1.0.0', wallets: 1, wallets_any: 1 }, { ecosystem: 'npm', name: 'y', version: '1.0.0', wallets: 1, wallets_any: 1 }]);
  const names = () => pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf);
  const fails = (ecosystem, name) => saveRebuild(db, { ecosystem, name, version: '1.0.0', result: 'failed', note: 'package failed: spurious network error', phase: ecosystem === 'cargo' ? 'package' : 'install' });
  saveRebuild(db, { ecosystem: 'cargo', name: 'x', version: '1.0.0', result: 'failed', note: 'Rebuilt tarball differs: 1 of 8 files differ (Cargo.toml)', phase: 'compare' });
  fails('npm', 'y');
  db.exec(`UPDATE rebuilds SET finished_at = '2026-12-01 00:00:00'; UPDATE attempts SET finished_at = '2026-12-01 00:00:00'`); // all of it before the rule
  assert.deepEqual(names(), ['cargo:x@1.0.0', 'y@1.0.0'], 'the crate for the rule, the npm package for its second try');
  fails('cargo', 'x'); fails('npm', 'y');
  assert.deepEqual(names(), [], 'not the same day');
  db.exec(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days')`);
  assert.deepEqual(names(), ['cargo:x@1.0.0'], 'the try of before the rule does not use up the crate\'s second one; an npm package has had its two');
  fails('cargo', 'x');
  db.exec(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days')`);
  assert.deepEqual(names(), [], 'the second failure since the rule stands');
});

test('the service builds crates and npm packages in one queue and sets one aside without the other', async () => {
  const db = openDb(':memory:');
  saveCandidates(db, [
    { ecosystem: 'npm', name: 'same', version: '1.0.0', wallets: 2, wallets_any: 2 },
    { ecosystem: 'cargo', name: 'same', version: '1.0.0', wallets: 3, wallets_any: 3 },
  ]);
  db.prepare(`INSERT INTO meta (key, value) VALUES ('last_sync_ms', ?)`).run(String(Date.now()));
  const built = [];
  let sleeps = 0;
  await serveLoop({
    db, sync: async () => ({}), ecosystem: ECOSYSTEMS, log: () => {},
    step: async (c) => { built.push(labelOf(c)); if (c.ecosystem === 'cargo') throw new Error('crates.io: HTTP 503'); saveRebuild(db, { ecosystem: c.ecosystem, name: c.name, version: c.version, result: 'reproduced' }); },
    sleep: async () => { sleeps++; }, shouldStop: () => sleeps >= 2,
  });
  assert.deepEqual(built, ['cargo:same@1.0.0', 'same@1.0.0'], 'the crate that threw is set aside; the npm package of the same name and version is still built');
});

test('the sandbox script: cargo is started outside the checkout, compiles nothing, and takes its cargo by hash', () => {
  assert.ok(!CARGO_SCRIPT.includes('__CARGO_LOCATE__'));
  assert.match(CARGO_SCRIPT, /cd "\$T\/empty"/);
  assert.match(CARGO_SCRIPT, /package --no-verify "\$@" \$only --manifest-path/);
  assert.match(CARGO_SCRIPT, /export RUSTC="\$T\/bin\/rustc"/, 'the compiler cargo may ask is the script that only says its version');
  assert.match(CARGO_SCRIPT, /sha256sum -c --quiet \|\| \{ echo "Error/);
  assert.match(CARGO_SCRIPT, /case "\$url" in https:\/\/static\.rust-lang\.org\/dist\/\*\) ;;/);
  assert.doesNotMatch(CARGO_SCRIPT, /cargo (build|check|test|run|install)\b/);
  assert.doesNotMatch(CARGO_SCRIPT, /(cat|tail)[^\n]*submodules\.log/, 'git\'s words on submodules, which carry names the repository chose, stay out of the log');
  execFileSync('bash', ['-n'], { input: CARGO_SCRIPT });
});

test('cargo-locate.js finds the crate by the name of its [package] table, and only when there is exactly one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-locate-'));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  const script = fs.readFileSync(new URL('../cargo-locate.js', import.meta.url), 'utf8');
  const locate = (dir, name) => execFileSync('node', ['-e', script, root, dir, name], { encoding: 'utf8' });
  put('Cargo.toml', '[workspace]\nmembers = ["a", "b"]\n[workspace.package]\nname = "decoy"\n');
  put('a/Cargo.toml', '[package]\nname = "alpha"\nversion = "1.0.0"\n\n[dependencies]\nname = "beta"\n[lib]\nname = "gamma"\n');
  put('b/deep/Cargo.toml', '# comment\n[package]\nedition = "2021"\nname="beta"\n');
  put('target/package/alpha-1.0.0/Cargo.toml', '[package]\nname = "alpha"\n');
  put('c/Cargo.toml', "[package]\nname = 'single'\n");
  assert.equal(locate('a', 'alpha'), '', 'where the crate says: nothing to add');
  assert.equal(locate('.', 'alpha'), 'a');
  assert.equal(locate('wrong/place', 'beta'), 'b/deep');
  assert.equal(locate('.', 'single'), 'c');
  assert.equal(locate('.', 'gamma'), '?', 'the name of a [lib] is not the crate\'s');
  assert.equal(locate('.', 'decoy'), '?');
  put('d/Cargo.toml', '[package]\nname = "alpha"\n');
  assert.equal(locate('.', 'alpha'), '?', 'two crates of the name');
  assert.equal(locate('a', 'alpha'), '', 'still the one the crate names');
  fs.symlinkSync(path.join(root, 'c'), path.join(root, 'link'));
  assert.equal(locate('.', 'single'), 'c', 'links are not followed');
  // A directory name is the repository's to choose, and the path is printed into the log the host reads.
  put(`evil\ncommit ${'d'.repeat(40)} 2026-01-01T00:00:00+00:00\n== package directory: x/Cargo.toml`, '[package]\nname = "forger"\n');
  assert.equal(locate('.', 'forger'), '?', 'a path with a line break is never printed');
  put('with space/Cargo.toml', '[package]\nname = "spaced"\n');
  assert.equal(locate('.', 'spaced'), '?');
  put('root/Cargo.toml', '[package]\nname = "top"\n');
  assert.equal(execFileSync('node', ['-e', script, path.join(root, 'root'), 'x', 'top'], { encoding: 'utf8' }), '.');
});
