// What the host does with a build's output. The container is faked
// (fake-container-cli.mjs): these are the paths a hostile package steers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { rebuildNpm, sourceOf, boundedLog } from '../rebuild.mjs';
import { openDb, saveCandidates, saveRebuild, pending } from '../db.mjs';
import { LIMITS, SCRIPT, usedBytes, removeTree } from '../sandbox.mjs';
import { execFileSync, spawnSync } from 'child_process';

const cli = fileURLToPath(new URL('./fake-container-cli.mjs', import.meta.url));

// A minimal ustar archive, as in source_analysis/test/rebuilds.test.mjs
function tgz(files) {
  const blocks = [];
  for (const [name, body] of Object.entries(files)) {
    const h = Buffer.alloc(512), b = Buffer.from(body);
    h.write(`package/${name}`, 0, 100, 'utf8');
    h.write(b.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('        ', 148); h.write('0', 156); h.write('ustar\0' + '00', 257);
    let sum = 0; for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148); // the reader takes no header with a wrong checksum
    blocks.push(h, b, Buffer.alloc((512 - (b.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function build(mode, { doc = {}, source = { repoUrl: 'https://github.com/x/x', ref: 'v1.0.0', commit: null }, workspace = '', directory = '', unhooked = '', first = '', buildFailed = '', asPnpm = '', withLicence = '', phaseMs = 20000 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-build-'));
  const registry = tgz({ 'index.js': 'module.exports = 1;\n', 'package.json': '{"name":"x","version":"1.0.0"}' });
  fs.writeFileSync(path.join(root, 'registry.tgz'), registry);
  fs.writeFileSync(path.join(root, 'source.tgz'), tgz({ 'package.json': '{"name":"x","version":"1.0.0"}' }));
  fs.writeFileSync(path.join(root, 'other.tgz'), tgz({ 'index.js': 'module.exports = 2;\n', 'package.json': '{"name":"x","version":"1.0.0"}' }));
  fs.writeFileSync(path.join(root, 'far.tgz'), tgz({ 'package.json': '{"name":"x","version":"0.0.0"}', 'junk.js': '' }));
  Object.assign(process.env, { FAKE_FAR_TGZ: path.join(root, 'far.tgz'), FAKE_BUILD: mode, FAKE_TGZ: path.join(root, 'registry.tgz'), FAKE_SOURCE_TGZ: path.join(root, 'source.tgz'), FAKE_OTHER_TGZ: path.join(root, 'other.tgz'), FAKE_CALLS: path.join(root, 'calls'), FAKE_WORKSPACE: workspace, FAKE_DIRECTORY: directory, FAKE_UNHOOKED: unhooked, FAKE_FIRST: first, FAKE_BUILD_FAILED: buildFailed, FAKE_AS_PNPM: asPnpm, FAKE_WITH_LICENCE: withLicence });
  const fetchImpl = async (url) => (String(url).endsWith('.tgz')
    ? { ok: true, arrayBuffer: async () => registry }
    : { ok: true, json: async () => ({ dist: { tarball: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz' }, _nodeVersion: '20.1.0', _npmVersion: '10.0.0', ...doc }) });
  const r = await rebuildNpm({ name: 'x', version: '1.0.0', source, workRoot: path.join(root, 'work'), fetchImpl, cli, limits: { ...LIMITS, phaseMs } });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { r, root, calls };
}

test('a build that leaves the registry\'s tarball is reproduced, with the commit that was checked out', async () => {
  const { r, calls } = await build('ok');
  assert.equal(r.result, 'reproduced');
  assert.equal(r.commit, 'c'.repeat(40));
  assert.equal(r.phase, null);
  assert.deepEqual(calls.map(c => c.PHASE), ['clone', 'install', 'build']);
});

test('a workspace member that its own directory does not build is unsupported, not failed', async () => {
  const member = await build('source-only', { workspace: 'clone' });
  assert.equal(member.r.result, 'unsupported');
  assert.match(member.r.note, /^Member of a workspace, whose root build is not run here: .*1 missing \(index\.js\)/);
  assert.equal(member.r.phase, 'build');
  const scriptFails = await build('no-tarball', { workspace: 'clone' });
  assert.equal(scriptFails.r.result, 'unsupported', 'its own script needs what the root build makes');
  assert.match(scriptFails.r.note, /build failed: /);
  assert.equal((await build('ok', { workspace: 'clone' })).r.result, 'reproduced', 'a member that needs no build');
  assert.equal((await build('clone-fails', { workspace: 'clone' })).r.phase, 'clone', 'a failed step before the build keeps its name');
});

test('a package of its own that lacks published files is failed; a build cannot call itself a workspace member', async () => {
  const own = await build('source-only');
  assert.equal(own.r.result, 'failed');
  assert.match(own.r.note, /^Rebuilt tarball differs: 1 missing \(index\.js\)/);
  assert.equal(own.r.phase, 'compare');
  assert.equal((await build('no-tarball')).r.result, 'failed');
  const forged = await build('source-only', { workspace: 'build' });
  assert.equal(forged.r.result, 'failed', 'only the clone step, where no repository code runs, is believed');
  assert.equal((await build('source-only', { workspace: 'install' })).r.result, 'failed');
  // a clone that fills the log, so that the start of the later steps is cut from what is kept
  const long = await build('long-clone', { workspace: 'build' });
  assert.equal(long.r.result, 'failed', 'read after the clone step, not from the whole log');
  assert.equal(long.r.commit, 'c'.repeat(40), 'nor can a build name the commit it was built from');
  assert.equal((await build('source-only', { directory: 'a\u2028== workspace member: x' })).r.result, 'failed', 'a line is what ends in a line feed');
});

test('what publishers run before npm publish: the package packed after it is judged when closer, unless the first is the published one', async () => {
  const built = await build('after-build');
  assert.equal(built.r.result, 'reproduced');
  assert.equal(built.r.note, 'Byte-identical tarball after its pre-publish steps');
  assert.deepEqual(built.calls.map(c => `${c.PHASE} ${c.network}`), ['clone default', 'install default', 'build none', 'after-build none'], 'the repository\'s code never runs with a network');
  const first = await build('after-build:first-is-published');
  assert.equal(first.r.result, 'reproduced');
  assert.equal(first.r.note, 'Byte-identical tarball');
  assert.deepEqual(first.calls.map(c => c.PHASE), ['clone', 'install', 'build'], 'nothing is left to run: its build script, if it has one, ran in a publish hook');
  const differs = await build('after-build:differs');
  assert.equal(differs.r.result, 'failed');
  assert.match(differs.r.note, /^Rebuilt tarball differs after its pre-publish steps: 1 of 2 files differ \(index\.js\)/);
  assert.match(fs.readFileSync(differs.r.log, 'utf8'), /^== comparison after its pre-publish steps \{/m);
  const farther = await build('after-build:farther');
  assert.match(farther.r.note, /^Rebuilt tarball differs: 1 of 2 files differ \(index\.js\)/, 'a second step that differs in more files changes nothing');
  assert.ok(built.calls.every(c => c.VERSION === '1.0.0'), 'the sandbox is told the version, for the release tools that write it at publish');
  for (const mode of ['after-build:link', 'after-build:garbage', 'after-build:fails', 'source-only']) {
    const { r } = await build(mode);
    assert.equal(r.result, 'failed', mode);
    assert.match(r.note, /^Rebuilt tarball differs: 1 missing \(index\.js\)/, `${mode}: a second step that fails or leaves nothing readable changes nothing`);
  }
});

test('the package packed as lerna and pnpm publish it is judged when it is the closer one', async () => {
  const pnpm = ', packed with pnpm', licence = ', with the root\'s licence file';
  // npm's pack differs, pnpm's is the published package
  const a = await build('after-build:differs', { asPnpm: 'published' });
  assert.equal(a.r.result, 'reproduced');
  assert.equal(a.r.note, `Byte-identical tarball after its pre-publish steps${pnpm}`);
  assert.deepEqual(a.calls.map(c => `${c.PHASE} ${c.network}`), ['clone default', 'install default', 'build none', 'after-build none'], 'no step more, and none with a network');
  assert.match(fs.readFileSync(a.r.log, 'utf8'), /^== comparison after its pre-publish steps, packed with pnpm \{/m);
  // the same for npm's pack with the root's licence file
  assert.equal((await build('after-build:differs', { withLicence: 'published' })).r.note, `Byte-identical tarball after its pre-publish steps${licence}`);
  assert.equal((await build('after-build:differs', { withLicence: 'other', asPnpm: 'published' })).r.note, `Byte-identical tarball after its pre-publish steps${pnpm}`);
  // a publisher who ran npm in such a repository: npm's pack is the published package, and stays the one that is judged
  assert.equal((await build('after-build', { asPnpm: 'other', withLicence: 'other' })).r.note, 'Byte-identical tarball after its pre-publish steps');
  assert.equal((await build('after-build', { asPnpm: 'published', withLicence: 'published' })).r.note, 'Byte-identical tarball after its pre-publish steps', 'npm\'s pack wins a tie');
  assert.equal((await build('after-build:differs', { asPnpm: 'published', withLicence: 'published' })).r.note, `Byte-identical tarball after its pre-publish steps${licence}`, 'then npm\'s pack with the licence file');
  // the step packed nothing with npm (no build script), only the other way
  assert.equal((await build('after-build:none', { asPnpm: 'published' })).r.note, `Byte-identical tarball after its pre-publish steps${pnpm}`);
  // all differ: the closest one, and a tie is npm's
  assert.match((await build('after-build:farther', { asPnpm: 'other' })).r.note, /^Rebuilt tarball differs after its pre-publish steps, packed with pnpm: 1 of 2 files differ \(index\.js\)/);
  assert.match((await build('after-build:differs', { asPnpm: 'other', withLicence: 'other' })).r.note, /^Rebuilt tarball differs after its pre-publish steps: 1 of 2 files differ \(index\.js\)/);
  // nothing readable, or a step that failed: as if it was not there
  for (const how of ['link', 'garbage']) {
    assert.match((await build('after-build:differs', { asPnpm: how, withLicence: how })).r.note, /^Rebuilt tarball differs after its pre-publish steps: 1 of 2 files differ \(index\.js\)/, how);
    assert.equal((await build('after-build', { asPnpm: how, withLicence: how })).r.note, 'Byte-identical tarball after its pre-publish steps', how);
  }
  assert.match((await build('after-build:fails', { asPnpm: 'published', withLicence: 'published' })).r.note, /^Rebuilt tarball differs: 1 missing \(index\.js\)/, 'a step that fails changes nothing');
  // files of these names left by the build step are not what the step after it packed
  assert.equal((await build('ok', { asPnpm: 'build' })).r.note, 'Byte-identical tarball', 'and are no second package of the build step');
  assert.match((await build('after-build:differs', { asPnpm: 'build' })).r.note, /^Rebuilt tarball differs after its pre-publish steps: 1 of 2 files differ \(index\.js\)/);
  // built files in git: the build script has to finish here too, and then the closest package is judged
  const git = { unhooked: 'clone', first: 'published' };
  assert.equal((await build('after-build:differs', { ...git, asPnpm: 'published' })).r.note, `Byte-identical tarball after its pre-publish steps${pnpm}`);
  assert.match((await build('after-build:fails', { ...git, asPnpm: 'published' })).r.note, /^Not confirmed by a build: /);
});

test('built files in git are not reproduced until the build script made them again', async () => {
  // the source as it is packs to the published package, and no publish hook runs the package's build script
  const git = { unhooked: 'clone', first: 'published' };
  const built = await build('after-build', git);
  assert.equal(built.r.result, 'reproduced');
  assert.equal(built.r.note, 'Byte-identical tarball after its pre-publish steps');
  assert.deepEqual(built.calls.map(c => `${c.PHASE} ${c.network} ${c.MUST_BUILD || ''}`.trim()), ['clone default', 'install default', 'build none', 'after-build none 1'], 'the build script has to finish, and never has a network');
  const differs = await build('after-build:differs', git);
  assert.equal(differs.r.result, 'failed');
  assert.equal(differs.r.phase, 'compare');
  assert.match(differs.r.note, /^Rebuilt tarball differs after its pre-publish steps: 1 of 2 files differ \(index\.js\).* \(the tagged source as it is packs to the published package\)$/, 'what the build makes is judged, also when it is farther from the published package than the source');
  for (const mode of ['after-build:fails', 'after-build:link', 'after-build:garbage', 'ok']) {
    const { r } = await build(mode === 'ok' ? 'after-build:none' : mode, git);
    assert.equal(r.result, 'failed', mode);
    assert.equal(r.phase, 'build', mode);
    assert.match(r.note, /^Not confirmed by a build: the tagged source as it is packs to the published package, but its build script failed: /, mode);
  }
  assert.match((await build('after-build:fails', git)).r.note, /failed: npm error tsc: not found$/);
  const hangs = await build('after-build:hangs', { ...git, phaseMs: 1500 });
  assert.match(hangs.r.note, /but its build script did not finish in 0\.025 minutes$/);
  // the same when the hooks and the build script failed in the build step and the source was packed as it is
  const failedBefore = await build('after-build:fails', { first: 'published', buildFailed: '1' });
  assert.equal(failedBefore.r.result, 'failed');
  assert.match(failedBefore.r.note, /^Not confirmed by a build: /);
  assert.equal((await build('after-build', { first: 'published', buildFailed: '1' })).r.note, 'Byte-identical tarball after its pre-publish steps');
  // what the clone step says counts, before any code of the repository ran: a build cannot say it, and nothing can unsay it
  const says = await build('after-build:fails', { unhooked: 'build', first: 'published' });
  assert.equal(says.r.note, 'Byte-identical tarball');
  assert.deepEqual(says.calls.map(c => c.PHASE), ['clone', 'install', 'build']);
  // a source that does not pack to the published package: as before, the closer one is judged and a failed step changes nothing
  const notInGit = await build('after-build:fails', { unhooked: 'clone' });
  assert.match(notInGit.r.note, /^Rebuilt tarball differs: 1 missing \(index\.js\)/);
  assert.equal(notInGit.calls.at(-1).MUST_BUILD, undefined);
  assert.equal((await build('after-build', { unhooked: 'clone' })).r.note, 'Byte-identical tarball after its pre-publish steps');
});

test('results of before the build rule are built once more, and stay in place until then', () => {
  const db = openDb(':memory:');
  saveCandidates(db, ['old', 'old-built', 'old-recipe', 'old-failed', 'new'].map((name, i) => ({ ecosystem: 'npm', name, version: '1.0.0', wallets: 9 - i, wallets_any: 9 - i })));
  const row = (name, over = {}) => saveRebuild(db, { ecosystem: 'npm', name, version: '1.0.0', result: 'reproduced', note: 'Byte-identical tarball', ...over });
  row('old'); row('old-built', { note: 'All 3 files identical; tarball metadata differs after `npm run build`' }); row('old-recipe', { recipe: 'mono@abc' }); row('old-failed', { result: 'failed', note: 'Rebuilt tarball differs: 1 missing (index.js)', phase: 'compare' });
  db.exec(`UPDATE rebuilds SET finished_at = '2026-12-01 00:00:00'`);
  row('new');
  const names = (opts) => pending(db, opts).map(c => c.name);
  assert.deepEqual(names(), ['old'], 'not the ones a build step or a recipe confirmed, nor a result of today');
  assert.deepEqual(names({ retry: true }), ['old', 'old-failed']);
  assert.equal(db.prepare(`SELECT result FROM rebuilds WHERE name = 'old'`).get().result, 'reproduced', 'still shown until it is built again');
  row('old', { result: 'failed', note: 'Not confirmed by a build: …', phase: 'build' });
  assert.deepEqual(names(), [], 'judged under the rule: it stands');
  db.exec(`UPDATE rebuilds SET finished_at = '2026-12-01 00:00:00' WHERE name = 'new'`);
  assert.deepEqual(names(), ['new']);
  row('new');
  assert.deepEqual(names(), [], 'reproduced again: not built a third time');
  db.exec(`UPDATE rebuilds SET finished_at = '2026-12-01 00:00:00'; DELETE FROM meta WHERE key = 'build_must_run'`);
  assert.deepEqual(names(), [], 'without the date of the rule nothing counts as from before it');
});

test('a package that is not where the registry says is built where the clone step found it, or not at all', async () => {
  const found = await build('ok', { directory: 'packages/fs/x' });
  assert.equal(found.r.result, 'reproduced');
  assert.deepEqual(found.calls.map(c => `${c.PHASE} ${c.NAME} ${c.DIR}`), ['clone x ', 'install x packages/fs/x', 'build x packages/fs/x']);
  const moved = await build('ok', { directory: 'packages/x', doc: { repository: { url: 'u', directory: 'old/x' } } });
  assert.deepEqual(moved.calls.map(c => c.DIR), ['old/x', 'packages/x', 'packages/x']);
  for (const directory of ['?', '../../etc', 'a b']) {
    const { r, calls } = await build('ok', { directory });
    assert.equal(r.result, 'failed', directory);
    assert.match(r.note, /does not have exactly one package of this name/, directory);
    assert.equal(r.phase, null, 'not a step that is tried again');
    assert.equal(calls.length, 1, 'nothing is installed or built');
  }
});

test('only a regular file is read as the tarball: not a pipe, which never ends, nor a link out of the directory', async () => {
  for (const mode of ['pipe', 'link']) {
    const { r } = await build(mode);
    assert.equal(r.result, 'failed', mode);
    assert.match(r.note, /something other than a file/, mode);
    assert.equal(r.phase, 'build');
  }
});

test('a tarball that cannot be unpacked is a failed build, not an error that is retried forever', async () => {
  const { r } = await build('garbage');
  assert.equal(r.result, 'failed');
  assert.match(r.note, /could not be compared/);
  assert.equal(r.phase, 'compare');
});

test('a flood of output is cut on disk and never read whole', async () => {
  const { r } = await build('flood');
  assert.equal(r.result, 'reproduced');
  const log = fs.readFileSync(r.log, 'utf8');
  assert.ok(log.length < 250000, `${log.length} bytes kept`);
  assert.match(log, /bytes left out/);
  assert.match(log, /^commit c{40}/m, 'the start of the log, where the commit is, is kept');
});

test('boundedLog keeps the first and last part of a large file', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-log-')), 'l');
  fs.writeFileSync(file, `start\n${'x'.repeat(5000)}\nend`);
  const text = boundedLog(file, 1000);
  assert.ok(text.startsWith('start\n') && text.endsWith('\nend') && text.length < 1100);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  fs.writeFileSync(file, 'short');
  assert.equal(boundedLog(file, 1000), 'short');
});

test('what the registry says about npm and the package directory is used only when it is plain', async () => {
  const hostile = await build('ok', { doc: { _npmVersion: 'https://example.com/npm.tgz' } });
  assert.equal(hostile.calls[1].NPMV, '', 'a URL is not handed to npm install -g npm@…');
  assert.equal((await build('ok', { doc: { _npmVersion: '6.14.18' } })).calls[1].NPMV, '6.14.18');
  const dir = await build('ok', { doc: { repository: { url: 'https://github.com/x/x', directory: `p\ncommit ${'a'.repeat(40)}` } } });
  assert.equal(dir.r.result, 'failed');
  assert.match(dir.r.note, /not a plain path/);
  assert.equal(dir.calls.length, 0, 'nothing ran');
  assert.equal((await build('ok', { doc: { repository: { url: 'u', directory: 'packages/x-y' } } })).calls[0].DIR, 'packages/x-y');
  // the registry's document is JSON: a value need not be a string
  assert.match((await build('ok', { doc: { repository: { url: 'u', directory: ['p'] } } })).r.note, /not a plain path/);
  assert.equal((await build('ok', { doc: { _npmVersion: ['6.14.18'] } })).calls[1].NPMV, '');
});

test('a build that makes its files unreadable still counts against the disk limit and is cleaned up', async () => {
  const { r, root } = await build('locked');
  assert.deepEqual([r.result, r.phase], ['failed', 'build']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'work', 'x@1.0.0')).sort(), ['build.log', 'out']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-locked-'));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a', 'f'), 'x'.repeat(50000));
  fs.chmodSync(path.join(dir, 'a'), 0o000);
  assert.ok(usedBytes([dir]) >= 50000, 'what is below a closed directory is counted');
  fs.chmodSync(path.join(dir, 'a'), 0o000);
  removeTree(dir);
  assert.ok(!fs.existsSync(dir));
});

test('a failed clone names its step; a failure is cleaned up after; an error that is thrown leaves nothing on disk', async () => {
  const { r, root } = await build('clone-fails');
  assert.equal(r.result, 'failed');
  assert.equal(r.phase, 'clone');
  assert.match(r.note, /^clone failed: fatal: unable to access/);
  assert.ok(!fs.existsSync(path.join(root, 'work', 'x@1.0.0', 'work')));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-throw-'));
  const fetchImpl = async (url) => (String(url).endsWith('.tgz') ? { ok: false, status: 503 } : { ok: true, json: async () => ({ dist: { tarball: 'https://r/x.tgz' } }) });
  await assert.rejects(rebuildNpm({ name: 'x', version: '1.0.0', source: null, workRoot: work, fetchImpl, cli }), /HTTP 503/);
  assert.deepEqual(fs.readdirSync(work), []);
});

test('a version the registry does not have is kept as unsupported, not thrown, and not tried again', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-404-'));
  const fetchImpl = async () => ({ ok: false, status: 404 });
  const r = await rebuildNpm({ name: 'string-width-cjs', version: '4.2.3', source: null, workRoot: work, fetchImpl, cli });
  assert.equal(r.result, 'unsupported');
  assert.equal(r.note, 'Not on the npm registry');
  assert.deepEqual(fs.readdirSync(work), []);
  const db = openDb(':memory:');
  saveCandidates(db, [{ ecosystem: 'npm', name: 'string-width-cjs', version: '4.2.3', wallets: 3, wallets_any: 3 }]);
  saveRebuild(db, r);
  assert.deepEqual(pending(db, { limit: 5 }), []);
});

test('source: a repository that cannot be listed falls back to the registry\'s commit, and says so when there is none', async () => {
  const db = openDb(':memory:');
  const resolve = async () => ({ url: 'https://github.com/x/x' });
  const down = async () => { throw new Error('fatal: unable to access: Could not resolve host'); };
  const withHead = await sourceOf(db, 'x', '1.0.0', { resolve, lsRemote: down, provenance: async () => ({ gitHead: 'a'.repeat(40), published: true }) });
  assert.equal(withHead.ref, 'a'.repeat(40));
  const none = await sourceOf(db, 'x', '1.0.0', { resolve, lsRemote: down, provenance: async () => ({ gitHead: null, published: true }) });
  assert.equal(none.ref, null);
  assert.match(none.unlisted, /Could not resolve host/);
  const { r } = await build('ok', { source: none });
  assert.deepEqual([r.result, r.phase], ['failed', 'source']);
  for (const gitHead of ['--upload-pack=x', ['a'.repeat(40)]]) {
    const odd = await sourceOf(db, 'x', '1.0.0', { resolve, lsRemote: async () => new Map(), provenance: async () => ({ gitHead, published: true }) });
    assert.deepEqual([odd.ref, odd.commit], [null, null], 'a gitHead that is not a commit id is never checked out');
  }
  await assert.rejects(sourceOf(db, 'x', '1.0.0', { resolve, lsRemote: async () => new Map(), provenance: async () => { throw new Error('npm x@1.0.0: HTTP 503'); } }), /HTTP 503/, 'a registry that cannot be asked is not "no commit for this version"');
  const tagged = await sourceOf(db, 'x', '1.0.0', { resolve, lsRemote: async () => new Map([['v1.0.0', 'b'.repeat(40)]]), provenance: async () => null });
  assert.deepEqual([tagged.ref, tagged.commit, tagged.unlisted], ['v1.0.0', 'b'.repeat(40), null]);
});

test('a failure in a step that needs the network is tried once more, a day later; other failures and a second failure stand', () => {
  const db = openDb(':memory:');
  const c = (name) => ({ ecosystem: 'npm', name, version: '1.0.0', wallets: 1, wallets_any: 1 });
  saveCandidates(db, ['clone', 'install', 'source', 'build', 'compare', 'fresh', 'twice', 'nophase'].map(c));
  const fail = (name, phase) => saveRebuild(db, { ecosystem: 'npm', name, version: '1.0.0', result: 'failed', note: 'x', ...(phase ? { phase } : {}) });
  for (const p of ['clone', 'install', 'source', 'build', 'compare']) fail(p, p);
  fail('nophase'); // "no source repository": the phase is NULL in the database
  fail('fresh', 'clone'); fail('twice', 'clone'); fail('twice', 'clone');
  assert.deepEqual(pending(db), [], 'nothing is retried on the day it failed');
  db.prepare(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days') WHERE name != 'fresh'`).run();
  assert.deepEqual(pending(db).map(r => r.name), ['clone', 'install', 'source']);
  fail('clone', 'clone');
  db.prepare(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days')`).run();
  assert.deepEqual(pending(db).map(r => r.name), ['fresh', 'install', 'source']);
});

test('a database from before the phase column gets it, read from the note', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-old-')), 'old.db');
  const old = openDb(file);
  old.exec(`ALTER TABLE rebuilds DROP COLUMN phase`);
  const ins = old.prepare(`INSERT INTO rebuilds (ecosystem, name, version, result, note) VALUES ('npm', ?, '1', 'failed', ?)`);
  ins.run('a', 'clone failed: fatal: x'); ins.run('b', 'The install step did not finish in 20 minutes'); ins.run('c', 'Rebuilt tarball differs: 1 of 3 files differ (index.js)');
  old.exec(`UPDATE rebuilds SET finished_at = datetime('now', '-3 days')`);
  old.close();
  const db = openDb(file);
  assert.deepEqual(db.prepare(`SELECT name, phase FROM rebuilds ORDER BY name`).all().map(r => `${r.name}:${r.phase}`), ['a:clone', 'b:install', 'c:null']);
  saveCandidates(db, ['a', 'b', 'c'].map(name => ({ ecosystem: 'npm', name, version: '1', wallets: 1, wallets_any: 1 })));
  assert.deepEqual(pending(db).map(r => r.name), ['a', 'b'], 'the old failures of the build itself are not built again');
});

test('the failures of the first version are built again, once', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-rejudge-')), 'old.db');
  const old = openDb(file);
  const rows = { member: 'Rebuilt tarball differs: 1 of 5 files differ (package.json); 3 missing (LICENSE, lib/index.js, lib/index.js.map)', changed: 'Rebuilt tarball differs: 1 of 3 files differ (index.js)', good: 'Byte-identical tarball' };
  for (const [name, note] of Object.entries(rows)) saveRebuild(old, { ecosystem: 'npm', name, version: '1', result: name === 'good' ? 'reproduced' : 'failed', note, phase: name === 'good' ? null : 'compare' });
  saveCandidates(old, Object.keys(rows).map(name => ({ ecosystem: 'npm', name, version: '1', wallets: 1, wallets_any: 1 })));
  old.exec(`DELETE FROM meta WHERE key = 'rejudged_failures'`); // as a database written by the earlier version
  old.close();
  const db = openDb(file);
  assert.deepEqual(pending(db).map(r => r.name), ['changed', 'member'], 'what was reproduced stays');
  for (const name of ['changed', 'member']) saveRebuild(db, { ecosystem: 'npm', name, version: '1', result: 'failed', note: rows[name], phase: 'compare' });
  db.close();
  assert.deepEqual(pending(openDb(file)).map(r => r.name), [], 'a failure recorded since then stands');
});

test('unsupported versions are not built again, and are built with --retry', () => {
  const db = openDb(':memory:');
  saveCandidates(db, [{ ecosystem: 'npm', name: 'member', version: '1', wallets: 1, wallets_any: 1 }]);
  saveRebuild(db, { ecosystem: 'npm', name: 'member', version: '1', result: 'unsupported', note: 'Member of a workspace', phase: 'build' });
  db.exec(`UPDATE rebuilds SET finished_at = datetime('now', '-3 days')`);
  assert.deepEqual(pending(db), []);
  assert.deepEqual(pending(db, { retry: true }).map(r => r.name), ['member']);
});

test('--match limits the versions to names that contain the text', () => {
  const db = openDb(':memory:');
  saveCandidates(db, ['@stablelib/binary', '@stablelib/int', 'stablelib-ish', 'bs58'].map((name, i) => ({ ecosystem: 'npm', name, version: '1', wallets: 9 - i, wallets_any: 9 - i })));
  saveRebuild(db, { ecosystem: 'npm', name: '@stablelib/int', version: '1', result: 'unsupported', note: 'Member of a workspace', phase: 'build' });
  saveRebuild(db, { ecosystem: 'npm', name: '@stablelib/binary', version: '1', result: 'reproduced', note: 'Byte-identical tarball' });
  assert.deepEqual(pending(db, { match: '@stablelib/' }).map(r => r.name), []);
  assert.deepEqual(pending(db, { retry: true, match: '@stablelib/' }).map(r => r.name), ['@stablelib/int'], 'what was reproduced stays');
  assert.deepEqual(pending(db, { retry: true, match: 'stablelib' }).map(r => r.name), ['@stablelib/int', 'stablelib-ish']);
  assert.deepEqual(pending(db, { retry: true, match: '%' }).map(r => r.name), [], 'plain text, not a LIKE pattern');
  assert.deepEqual(pending(db, { retry: true }).map(r => r.name), ['@stablelib/int', 'stablelib-ish', 'bs58'], 'no --match: everything');
});

// manifest-check.js as the sandbox runs it: the text between the quotes of `node -e`
const CHECK = /node -e '([^']*)'/.exec(SCRIPT)[1];
function check(mode, files, pkg = '.', more = []) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-manifest-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  const args = ['scripts', 'unhooked-build'].includes(mode) ? [path.join(repo, pkg)] : [repo, path.join(repo, pkg), ...more];
  // FORCE_COLOR as `node --test` sets it in a terminal: the shell compares this output as plain text
  return execFileSync('node', ['-e', CHECK, mode, ...args], { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '1' } }).trim();
}

const checkNamed = (mode, files, pkg, name) => check(mode, files, pkg, [name]);

test('dependencies from a registry or the repository pass; a git repository, in any of npm\'s spellings, is named', () => {
  const deps = (dependencies, extra = {}) => ({ 'package.json': { name: 'x', dependencies, ...extra } });
  assert.equal(check('sources', deps({ a: '^1.0.0', b: 'npm:@s/c@1.0', c: 'file:../c', d: 'latest', e: '>=1 <2 || 3.x', f: '../sibling', g: './lib/g', h: 'workspace:*', i: '' })), '');
  for (const spec of ['github:u/r', 'u/r', 'u/r#semver:^1', 'git+https://github.com/u/r.git', 'git+ssh://git@github.com/u/r.git', 'git://github.com/u/r.git',
    'https://github.com/u/r.git', 'https://github.com/u/r', 'git@github.com:u/r.git', 'gist:11081aaa281', 'https://gitlab.com/u/r.git#x', 'gitlab:u/r', 'bitbucket:u/r', 'https://example.com/d.tgz']) {
    assert.equal(check('sources', deps({ dep: spec })), `dep@${spec}`, spec);
  }
  for (const field of ['devDependencies', 'optionalDependencies', 'peerDependencies']) assert.equal(check('sources', { 'package.json': { [field]: { dep: 'u/r' } } }), 'dep@u/r', field);
  assert.equal(check('sources', deps({}, { overrides: { a: { b: 'github:u/r' }, c: '$c' } })), 'override github:u/r');
  assert.equal(check('sources', deps({}, { resolutions: { 'a/**/b': 'u/r' } })), 'override u/r');
  assert.equal(check('sources', deps({}, { pnpm: { overrides: { a: 'u/r' } } })), 'override u/r');
  assert.equal(check('sources', deps({ dep: ['u/r'] })), 'dep@u/r', 'a value that is not a string is not a version');
  // Yarn's patch: is as good as what it patches
  assert.equal(check('sources', deps({ a: 'patch:a@1.3.0#./a.patch', b: 'patch:b@npm%3A1.0.0#./b.patch', c: 'patch:@s/c@npm:^2.0.0#~/.yarn/patches/c.patch', d: 'patch:d@patch:d@npm%253A1.0.0%23./one.patch#./two.patch' })), '');
  for (const spec of ['patch:x@https%3A//github.com/u/r.git%23commit=abc#./p.patch', 'patch:x@u/r#./p.patch', 'patch:x@exec%3A./gen.js#./p.patch', 'patch:x@patch:x@github%253Au/r%23./one.patch#./two.patch', 'patch:x', 'patch:x@%E0%A4%A#./p.patch', 'exec:./gen.js']) {
    assert.equal(check('sources', deps({ dep: spec })), `dep@${spec}`, spec);
  }
});

test('a manifest the check cannot read is not installed; a byte order mark does not hide one', () => {
  assert.equal(check('sources', { 'package.json': `\uFEFF${JSON.stringify({ dependencies: { dep: 'github:u/r' } })}` }), 'dep@github:u/r');
  assert.equal(check('sources', { 'package.json': '{ not json' }), 'package.json cannot be read');
  assert.equal(check('sources', { 'packages/p/package.json': '{ not json' }, 'packages/p'), 'packages/p/package.json cannot be read');
  assert.equal(check('sources', { 'packages/p/package.json': { dependencies: { a: '1.0.0' } } }, 'packages/p'), '', 'a repository root without a manifest, above the package');
});

test('every member of a workspace is read, since the install is for all of them', () => {
  const member = { 'packages/b/package.json': { dependencies: { dep: 'u/r' } }, 'packages/a/package.json': { name: 'a' }, 'node_modules/z/package.json': { dependencies: { dep: 'u/r' } } };
  assert.equal(check('sources', { 'package.json': { workspaces: ['packages/*'] }, ...member }, 'packages/a'), 'packages/b/package.json: dep@u/r');
  assert.equal(check('sources', { 'package.json': {}, 'lerna.json': {}, ...member }, 'packages/a'), 'packages/b/package.json: dep@u/r');
  assert.equal(check('sources', { 'package.json': {}, ...member }, 'packages/a'), '', 'without a workspace, a manifest elsewhere in the repository (a test fixture) is not installed');
});

test('a workspace member is a package below a root that declares a workspace', () => {
  const pkg = { name: 'p', version: '1.0.0' };
  assert.equal(check('workspace', { 'package.json': { workspaces: ['packages/*'] }, 'packages/p/package.json': pkg }, 'packages/p'), '1');
  assert.equal(check('workspace', { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n', 'packages/p/package.json': pkg }, 'packages/p'), '1');
  assert.equal(check('workspace', { 'lerna.json': {}, 'package.json': {}, 'packages/p/package.json': pkg }, 'packages/p'), '1');
  assert.equal(check('workspace', { 'package.json': { workspaces: ['packages/*'] } }, '.'), '0', 'the root itself');
  assert.equal(check('workspace', { 'package.json': {}, 'sub/package.json': pkg }, 'sub'), '0', 'a package in a directory of a repository that is no workspace');
  assert.equal(check('workspace', { 'package.json': '{ not json', 'sub/package.json': pkg }, 'sub'), '0');
});

test('a build script is unhooked when nothing npm runs on publish calls it', () => {
  const unhooked = (scripts) => check('unhooked-build', { 'package.json': { name: 'p', scripts } });
  assert.equal(unhooked({ build: 'tsc && tsc -p tsconfig.cjs.json', test: 'node test' }), '1');
  assert.equal(unhooked({ build: 'tsc', prepare: 'husky install' }), '1', 'a hook that does something else');
  assert.equal(unhooked({ build: 'tsc', prepublishOnly: 'npm run build && npm test' }), '0');
  assert.equal(unhooked({ build: 'rollup -c', prepack: 'yarn build' }), '0');
  assert.equal(unhooked({ build: 'tsc', prepare: 'tsc' }), '0', 'the same command');
  assert.equal(unhooked({ build: 'tsc', prepare: 'npm run build:types' }), '1', 'another script');
  assert.equal(unhooked({ build: 'rollup -c', prepublishOnly: 'tsc --build && node scripts/check-build-env.js' }), '1', 'the word in an option or a file name');
  assert.equal(unhooked({ prepare: 'tsc' }), '0', 'no build script');
  assert.equal(unhooked({ build: ['tsc'] }), '0', 'a script is a string');
  assert.equal(check('unhooked-build', {}), '0', 'no manifest');
});

test('a package is looked up by name when it is not where the registry says', () => {
  const repo = { 'package.json': { name: 'root', workspaces: ['packages/*'] }, 'packages/a/package.json': { name: '@s/a' }, 'packages/b/package.json': { name: '@s/b' }, 'node_modules/@s/a/package.json': { name: '@s/a' } };
  assert.equal(checkNamed('locate', repo, 'packages/a', '@s/a'), '', 'where the registry says');
  assert.equal(checkNamed('locate', repo, '.', '@s/a'), 'packages/a', 'the registry names no directory');
  assert.equal(checkNamed('locate', repo, 'old/a', '@s/a'), 'packages/a', 'the directory is gone');
  assert.equal(checkNamed('locate', repo, 'packages/b', '@s/a'), 'packages/a', 'the directory is another package');
  assert.equal(checkNamed('locate', repo, 'packages/a', 'root'), '.');
  assert.equal(checkNamed('locate', repo, '.', '@s/none'), '?');
  assert.equal(checkNamed('locate', { ...repo, 'test/fixtures/a/package.json': { name: '@s/a' } }, '.', '@s/a'), '?', 'two packages of the name');
  assert.equal(checkNamed('locate', { 'package.json': '{ not json' }, '.', 'x'), '?');
  assert.equal(checkNamed('locate', { 'a\n== workspace member: x/package.json': { name: '@s/a' } }, '.', '@s/a'), '?', 'a directory name is not printed as lines of the clone step');
  assert.equal(checkNamed('locate', { 'a b/package.json': { name: '@s/a' } }, '.', '@s/a'), '?');
});

test('lockfiles: registry tarballs and workspace members pass; git and other sources are named', () => {
  const pj = { 'package.json': { name: 'x' } };
  const lock = (name, body) => check('sources', { ...pj, [name]: body });
  const reg = 'https://registry.npmjs.org';
  assert.equal(lock('package-lock.json', { packages: { 'node_modules/a': { version: '1.0.0', resolved: `${reg}/a/-/a-1.0.0.tgz`, funding: { url: 'https://github.com/sponsors/x' } }, 'node_modules/@s/b': { version: '2.0.0-rc.1', resolved: `${reg}/@s/b/-/b-2.0.0-rc.1.tgz` }, 'node_modules/w': { resolved: 'packages/w', link: true }, 'node_modules/f': { version: 'file:../f' } } }), '');
  assert.equal(lock('npm-shrinkwrap.json', { dependencies: { '@s/b': { version: '2.0.0', from: '@s/b@^2.0.0', resolved: `${reg}/@s/b/-/b-2.0.0.tgz` } } }), '', 'an old shrinkwrap names every package in "from"');
  assert.match(lock('package-lock.json', { packages: { 'node_modules/a': { version: '1.0.0', resolved: 'git+ssh://git@github.com/u/r.git#abc' } } }), /^package-lock.json: "resolved":"git\+ssh/);
  assert.match(lock('package-lock.json', { dependencies: { a: { version: 'github:u/r#abc', from: 'github:u/r' } } }), /^package-lock.json: "version":"github:u\/r#abc"/);
  assert.match(lock('package-lock.json', { dependencies: { a: { version: 'git+https://github.com/u/r.git#abc' } } }), /"version":"git\+https/);
  const yarn = (resolved) => lock('yarn.lock', `a@^1.0.0:\n  version "1.0.0"\n  resolved "${resolved}"\n  integrity sha512-x\n`);
  assert.equal(yarn('https://registry.yarnpkg.com/a/-/a-1.0.0.tgz#abc'), '');
  assert.equal(yarn(`${reg}/@s/b/-/b-1.0.0.tgz`), '');
  for (const r of ['git+https://github.com/u/r.git#abc', 'https://github.com/u/r.git#abc', 'https://codeload.github.com/u/r/tar.gz/abc', 'git://github.com/u/r.git#abc']) assert.match(yarn(r), /^yarn.lock: resolved "/, r);
  // Yarn 2 and newer: one resolution line per package
  const berry = (...resolutions) => lock('yarn.lock', `__metadata:\n  version: 8\n\n${resolutions.map(r => `"x@npm:^1.0.0":\n  version: 1.0.0\n${r}\n  dependencies:\n    resolution: "npm:^1.0.0"\n  languageName: node\n  linkType: hard\n`).join('\n')}`);
  assert.equal(berry('  resolution: "a@npm:1.0.0"', '  resolution: "@s/b@npm:2.0.0-rc.1"', '  resolution: "root@workspace:."', '  resolution: "@s/w@workspace:packages/w"',
    '  resolution: "f@file:./f#./f::hash=3180dd&locator=root%40workspace%3A."', '  resolution: "p@portal:../p::locator=root%40workspace%3A."',
    '  resolution: "resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d"',
    '  resolution: "@s/c@patch:@s/c@npm%3A1.0.0#./.yarn/patches/c.patch::version=1.0.0&hash=abc&locator=root%40workspace%3A."',
    '  resolution: "r@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.pkg.github.com%2Fdownload%2Fr%2F1.0.0%2Fabc"'), '');
  for (const r of ['  resolution: "g@https://github.com/u/r.git#commit=abc"', '  resolution: "g@git://example.com/r.git#commit=abc"', '  resolution: "g@git@github.com:u/r.git#commit=abc"',
    '  resolution: "g@exec:./gen.js#./gen.js::hash=96eb42&locator=root%40workspace%3A."', '  resolution: "g@https://example.com/g.tgz"',
    '  resolution: "g@patch:g@https%3A//github.com/u/r.git%23commit=abc#./p.patch::version=1.0.0&hash=1"',
    // not as Yarn writes it: nothing is read into such a line
    '  resolution: g@npm:1.0.0', '  resolution:', '  "resolution": "g@npm:1.0.0"', '  resolution: "g@npm:1.0.0" # x', "  resolution: 'g@npm:1.0.0'", '  resolution: "g@npm:1.0.0\\u0022"', '  resolution : "g@npm:1.0.0"', 'resolution: {a: "g@npm:1.0.0"}']) {
    assert.match(berry('  resolution: "a@npm:1.0.0"', r), /^yarn.lock: "?resolution/, r);
  }
  assert.equal(lock('pnpm-lock.yaml', `  /a@1.0.0:\n    resolution: {integrity: sha512-xx}\n  /@s/b@1.0.0:\n    resolution: {integrity: sha512-x, tarball: ${reg}/@s/b/-/b-1.0.0.tgz}\n`), '');
  assert.match(lock('pnpm-lock.yaml', '  github.com/u/r/abc:\n    resolution: {commit: abc, repo: https://github.com/u/r.git, type: git}\n'), /type: git/);
  assert.match(lock('pnpm-lock.yaml', '  x:\n    resolution: {tarball: https://codeload.github.com/u/r/tar.gz/abc}\n'), /codeload/);
});

test('build scripts are read from the manifest as data: a directory named package.json is not loaded as a module', () => {
  assert.equal(check('scripts', { 'package.json': { scripts: { build: 'tsc' } } }), '1');
  assert.equal(check('scripts', { 'package.json': { scripts: { test: 'x' } } }), '0');
  assert.equal(check('scripts', { 'package.json': `\uFEFF${JSON.stringify({ scripts: { prepare: 'x' } })}` }), '1');
  const marker = path.join(os.tmpdir(), `depreb-ran-${process.pid}`);
  assert.equal(check('scripts', { 'package.json/index.js': `require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); module.exports = { scripts: { build: "x" } };` }), '0');
  assert.ok(!fs.existsSync(marker), 'the repository\'s file was not executed');
});

test('Yarn 3 and newer is installed in the version the repository names, and only when that is a plain version', () => {
  const yarn = (packageManager) => check('yarn', { 'package.json': { name: 'x', packageManager } });
  assert.equal(yarn('yarn@3.8.0'), '3.8.0');
  assert.equal(yarn('yarn@4.1.1+sha256.f3cc0eda8e5560e529c7147565b30faa43b4e472d90e8634d7134a37c7f59781'), '4.1.1');
  assert.equal(yarn('yarn@4.0.0-rc.50'), '4.0.0-rc.50');
  assert.equal(yarn('yarn@4.9.2+sha512.1fc009bc09d13cfd0e19efa44cbfc2b9cf6ca61482725eb35bbc5e257e093ebf4130db6dfe15d604ff4b79efd8e1e8e99b25fa7d0a6197c9f9826358d4d65c3c'), '4.9.2');
  for (const pm of ['yarn@1.22.22', 'yarn@2.4.3', 'pnpm@9.1.0', 'npm@10.2.0', 'yarn@3', 'yarn@^3.8.0', 'yarn@3.8.0 || x', 'yarn@https://example.com/yarn.tgz', 'yarn@3.8.0+a b', 'yarn@3.8.0\n4.0.0', ['yarn@3.8.0'], undefined]) assert.equal(yarn(pm), '', String(pm));
  assert.equal(check('yarn', { 'package.json': '{ not json' }), '');
  assert.equal(check('yarn', {}), '', 'no manifest at the root');
});

test('.yarnrc.yml: the install gets the settings that say what is installed, never the ones that make yarn run repository files', () => {
  // a stand-in for js-yaml, which the sandbox installs: JSON is YAML
  const yaml = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-yaml-')), 'yaml.js');
  fs.writeFileSync(yaml, 'module.exports = { FAILSAFE_SCHEMA: 1, load: function (text, opts) { if (!opts || opts.schema !== 1 || opts.json !== true) throw new Error("not read as yarn reads it"); return JSON.parse(text); } };');
  const rc = (settings) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-yarnrc-'));
    fs.writeFileSync(path.join(dir, '.yarnrc.yml'), typeof settings === 'string' ? settings : JSON.stringify(settings));
    const r = spawnSync('node', ['-e', CHECK, 'yarnrc', path.join(dir, '.yarnrc.yml'), yaml], { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '1' } });
    return { status: r.status, kept: r.status === 0 ? JSON.parse(r.stdout) : null, left: r.stderr.trim() };
  };
  const kept = { nodeLinker: 'node-modules', nmHoistingLimits: 'workspaces', compressionLevel: '0', enableGlobalCache: 'false', packageExtensions: { 'a@*': { dependencies: { b: '*' } } }, npmScopes: { s: { npmRegistryServer: 'https://registry.npmjs.org' } }, catalog: { react: '^19.0.0' } };
  const r = rc({ ...kept, plugins: [{ path: '.yarn/plugins/x.cjs' }], yarnPath: '.yarn/releases/yarn-3.8.0.cjs', enableConstraintsChecks: 'true', enableScripts: 'true', injectEnvironmentFiles: ['.env'], cacheFolder: '/work/npm-global/bin', npmAuthToken: '${NPM_TOKEN}', 'a setting\nof tomorrow': '1' });
  assert.deepEqual(r.kept, kept);
  assert.equal(r.left, 'plugins, yarnPath, enableConstraintsChecks, enableScripts, injectEnvironmentFiles, cacheFolder, npmAuthToken, a?setting?of?tomorrow');
  assert.deepEqual(rc({}), { status: 0, kept: {}, left: '' });
  assert.deepEqual(rc('null').kept, {}, 'an empty file');
  assert.deepEqual(rc('["plugins"]').kept, {}, 'not a list of settings');
  assert.notEqual(rc('{ not yaml').status, 0, 'a file that cannot be read stops the install');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-yarnrc-'));
  fs.writeFileSync(path.join(dir, 'elsewhere'), '{}');
  fs.symlinkSync('elsewhere', path.join(dir, '.yarnrc.yml'));
  assert.notEqual(spawnSync('node', ['-e', CHECK, 'yarnrc', path.join(dir, '.yarnrc.yml'), yaml], { encoding: 'utf8' }).status, 0, 'a link is not written through');
});

test('the Yarn 3 install runs no script, takes the checked settings, and puts the repository\'s back', () => {
  const install = /yarn_install\(\) \{\n([\s\S]*?)\n\}\n/.exec(SCRIPT)?.[1] || '';
  assert.match(install, /yarn install --immutable --mode=skip-build \|\| code=\$\?$/m, 'enableScripts=false alone still runs the repository\'s own install scripts');
  assert.ok(install.indexOf('manifest yarnrc') < install.indexOf('yarn install --immutable') && install.indexOf('cp /work/yarnrc.install .yarnrc.yml') < install.indexOf('yarn install --immutable'), 'the settings are replaced before yarn starts');
  assert.ok(install.indexOf('cp /work/yarnrc.repository .yarnrc.yml') > install.indexOf('yarn install --immutable'), 'and put back after');
  assert.match(install, /return "\$code"$/, 'a failed install still fails the step, after the file is back');
  // the dependency check, which reads yarn.lock, comes before any installer
  assert.ok(SCRIPT.indexOf('other=$(manifest sources') < SCRIPT.indexOf('then yarn_install'));
});
