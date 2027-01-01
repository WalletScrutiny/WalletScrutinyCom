// The build's own download list (plugins/build-lock.mjs, issue 1000 step 2):
// build-lock.json output files on verifications, fetched by sha256 and
// hash-checked, tied to their build, turned into rows for the OSV check. No
// network: files.nostr.info is a stub. fixtures/build-lock.json is a
// hand-made schema 2 file (scripts/rb/README.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { buildLockRefs, reproducibleVersions } from '../reproducible.mjs';
import { initDatabase, saveReproducibleVersions, getReproducibleVersions, getBuildLockRefs, saveVerifiedRef, recordAnalysis, getAnalyses } from '../ddbbUtils.mjs';
import buildLockPlugin, { buildLockForReaders, loadBuildLock, parseBuildLock, matchBuild, gradleModules, compareWithResolution, npmPackages, compareNpm, lockedPackages, compareLocked, checkBuildLocks, BUILD_LOCK_LOCKFILE } from '../plugins/build-lock.mjs';
import { buildQueries } from '../plugins/osv.mjs';
import { summarizeResults } from '../appAnalysis.mjs';
import { DEFAULT_BRANCH_REF, BUILD_LOCK_VERIFIERS } from '../config.mjs';

// a verifier on the list: only their build-lock.json is used
const LISTED = [...BUILD_LOCK_VERIFIERS][0];
import { buildApp } from '../export.mjs';
import { targetOfLockfile, targetOfLockfileInRepository } from '../products.mjs';

const FIXTURE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'build-lock.json'));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const FIXTURE_SHA = sha256(FIXTURE);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'build-lock-'));
const tmpDb = () => initDatabase(path.join(tmpDir(), 'assets.db'));

// files.nostr.info, serving blobs by sha256 and counting the requests
function blossom(blobs) {
  const stub = async (url) => {
    stub.requests.push(url);
    const body = blobs[url.split('/').pop()];
    return body === undefined
      ? { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      : { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(Buffer.from(body)).buffer };
  };
  stub.requests = [];
  return stub;
}

const verification = ({ pubkey = 'a', id = `ev-${pubkey}`, appId = 'com.example.wallet', version = '1.2.3', platform = 'android', status = 'reproducible', created_at = 100, files = [] } = {}) => ({
  id, pubkey, created_at, kind: 30301,
  tags: [['status', status], ['d', `${appId}:${version}:${platform}:x`], ['i', appId], ['version', version], ['platform', platform],
    ...files.map(([name, hash]) => ['output-file', name, hash])],
});

const ref = (over = {}) => ({ sha256: FIXTURE_SHA, eventId: 'ev-a', pubkey: LISTED, appId: 'com.example.wallet', version: '1.2.3', platform: 'android', ...over });

// pinning's gradle analysis after gradle-resolution: okhttp and kotlin-stdlib
// resolved, appcompat resolved but never downloaded, one floating declaration
const gradleRow = (name, version, extra = {}) => ({ ecosystem: 'gradle', lockfile: 'app/build.gradle (gradle resolution)', name, version, resolved: '', integrity: '', direct: true, dev: false, scope: 'app', dependants: null, tier: 'version-pinned', ...extra });
const pinning = () => [{
  ecosystem: 'gradle', lockfiles: ['app/build.gradle'], resolutionNotes: [],
  entries: [
    gradleRow('com.squareup.okhttp3:okhttp', '4.9.0'),
    gradleRow('org.jetbrains.kotlin:kotlin-stdlib', '1.9.24'),
    gradleRow('androidx.appcompat:appcompat', '1.7.0'),
    gradleRow('com.example:floating', '1.+', { tier: 'floating' }),
  ],
}];

test('buildLockRefs: the exact name with a sha256 is a lock, a near-miss name is misnamed, anything else is ignored', () => {
  const e = verification({ files: [
    ['build-lock.json', FIXTURE_SHA.toUpperCase()],
    ['build-lock (1).json', 'ab'.repeat(32)],
    ['Build-Lock.json', 'cd'.repeat(32)],
    ['build-lock.json', 'not-a-hash'],
    ['build-lock.json', `sha256:${'ef'.repeat(32)}`],
    ['app-release.apk', 'ef'.repeat(32)],
  ] });
  const { locks, misnamed } = buildLockRefs(e);
  assert.deepEqual(locks, [ref({ pubkey: 'a' }), ref({ pubkey: 'a', sha256: 'ef'.repeat(32) })], 'the hash is lowercased, a sha256: prefix dropped; the one with a broken hash is dropped');
  assert.deepEqual(misnamed.map(m => m.name), ['build-lock (1).json', 'Build-Lock.json']);
});

test('reproducibleVersions keeps every verifier\'s build-lock.json, and a revised verification\'s is gone', () => {
  const byApp = reproducibleVersions([
    verification({ pubkey: 'a', created_at: 100, files: [['build-lock.json', FIXTURE_SHA]] }),
    verification({ pubkey: 'b', created_at: 200, files: [['build-lock (1).json', 'ab'.repeat(32)]] }),
    verification({ pubkey: 'c', created_at: 50, files: [['build-lock.json', 'cd'.repeat(32)]] }),
    verification({ pubkey: 'c', created_at: 60, status: 'not_reproducible' }),
  ]);
  const [v] = byApp.get('com.example.wallet');
  assert.equal(v.verifiedAt, 200);
  assert.deepEqual(v.buildLocks.map(l => l.pubkey), ['a']);
  assert.deepEqual(v.misnamedLocks.map(m => m.pubkey), ['b']);
});

test('the cached verifications keep the build-lock references, and a version without one keeps its old shape', () => {
  const db = tmpDb();
  const byApp = reproducibleVersions([
    verification({ files: [['build-lock.json', FIXTURE_SHA]] }),
    verification({ version: '1.2.2', created_at: 50 }),
  ]);
  saveReproducibleVersions(db, byApp);
  assert.deepEqual(getReproducibleVersions(db), byApp);
  assert.deepEqual(getBuildLockRefs(db, 'com.example.wallet', '1.2.3').locks, [ref({ pubkey: 'a' })]);
  assert.deepEqual(getBuildLockRefs(db, 'com.example.wallet', '1.2.2'), { locks: [], misnamed: [] });
});

test('loadBuildLock: fetched by sha256 and kept when the hash matches, read from the kept copy next time', async () => {
  const dir = tmpDir();
  const server = blossom({ [FIXTURE_SHA]: FIXTURE });
  const first = await loadBuildLock(FIXTURE_SHA, { dir, fetchImpl: server });
  assert.equal(first.source, 'fetched');
  assert.equal(first.text, FIXTURE.toString('utf8'));
  assert.deepEqual(server.requests, [`https://files.nostr.info/${FIXTURE_SHA}`]);
  assert.ok(fs.existsSync(path.join(dir, `${FIXTURE_SHA}.json`)));
  const second = await loadBuildLock(FIXTURE_SHA, { dir, fetchImpl: server });
  assert.equal(second.source, 'kept');
  assert.equal(server.requests.length, 1, 'no second download');
});

test('loadBuildLock: other bytes under the hash are reported and never kept; a damaged kept copy is fetched again', async () => {
  const dir = tmpDir();
  const tampered = Buffer.from(FIXTURE.toString('utf8').replace('1.13.1', '1.13.2'));
  const bad = await loadBuildLock(FIXTURE_SHA, { dir, fetchImpl: blossom({ [FIXTURE_SHA]: tampered }) });
  assert.deepEqual(bad, { mismatch: sha256(tampered) });
  assert.deepEqual(fs.readdirSync(dir), []);

  fs.writeFileSync(path.join(dir, `${FIXTURE_SHA}.json`), tampered);
  const server = blossom({ [FIXTURE_SHA]: FIXTURE });
  assert.equal((await loadBuildLock(FIXTURE_SHA, { dir, fetchImpl: server })).source, 'fetched');
  assert.deepEqual(fs.readFileSync(path.join(dir, `${FIXTURE_SHA}.json`)), FIXTURE);
});

test('loadBuildLock: missing, refused or too large is reported; a server error fails the step, so the analysis runs again next pass', async () => {
  assert.deepEqual(await loadBuildLock(FIXTURE_SHA, { dir: tmpDir(), fetchImpl: blossom({}) }), { problem: 'not-found' });
  const answer = (status, extra = {}) => async () => ({ ok: status < 400, status, arrayBuffer: async () => new ArrayBuffer(0), ...extra });
  assert.deepEqual(await loadBuildLock(FIXTURE_SHA, { dir: tmpDir(), fetchImpl: answer(403) }), { problem: 'unavailable', status: 403 });
  await assert.rejects(loadBuildLock(FIXTURE_SHA, { dir: tmpDir(), fetchImpl: answer(502) }), /HTTP 502/);
  await assert.rejects(loadBuildLock(FIXTURE_SHA, { dir: tmpDir(), fetchImpl: answer(429) }), /HTTP 429/);
  const huge = answer(200, { headers: new Headers({ 'content-length': String(65 * 1024 * 1024) }), arrayBuffer: async () => { throw new Error('read past the limit'); } });
  assert.deepEqual(await loadBuildLock(FIXTURE_SHA, { dir: tmpDir(), fetchImpl: huge }), { problem: 'too-large' });
  // no length announced: the stream is cut at the limit
  const endless = answer(200, { headers: new Headers(), body: new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(8 * 1024 * 1024)); } }) });
  assert.deepEqual(await loadBuildLock(FIXTURE_SHA, { dir: tmpDir(), fetchImpl: endless }), { problem: 'too-large' });
  const result = await checkBuildLocks({ locks: [ref()], misnamed: [] }, pinning(), { dir: tmpDir(), fetchImpl: blossom({}) });
  assert.equal(result.files[0].problem, 'not-found');
  assert.deepEqual(result.platforms, {});
});

test('parseBuildLock reads the schema 2 fixture; schema 1 says nothing about its build; other JSON is not a build lock', () => {
  const file = parseBuildLock(FIXTURE.toString('utf8'));
  assert.deepEqual({ ...file, artifacts: file.artifacts.length }, {
    schema: 2, toolVersion: '0.3.0', appId: 'com.example.wallet', appVersion: '1.2.3', platform: 'android',
    commit: '0123456789abcdef0123456789abcdef01234567', generatedAt: '2026-11-10T06:00:00Z', artifacts: 8, jsLockfiles: [],
  });
  const v1 = parseBuildLock(JSON.stringify({ schema: 1, tool: 'ws-buildlock', version: '0.2.0', generatedAt: 'x', lockfiles: [], artifacts: [], appId: 'ignored' }));
  assert.equal(v1.appId, null, 'schema 1 has no such field, whatever the file carries');
  assert.deepEqual(parseBuildLock('{"tool":"other","artifacts":[]}'), { problem: 'not-a-build-lock' });
  assert.deepEqual(parseBuildLock('not json'), { problem: 'not-a-build-lock' });
});

test('matchBuild: same app, version and platform; another build names what differs; a file that does not say is not tied', () => {
  const file = parseBuildLock(FIXTURE.toString('utf8'));
  assert.deepEqual(matchBuild(file, ref()), { match: 'ok' });
  assert.deepEqual(matchBuild(file, ref({ platform: 'Android' })), { match: 'ok' }, 'case does not count');
  assert.deepEqual(matchBuild(file, ref({ version: '1.2.4', platform: 'iphone' })), { match: 'another-build', differ: [
    { field: 'appVersion', file: '1.2.3', event: '1.2.4' },
    { field: 'platform', file: 'android', event: 'iphone' },
  ] });
  assert.deepEqual(matchBuild({ ...file, platform: null }, ref()), { match: 'not-tied' });
});

test('compareWithResolution: modules only the build downloaded become rows, listed ones are not doubled, both differences', () => {
  const modules = gradleModules(parseBuildLock(FIXTURE.toString('utf8')).artifacts);
  assert.equal(modules.size, 4, 'one module per group:artifact@version, the committed jar is not one');
  const { added, builtNotResolved, resolvedNotBuilt } = compareWithResolution(modules, pinning());
  assert.deepEqual(builtNotResolved, ['androidx.core:core@1.13.1', 'com.android.tools.build:gradle@8.5.2']);
  assert.deepEqual(resolvedNotBuilt, ['androidx.appcompat:appcompat@1.7.0'], 'the floating declaration has no exact version to compare');
  const core = added.find(r => r.name === 'androidx.core:core');
  assert.equal(core.lockfile, BUILD_LOCK_LOCKFILE);
  assert.equal(core.integrity, `sha256:${modules.get('androidx.core:core@1.13.1').files.find(f => f.file.endsWith('.aar')).sha256}`, 'the aar, not the pom');
  assert.equal(core.tier, 'hash-pinned');
  assert.equal(core.scope, 'build', 'resolution found the app\'s modules, so one only the build downloaded is a build tool');
  assert.equal(core.dev, true);
  const unresolved = compareWithResolution(modules, [{ ecosystem: 'gradle', lockfiles: [], entries: [gradleRow('com.example:plugin', '1.0', { scope: 'build' })] }]);
  assert.equal(unresolved.added[0].scope, null, 'without resolved app rows nothing says what ships');
  assert.equal(unresolved.added[0].dev, null);
});

test('compareWithResolution: a module downloaded only as .pom or .module becomes no row and is named; a program the build runs counts', () => {
  const art = (name, version, ...files) => files.map(file => ({ ecosystem: 'gradle', name, version, file, sha256: createHash('sha256').update(file).digest('hex') }));
  const modules = gradleModules([
    ...art('com.google.guava:guava', '29.0-android', 'guava-29.0-android.pom'),
    ...art('androidx.compose:compose-bom', '2024.06.00', 'compose-bom-2024.06.00.pom', 'compose-bom-2024.06.00.module'),
    ...art('com.google.protobuf:protoc', '3.25.3', 'protoc-3.25.3.pom', 'protoc-3.25.3-linux-x86_64.exe'),
    ...art('org.jetbrains.kotlinx:atomicfu', '0.23.1', 'atomicfu-0.23.1.module', 'atomicfu-0.23.1.klib'),
    ...art('org.apache.httpcomponents:httpclient', '4.5.6', 'httpclient-4.5.6.pom', 'httpclient-4.5.6.jar'),
    // listed: keeps its row whatever was downloaded
    ...art('com.squareup.okhttp3:okhttp', '4.9.0', 'okhttp-4.9.0.pom'),
  ]);
  const { added, builtNotResolved, descriptionsOnly } = compareWithResolution(modules, pinning());
  assert.deepEqual(descriptionsOnly, ['androidx.compose:compose-bom@2024.06.00', 'com.google.guava:guava@29.0-android']);
  assert.deepEqual(builtNotResolved, ['com.google.protobuf:protoc@3.25.3', 'org.apache.httpcomponents:httpclient@4.5.6', 'org.jetbrains.kotlinx:atomicfu@0.23.1']);
  assert.equal(added.length, 3);
  assert.equal(added.find(r => r.name === 'com.google.protobuf:protoc').scope, 'build', 'protoc is a build tool, not dropped');
});

test('compareWithResolution: a program-only module keeps the program\'s hash, whatever order its files are listed in', () => {
  const sha = (file) => createHash('sha256').update(file).digest('hex');
  const art = (name, version, ...files) => files.map(file => ({ ecosystem: 'gradle', name, version, file, sha256: sha(file) }));
  // the order of BitBanana 1.1.1's build-lock.json: the .pom first
  const exe = 'protoc-gen-grpc-java-1.80.0-linux-x86_64.exe';
  const modules = gradleModules([
    ...art('io.grpc:protoc-gen-grpc-java', '1.80.0', 'protoc-gen-grpc-java-1.80.0.pom', exe),
    ...art('org.jetbrains.kotlinx:atomicfu', '0.23.1', 'atomicfu-0.23.1.module', 'atomicfu-0.23.1.klib'),
  ]);
  const { added } = compareWithResolution(modules, pinning());
  assert.equal(added.find(r => r.name === 'io.grpc:protoc-gen-grpc-java').integrity, `sha256:${sha(exe)}`);
  assert.equal(added.find(r => r.name === 'org.jetbrains.kotlinx:atomicfu').integrity, `sha256:${sha('atomicfu-0.23.1.klib')}`);
});

test('checkBuildLocks adds the build\'s rows to pinning, and OSV looks them up like any other row', async () => {
  const rows = pinning();
  const result = await checkBuildLocks({ locks: [ref()], misnamed: [] }, rows, { dir: tmpDir(), fetchImpl: blossom({ [FIXTURE_SHA]: FIXTURE }) });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].lockfiles, ['build-lock.json (android)']);
  assert.ok(rows[1].entries.every(e => e.lockfile === 'build-lock.json (android)'));
  const { queries } = buildQueries(rows);
  assert.ok(queries.some(q => q.name === 'androidx.core:core' && q.version === '1.13.1'));
  assert.equal(queries.filter(q => q.name === 'com.squareup.okhttp3:okhttp').length, 1);
  assert.deepEqual(result.files, [{ sha256: FIXTURE_SHA, eventId: 'ev-a', pubkey: LISTED, platform: 'android', verifier: 'listed', schema: 2, appId: 'com.example.wallet', appVersion: '1.2.3', platform: 'android',
    commit: '0123456789abcdef0123456789abcdef01234567', generatedAt: '2026-11-10T06:00:00Z', match: 'ok', modules: 4 }]);
  assert.deepEqual(result.platforms, { android: { modules: 4,
    builtNotResolved: { count: 2, names: ['androidx.core:core@1.13.1', 'com.android.tools.build:gradle@8.5.2'] },
    descriptionsOnly: { count: 0, names: [] },
    resolvedNotBuilt: { count: 1, names: ['androidx.appcompat:appcompat@1.7.0'] } } });
  assert.equal(summarizeResults({ pinning: rows, 'build-lock': result }, []).buildLock, result);
});

test('checkBuildLocks: a file of another build is reported and adds nothing; a misnamed one is reported and never downloaded', async () => {
  const rows = pinning();
  const server = blossom({ [FIXTURE_SHA]: FIXTURE });
  const result = await checkBuildLocks({ locks: [ref({ version: '1.2.4' })], misnamed: [{ name: 'build-lock (1).json', sha256: 'ab'.repeat(32), eventId: 'ev-b', pubkey: 'b' }] }, rows, { dir: tmpDir(), fetchImpl: server });
  assert.equal(rows.length, 1, 'no rows from last week\'s list');
  assert.equal(result.files[0].match, 'another-build');
  assert.deepEqual(result.files[0].differ, [{ field: 'appVersion', file: '1.2.3', event: '1.2.4' }]);
  assert.deepEqual(result.platforms, {});
  assert.deepEqual(result.misnamed, [{ name: 'build-lock (1).json', sha256: 'ab'.repeat(32), eventId: 'ev-b', platform: null }]);
  assert.deepEqual(server.requests, [`https://files.nostr.info/${FIXTURE_SHA}`], 'only the correctly named file');
});

test('checkBuildLocks: a file that does not say which build it is adds nothing', async () => {
  const rows = pinning();
  const v1 = Buffer.from(JSON.stringify({ schema: 1, tool: 'ws-buildlock', version: '0.2.0', generatedAt: 't', lockfiles: [],
    artifacts: [{ ecosystem: 'gradle', name: 'evil:mal', version: '1.0', file: 'mal-1.0.jar', sha1: 'x', sha256: 'y' }] }));
  const result = await checkBuildLocks({ locks: [ref({ sha256: sha256(v1) })], misnamed: [] }, rows, { dir: tmpDir(), fetchImpl: blossom({ [sha256(v1)]: v1 }) });
  assert.equal(result.files[0].match, 'not-tied');
  assert.deepEqual(result.platforms, {});
  assert.equal(rows.length, 1, 'no rows from it, so no advisory or alert either');
});

test('checkBuildLocks: a file from a verifier not on the list is reported, never downloaded, and adds nothing', async () => {
  const rows = pinning();
  const server = blossom({ [FIXTURE_SHA]: FIXTURE });
  const result = await checkBuildLocks({ locks: [ref({ pubkey: 'b'.repeat(64), eventId: 'ev-b' })], misnamed: [] }, rows, { dir: tmpDir(), fetchImpl: server });
  assert.deepEqual(result.files, [{ sha256: FIXTURE_SHA, eventId: 'ev-b', pubkey: 'b'.repeat(64), platform: 'android', verifier: 'unlisted' }]);
  assert.deepEqual(result.platforms, {});
  assert.equal(rows.length, 1, 'no rows from it, so no advisory or alert either');
  assert.deepEqual(server.requests, []);
  assert.equal(buildLockForReaders(result).files[0].verifier, 'unlisted');
});

test('checkBuildLocks: a hash mismatch is reported and nothing of the file is read; no build lock at all is null', async () => {
  const rows = pinning();
  const result = await checkBuildLocks({ locks: [ref()], misnamed: [] }, rows, { dir: tmpDir(), fetchImpl: blossom({ [FIXTURE_SHA]: 'something else' }) });
  assert.equal(result.files[0].problem, 'hash-mismatch');
  assert.equal(rows.length, 1);
  assert.equal(await checkBuildLocks({ locks: [], misnamed: [] }, rows), null);
});

test('checkBuildLocks: an Android and an iPhone verification of one version each get their own rows and differences', async () => {
  const fixture = JSON.parse(FIXTURE.toString('utf8'));
  const ios = Buffer.from(JSON.stringify({ ...fixture, platform: 'iphone',
    artifacts: [{ ecosystem: 'gradle', name: 'org.example:kmp-only', version: '2.0', file: 'kmp-only-2.0.jar', sha1: 'x', sha256: 'cd'.repeat(32) }] }));
  const rows = pinning();
  const result = await checkBuildLocks({ locks: [ref(), ref({ sha256: sha256(ios), eventId: 'ev-ios', platform: 'iphone' })], misnamed: [] }, rows,
    { dir: tmpDir(), fetchImpl: blossom({ [FIXTURE_SHA]: FIXTURE, [sha256(ios)]: ios }) });
  assert.deepEqual(rows.slice(1).map(a => [a.lockfiles[0], a.entries.map(e => e.name)]), [
    ['build-lock.json (android)', ['androidx.core:core', 'com.android.tools.build:gradle']],
    ['build-lock.json (iphone)', ['org.example:kmp-only']],
  ]);
  assert.deepEqual(Object.keys(result.platforms), ['android', 'iphone']);
  assert.equal(result.platforms.iphone.modules, 1);
  assert.equal(result.platforms.iphone.builtNotResolved.count, 1, 'Android\'s modules are not the iPhone build\'s');
});

test('a build-lock row counts on its own platform\'s page only, whatever the repository\'s rules say', () => {
  assert.equal(targetOfLockfile('build-lock.json (android)', 'world.bitkey.app'), 'android');
  assert.equal(targetOfLockfile('build-lock.json (iphone)'), 'iphone');
  assert.equal(targetOfLockfile('build-lock.json (hardware)'), 'firmware');
  assert.equal(targetOfLockfile('build-lock.json (bearer)'), 'shared', 'a platform no page filters counts like any shared file');
  assert.equal(targetOfLockfileInRepository('build-lock.json (desktop)', 'https://github.com/x/y'), 'desktop');
  assert.equal(targetOfLockfileInRepository('app/build.gradle', 'https://github.com/nobody/without-rules'), 'shared');
});

test('the plugin finds the build lock of a release by its verified version, and stays out of the default branch', async (t) => {
  const db = tmpDb();
  saveReproducibleVersions(db, reproducibleVersions([verification({ pubkey: LISTED, files: [['build-lock.json', FIXTURE_SHA]] })]));
  // the kept copy, so the step needs no server
  const dir = path.join(path.dirname(db.name), 'build-locks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${FIXTURE_SHA}.json`), FIXTURE);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network in tests'); });
  const plugin = buildLockPlugin;

  // the tag names the version (v1.2.3), before the pass mapped it
  const results = { pinning: pinning() };
  const found = await plugin.host({ name: 'com.example.wallet', version: 'v1.2.3', db, results });
  assert.equal(found.files[0].match, 'ok');
  assert.equal(results.pinning.length, 2);

  // a tag that does not name it, once the pass mapped it
  saveVerifiedRef(db, 'com.example.wallet', 'release-42', '1.2.3');
  assert.equal((await plugin.host({ name: 'com.example.wallet', version: 'release-42', db, results: { pinning: pinning() } })).files.length, 1);

  assert.equal(await plugin.host({ name: 'com.example.wallet', version: 'v1.2.2', db, results: { pinning: pinning() } }), undefined);
  // another product's tag of the same version is not guessed to be this verification's
  assert.equal(await plugin.host({ name: 'com.example.wallet', version: 'desktop-v1.2.3', db, results: { pinning: pinning() } }), undefined);
  assert.equal(await buildLockPlugin.host({ name: 'com.example.wallet', version: DEFAULT_BRANCH_REF, db, results: { pinning: pinning() } }), undefined);
});

test('the analyses row keeps the build-lock result', () => {
  const db = tmpDb();
  const buildLock = { files: [{ sha256: FIXTURE_SHA, platform: 'android', match: 'ok' }], misnamed: [], platforms: { android: { modules: 4, builtNotResolved: { count: 0, names: [] }, resolvedNotBuilt: { count: 0, names: [] } } } };
  recordAnalysis(db, { appId: 'com.example.wallet', kind: 'release', ref: 'v1.2.3', status: 'ok', analyser: 'test', buildLock });
  recordAnalysis(db, { appId: 'com.example.wallet', kind: 'release', ref: 'v1.2.2', status: 'ok', analyser: 'test' });
  const byRef = Object.fromEntries(getAnalyses(db, 'com.example.wallet').map(a => [a.ref, a.build_lock]));
  assert.deepEqual(byRef, { 'v1.2.3': buildLock, 'v1.2.2': null });
});

test('the export gives the wallet page each file\'s outcome, the misnamed names and at most 20 names per difference', () => {
  const db = tmpDb();
  const names = Array.from({ length: 25 }, (_, i) => `g:a${i}@1.0`);
  const buildLock = {
    files: [{ sha256: FIXTURE_SHA, eventId: 'ev-a', pubkey: 'a', schema: 2, appId: 'x', appVersion: '1', platform: 'android', commit: 'c0ffee', generatedAt: 't', match: 'ok', modules: 30 },
      { sha256: 'ab'.repeat(32), eventId: 'ev-b', pubkey: 'b', platform: 'iphone', schema: 2, match: 'another-build', differ: [{ field: 'appVersion', file: '1.2.2', event: '1.2.3' }] }],
    misnamed: [{ name: 'build-lock (1).json', sha256: null, eventId: 'ev-c', platform: 'android' }],
    platforms: { android: { modules: 30, builtNotResolved: { count: 25, names }, resolvedNotBuilt: { count: 0, names: [] } } },
  };
  recordAnalysis(db, { appId: 'com.example.wallet', kind: 'release', ref: 'v1.2.3', commit: 'c1', status: 'ok', appType: 'gradle', analyser: 't', buildLock });
  const shown = buildApp(db, 'com.example.wallet').releases[0].buildLock;
  assert.deepEqual(shown, buildLockForReaders(buildLock));
  assert.deepEqual(shown.files, [
    { platform: 'android', verifier: 'listed', match: 'ok', problem: null, differ: null, schema: 2, commit: 'c0ffee', modules: 30 },
    { platform: 'iphone', verifier: 'listed', match: 'another-build', problem: null, differ: [{ field: 'appVersion', file: '1.2.2', event: '1.2.3' }], schema: 2, commit: null, modules: null },
  ]);
  assert.deepEqual(shown.misnamed, [{ name: 'build-lock (1).json', platform: 'android' }]);
  assert.deepEqual(shown.platforms.android.builtNotResolved, { count: 25, names: names.slice(0, 20) });
  assert.equal(buildLockForReaders(null), null);
});

// Issue 1045: the build's JavaScript packages (ws-buildlock.sh 0.4.0 npm entries)
const npmRow = (name, version, extra = {}) => ({ ecosystem: 'npm', lockfile: 'yarn.lock', name, version, resolved: '', integrity: 'sha512-x', direct: true, dev: false, scope: 'app', dependants: null, tier: 'hash-pinned', ...extra });
const npmArtifact = (name, version, from, extra = {}) => ({ ecosystem: 'npm', name, version, resolved: '', integrity: `sha512-${name}`, from, ...extra });

test('npmPackages: one package per name and version, with every file it was read from', () => {
  const packages = npmPackages([
    npmArtifact('is-odd', '3.0.1', 'yarn.lock'),
    npmArtifact('is-odd', '3.0.1', 'gui/yarn.lock'),
    npmArtifact('is-number', '6.0.0', 'yarn.lock'),
    { ecosystem: 'gradle', name: 'g:a', version: '1' },
    { ecosystem: 'npm', name: 'no-version' },
  ]);
  assert.deepEqual([...packages.keys()], ['is-odd@3.0.1', 'is-number@6.0.0']);
  assert.deepEqual(packages.get('is-odd@3.0.1').from, ['yarn.lock', 'gui/yarn.lock']);
});

test('npmPackages: a fork from GitHub with the name and version of a registry package is kept beside it, and not looked up', () => {
  // Verus Mobile, pnpm 11.5.2: bitcoin-ops 1.4.1 from the registry and VerusCoin's fork, which says 1.4.1 too
  const fork = 'https://codeload.github.com/VerusCoin/bitcoin-ops/tar.gz/a5f8f56e658301bc39881d41740b3a0010530efd';
  const other = 'https://codeload.github.com/michaeltout/bitcoin-ops/tar.gz/0000000000000000000000000000000000000000';
  const from = 'node_modules/.pnpm/lock.yaml';
  for (const artifacts of [
    [npmArtifact('bitcoin-ops', '1.4.1', from), npmArtifact('bitcoin-ops', '1.4.1', from, { resolved: fork, integrity: '' }), npmArtifact('bitcoin-ops', '1.4.1', from, { resolved: other, integrity: '' })],
    // whichever comes first
    [npmArtifact('bitcoin-ops', '1.4.1', from, { resolved: other, integrity: '' }), npmArtifact('bitcoin-ops', '1.4.1', from, { resolved: fork, integrity: '' }), npmArtifact('bitcoin-ops', '1.4.1', from)],
  ]) {
    const packages = npmPackages(artifacts);
    assert.deepEqual([...packages.keys()].sort(), ['bitcoin-ops@1.4.1', `bitcoin-ops@1.4.1@${fork}`, `bitcoin-ops@1.4.1@${other}`]);
    assert.equal(packages.get('bitcoin-ops@1.4.1').resolved, '', 'the registry package is not hidden behind a fork');
    const { added } = compareNpm(packages, []);
    const { queries, skipped } = buildQueries([{ ecosystem: 'npm', entries: added }]);
    assert.deepEqual(queries.map(q => `${q.name}@${q.version}`), ['bitcoin-ops@1.4.1']);
    assert.deepEqual(skipped, { 'git-or-path': 2 });
  }
  // the same fork in two files is one package; a registry tarball URL (yarn 1) is the registry package
  const merged = npmPackages([
    npmArtifact('x', '1.0.0', 'a/pnpm-lock.yaml', { resolved: fork }), npmArtifact('x', '1.0.0', 'b/pnpm-lock.yaml', { resolved: fork }),
    npmArtifact('y', '1.0.0', 'yarn.lock', { resolved: 'https://registry.yarnpkg.com/y/-/y-1.0.0.tgz#abc' }), npmArtifact('y', '1.0.0', 'bun.lock'),
  ]);
  assert.deepEqual([...merged.keys()], [`x@1.0.0@${fork}`, 'y@1.0.0']);
  assert.deepEqual(merged.get(`x@1.0.0@${fork}`).from, ['a/pnpm-lock.yaml', 'b/pnpm-lock.yaml']);
});

test('compareNpm: packages only the build lists become rows, listed ones are not doubled, both differences, and lists read from a lockfile are named', () => {
  const rows = [{ ecosystem: 'npm', lockfiles: ['package-lock.json'], resolutionNotes: [], entries: [
    npmRow('is-odd', '3.0.1'), npmRow('ms', '2.1.3', { dev: true, scope: 'build' }), npmRow('left-pad', '^1.0.0', { tier: 'floating' }),
  ] }];
  const packages = npmPackages([
    npmArtifact('is-odd', '3.0.1', 'node_modules/.package-lock.json'),
    npmArtifact('is-number', '6.0.0', 'node_modules/.package-lock.json'),
    npmArtifact('native-base', 'github:hsjoberg/NativeBase#ad673eb', 'gui/bun.lock', { resolved: 'github:hsjoberg/NativeBase#ad673eb', integrity: '' }),
  ]);
  const diff = compareNpm(packages, rows, { lockfile: 'build-lock.json (android)' });
  assert.deepEqual(diff.builtNotResolved, ['is-number@6.0.0', 'native-base@github:hsjoberg/NativeBase#ad673eb']);
  // the floating range is no exact version to miss
  assert.deepEqual(diff.resolvedNotBuilt, ['ms@2.1.3']);
  assert.deepEqual(diff.fromLockfile, ['gui/bun.lock']);
  assert.deepEqual(diff.added[0], { ecosystem: 'npm', lockfile: 'build-lock.json (android)', name: 'is-number', version: '6.0.0', resolved: '',
    integrity: 'sha512-is-number', direct: null, dev: null, scope: null, dependants: null, tier: 'hash-pinned' });
  assert.equal(diff.added[1].tier, 'version-pinned');
});

test('compareNpm: an alias in the release\'s lockfile and the real name in the build\'s list are the same package', () => {
  // yarn berry: "react-loadable@npm:@docusaurus/react-loadable@6.0.0"; the lockfile row keeps the alias,
  // ws-buildlock.sh names the package installed. Yarn 1 keeps the alias on both sides.
  const berry = '@docusaurus/react-loadable@npm:6.0.0';
  const tarball = 'https://registry.yarnpkg.com/@bitgo-forks/io-ts/-/io-ts-2.1.4.tgz#a7431bb5473c5d5f9a94de8f8b058e189a298423';
  const rows = [{ ecosystem: 'npm', lockfiles: ['yarn.lock'], resolutionNotes: [], entries: [
    npmRow('react-loadable', '6.0.0', { resolved: berry }), npmRow('io-ts', '2.1.4', { resolved: tarball }), npmRow('ms', '2.1.3', { resolved: 'ms@npm:2.1.3' }),
  ] }];
  const packages = npmPackages([
    npmArtifact('@docusaurus/react-loadable', '6.0.0', 'node_modules/.yarn-state.yml', { resolved: berry }),
    npmArtifact('io-ts', '2.1.4', 'gui/yarn.lock', { resolved: tarball }),
    npmArtifact('is-number', '6.0.0', 'node_modules/.yarn-state.yml', { resolved: 'is-number@npm:6.0.0' }),
  ]);
  const diff = compareNpm(packages, rows);
  // each difference under the name its own side gives it
  assert.deepEqual(diff.builtNotResolved, ['is-number@6.0.0']);
  assert.deepEqual(diff.resolvedNotBuilt, ['ms@2.1.3']);
});

test('compareNpm: a fork with the name and version of a registry package the lockfile lists is a difference', () => {
  // issue 1074: the release commits the registry's dep 1.0.8, the build installs that and a fork
  const registry = 'https://registry.npmjs.org/dep/-/dep-1.0.8.tgz';
  const commit = 'a'.repeat(40);
  const fork = `git+ssh://git@github.com/x/dep.git#${commit}`;
  const names = (rows, built) => {
    const { added, resolvedNotBuilt } = compareNpm(npmPackages(built.map(resolved => npmArtifact('dep', '1.0.8', 'node_modules/.package-lock.json', { resolved }))),
      [{ ecosystem: 'npm', lockfiles: ['package-lock.json'], resolutionNotes: [], entries: rows.map(resolved => npmRow('dep', '1.0.8', { resolved })) }]);
    return { added: added.map(e => e.resolved), resolvedNotBuilt };
  };
  assert.deepEqual(names([registry], [registry, fork]), { added: [fork], resolvedNotBuilt: [] });
  // the fork in its place, and the other way round
  assert.deepEqual(names([registry], [fork]), { added: [fork], resolvedNotBuilt: ['dep@1.0.8'] });
  assert.deepEqual(names([fork], [registry]), { added: [registry], resolvedNotBuilt: [] });
  // another commit of the fork
  const other = fork.replace(commit, 'b'.repeat(40));
  assert.deepEqual(names([registry, fork], [registry, other]).added, [other]);
  const plain = `https://git.example.org/x/dep#${commit}`;
  assert.equal(names([plain], [plain.replace(commit, 'b'.repeat(40))]).added.length, 1);
  // one source however the lockfile writes it: the registry by either address or none, a fork by its commit, a tarball with Yarn 1's #<sha1>
  const archive = 'https://example.org/dep-1.0.8.tar.gz';
  assert.deepEqual(names([registry, fork, archive], [
    'https://registry.yarnpkg.com/dep/-/dep-1.0.8.tgz#' + 'c'.repeat(40), '', 'dep@npm:1.0.8',
    `https://codeload.github.com/x/dep/tar.gz/${commit}`, `https://codeload.github.com/x/dep/tar.gz/${commit}#${'c'.repeat(40)}`,
    `dep@https://github.com/x/dep.git#commit=${commit}`, `https://github.com/x/dep.git#${commit}`,
    `${archive}#${'c'.repeat(40)}`,
  ]), { added: [], resolvedNotBuilt: [] });
});

test('npmPackages: an alias and a GitLab archive are kept beside the registry package of that name and version, each looked up as what it is', () => {
  // issue 1074: Yarn 1 keeps the alias "dep@npm:@fork/dep@1.0.8" under the name dep
  const real = 'https://registry.yarnpkg.com/dep/-/dep-1.0.8.tgz#' + 'a'.repeat(40);
  const alias = 'https://registry.yarnpkg.com/@fork/dep/-/dep-1.0.8.tgz#' + 'b'.repeat(40);
  const gitlab = 'https://gitlab.com/x/dep/-/archive/v1.0.8/dep-v1.0.8.tar.gz';
  const sources = [alias, gitlab, real];
  for (const order of [sources, [...sources].reverse()]) {
    const packages = npmPackages(order.map(resolved => npmArtifact('dep', '1.0.8', 'yarn.lock', { resolved })));
    assert.deepEqual([...packages.keys()].sort(), ['dep@1.0.8', 'dep@1.0.8@@fork/dep', `dep@1.0.8@${gitlab}`]);
    const { queries, skipped } = buildQueries([{ ecosystem: 'npm', entries: compareNpm(packages, []).added }]);
    assert.deepEqual(queries.map(q => `${q.name}@${q.version}`).sort(), ['@fork/dep@1.0.8', 'dep@1.0.8']);
    assert.deepEqual(skipped, { 'git-or-path': 1 });
  }
  // a registry on GitLab is a registry
  const own = npmPackages([npmArtifact('@x/dep', '1.0.8', 'yarn.lock', { resolved: 'https://gitlab.com/api/v4/projects/1/packages/npm/@x/dep/-/@x/dep-1.0.8.tgz' })]);
  assert.deepEqual([...own.keys()], ['@x/dep@1.0.8']);
});

test('compareNpm: a yarn berry patch only the build lists is looked up as the registry package it patches', () => {
  // Yarn 4.12.0 patches resolve and typescript on every install (optional!builtin<compat/...>)
  const patched = 'resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d';
  const own = 'left-pad@patch:left-pad@npm%3A1.3.0#./.yarn/patches/left-pad.patch::version=1.3.0&hash=1a2b3c';
  const packages = npmPackages([
    npmArtifact('resolve', '1.22.8', 'node_modules/.yarn-state.yml', { resolved: patched }),
    npmArtifact('left-pad', '1.3.0', 'node_modules/.yarn-state.yml', { resolved: own }),
    // a patch of a git package stays what it is
    npmArtifact('x', '1.0.0', 'node_modules/.yarn-state.yml', { resolved: 'x@patch:x@https%3A//github.com/a/x.git%23commit=abc#./p.patch::version=1.0.0&hash=1' }),
  ]);
  const { added } = compareNpm(packages, []);
  assert.deepEqual(added.map(e => e.resolved), ['resolve@npm:1.22.8', 'left-pad@npm:1.3.0', 'x@patch:x@https%3A//github.com/a/x.git%23commit=abc#./p.patch::version=1.0.0&hash=1']);
  const { queries, skipped } = buildQueries([{ ecosystem: 'npm', entries: added }]);
  assert.deepEqual(queries.map(q => `${q.name}@${q.version}`), ['resolve@1.22.8', 'left-pad@1.3.0']);
  assert.deepEqual(skipped, { 'git-or-path': 1 });
});

test('checkBuildLocks: the build\'s JavaScript packages become rows OSV looks up, with their own counts for the page', async () => {
  const file = Buffer.from(JSON.stringify({ ...JSON.parse(FIXTURE), version: '0.4.0', lockfiles: ['yarn.lock'], jsLockfiles: [{ path: 'yarn.lock', sameAsCommitted: true }],
    artifacts: [...JSON.parse(FIXTURE).artifacts, npmArtifact('is-odd', '3.0.1', 'yarn.lock'), npmArtifact('is-number', '6.0.0', 'yarn.lock')] }));
  const sha = sha256(file);
  const rows = [...pinning(), { ecosystem: 'npm', lockfiles: ['yarn.lock'], resolutionNotes: [], entries: [npmRow('is-odd', '3.0.1'), npmRow('ms', '2.1.3')] }];
  const result = await checkBuildLocks({ locks: [ref({ sha256: sha })], misnamed: [] }, rows, { dir: tmpDir(), fetchImpl: blossom({ [sha]: file }) });
  const added = rows.find(a => a.ecosystem === 'npm' && a.lockfiles[0] === 'build-lock.json (android)');
  assert.deepEqual(added.entries.map(e => `${e.name}@${e.version}`), ['is-number@6.0.0']);
  const { queries } = buildQueries(rows);
  assert.ok(queries.some(q => q.ecosystem === 'npm' && q.name === 'is-number' && q.version === '6.0.0'));
  assert.equal(queries.filter(q => q.name === 'is-odd').length, 1);
  assert.equal(result.files[0].npmPackages, 2);
  assert.equal(result.files[0].modules, 4);
  assert.deepEqual(result.platforms.android.npm, { packages: 2,
    builtNotResolved: { count: 1, names: ['is-number@6.0.0'] },
    resolvedNotBuilt: { count: 1, names: ['ms@2.1.3'] },
    fromLockfile: ['yarn.lock'] });
  const shown = buildLockForReaders(result);
  assert.equal(shown.files[0].npmPackages, 2);
  assert.deepEqual(shown.platforms.android.npm.fromLockfile, ['yarn.lock']);
});

test('checkBuildLocks: a JavaScript lockfile the build changed is named for the page; one left as committed, or unknown, is not', async () => {
  const jsLockfiles = [{ path: 'yarn.lock', sameAsCommitted: false }, { path: 'gui/bun.lock', sameAsCommitted: true }, { path: 'web/pnpm-lock.yaml', sameAsCommitted: null }];
  const file = Buffer.from(JSON.stringify({ ...JSON.parse(FIXTURE), version: '0.4.0', jsLockfiles,
    artifacts: [...JSON.parse(FIXTURE).artifacts, npmArtifact('is-odd', '3.0.1', 'yarn.lock')] }));
  const sha = sha256(file);
  assert.deepEqual(parseBuildLock(file.toString()).jsLockfiles, jsLockfiles);
  const result = await checkBuildLocks({ locks: [ref({ sha256: sha })], misnamed: [] }, pinning(), { dir: tmpDir(), fetchImpl: blossom({ [sha]: file }) });
  assert.deepEqual(result.files[0].changedLockfiles, ['yarn.lock']);
  assert.deepEqual(buildLockForReaders(result).files[0].changedLockfiles, ['yarn.lock']);
  // a file before 0.4.0 has no jsLockfiles
  assert.deepEqual(parseBuildLock(FIXTURE.toString()).jsLockfiles, []);
});

test('checkBuildLocks: a file without JavaScript packages keeps its old shape', async () => {
  const result = await checkBuildLocks({ locks: [ref()], misnamed: [] }, pinning(), { dir: tmpDir(), fetchImpl: blossom({ [FIXTURE_SHA]: FIXTURE }) });
  assert.equal('npm' in result.platforms.android, false);
  assert.equal('npmPackages' in result.files[0], false);
  assert.equal('changedLockfiles' in buildLockForReaders(result).files[0], false);
  assert.equal('npm' in buildLockForReaders(result).platforms.android, false);
});

// Issue 992: the build's Dart and Rust packages (ws-buildlock.sh 0.5.0 pub and cargo entries)
const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index';
const BWK = 'git+https://github.com/bwk-bitcoin/bwk?rev=7e531f74f04b7f99db0099d4a1ab5dd41e1b28f1#7e531f74f04b7f99db0099d4a1ab5dd41e1b28f1';
const dart = (name, version, extra = {}) => ({ ecosystem: 'pub', name, version, source: 'hosted', resolved: 'https://pub.dev', sha256: `hash-${name}`, from: 'pubspec.lock', ...extra });
const crate = (name, version, extra = {}) => ({ ecosystem: 'cargo', name, version, resolved: CRATES_IO, sha256: `hash-${name}`, ...extra });
const lockRow = (ecosystem, name, version, extra = {}) => ({ ecosystem, lockfile: ecosystem === 'pub' ? 'pubspec.lock' : 'rust/Cargo.lock', name, version,
  resolved: ecosystem === 'pub' ? 'https://pub.dev' : CRATES_IO, integrity: 'sha256:x', direct: true, dev: false, scope: 'app', dependants: null, tier: 'hash-pinned', ...extra });

test('lockedPackages: one ecosystem at a time, without what comes with the Flutter SDK, a git fork beside the registry package', () => {
  const artifacts = [dart('http', '1.2.0'), dart('http', '1.2.0', { from: 'example/pubspec.lock' }), dart('flutter', '0.0.0', { source: 'sdk', resolved: '', sha256: '' }),
    crate('bwk', '0.1.0'), crate('bwk', '0.1.0', { resolved: BWK, sha256: '' }), { ecosystem: 'cargo', name: 'no-version' }];
  assert.deepEqual([...lockedPackages(artifacts, 'pub').keys()], ['http@1.2.0']);
  assert.deepEqual([...lockedPackages(artifacts, 'cargo').keys()], ['bwk@0.1.0', 'bwk@0.1.0#7e531f74f04b7f99db0099d4a1ab5dd41e1b28f1']);
});

test('compareLocked: only what the build lists alone is added; a git package is listed and not looked up', () => {
  const rows = [{ ecosystem: 'cargo', lockfiles: ['rust/Cargo.lock'], resolutionNotes: [], entries: [lockRow('cargo', 'libc', '0.2.1'), lockRow('cargo', 'windows-sys', '0.59.0')] }];
  const diff = compareLocked('cargo', lockedPackages([crate('libc', '0.2.1'), crate('time', '0.1.45'), crate('bwk', '0.1.0', { resolved: BWK, sha256: '' })], 'cargo'), rows, { lockfile: 'build-lock.json (android)' });
  assert.deepEqual(diff.builtNotResolved, ['bwk@0.1.0', 'time@0.1.45']);
  assert.deepEqual(diff.resolvedNotBuilt, ['windows-sys@0.59.0']);
  assert.equal(diff.fromGit, 1);
  assert.deepEqual(diff.added[0], { ecosystem: 'cargo', lockfile: 'build-lock.json (android)', name: 'time', version: '0.1.45', resolved: CRATES_IO,
    integrity: 'sha256:hash-time', direct: null, dev: null, scope: null, dependants: null, tier: 'hash-pinned' });
  const { queries, skipped } = buildQueries([{ ecosystem: 'cargo', entries: diff.added }]);
  assert.deepEqual(queries.map(q => `${q.name}@${q.version}`), ['time@0.1.45']);
  assert.deepEqual(skipped, { 'source-ref-pinned': 1 });
});

test('compareLocked: the same Dart packages on both sides, git ones too, add nothing', () => {
  const git = 'git+https://github.com/ethicnology/bdk-dart#757d4e81a55d920fdf5c9d48d65723aa8790e6bd';
  const rows = [{ ecosystem: 'pub', lockfiles: ['pubspec.lock'], resolutionNotes: [], entries: [lockRow('pub', 'http', '1.2.0'), lockRow('pub', 'bdk_dart', '1.0.1', { resolved: git, integrity: '', tier: 'source-ref-pinned' })] }];
  const diff = compareLocked('pub', lockedPackages([dart('http', '1.2.0'), dart('bdk_dart', '1.0.1', { source: 'git', resolved: git, sha256: '' })], 'pub'), rows);
  assert.deepEqual(diff, { added: [], builtNotResolved: [], resolvedNotBuilt: [], fromGit: 1 });
});

test('checkBuildLocks: the build\'s Dart and Rust packages become rows OSV looks up, with their own counts for the page', async () => {
  const file = Buffer.from(JSON.stringify({ ...JSON.parse(FIXTURE), version: '0.5.0', artifacts: [...JSON.parse(FIXTURE).artifacts,
    dart('http', '1.2.0'), dart('flutter', '0.0.0', { source: 'sdk', resolved: '', sha256: '' }), crate('time', '0.1.45'), crate('bwk', '0.1.0', { resolved: BWK, sha256: '' })] }));
  const sha = sha256(file);
  const rows = [...pinning(), { ecosystem: 'pub', lockfiles: ['pubspec.lock'], resolutionNotes: [], entries: [lockRow('pub', 'http', '1.2.0')] }];
  const result = await checkBuildLocks({ locks: [ref({ sha256: sha })], misnamed: [] }, rows, { dir: tmpDir(), fetchImpl: blossom({ [sha]: file }) });
  // the repository has no Cargo.lock: every Rust package is new
  assert.deepEqual(rows.filter(a => a.lockfiles[0] === 'build-lock.json (android)').map(a => [a.ecosystem, a.entries.length]).filter(([e]) => e !== 'gradle'), [['cargo', 2]]);
  const looked = buildQueries(rows).queries.map(q => `${q.ecosystem} ${q.name}@${q.version}`);
  assert.ok(looked.includes('pub http@1.2.0') && looked.includes('cargo time@0.1.45'));
  assert.deepEqual([result.files[0].pubPackages, result.files[0].cargoPackages], [1, 2]);
  const none = { count: 0, names: [] };
  assert.deepEqual(result.platforms.android.pub, { packages: 1, fromGit: 0, builtNotResolved: none, resolvedNotBuilt: none });
  assert.deepEqual(result.platforms.android.cargo, { packages: 2, fromGit: 1, builtNotResolved: { count: 2, names: ['bwk@0.1.0', 'time@0.1.45'] }, resolvedNotBuilt: none });
  const shown = buildLockForReaders(result);
  assert.deepEqual([shown.files[0].pubPackages, shown.files[0].cargoPackages], [1, 2]);
  assert.deepEqual(shown.platforms.android.cargo, result.platforms.android.cargo);
});

test('checkBuildLocks: a file without Dart or Rust packages keeps its old shape', async () => {
  const result = await checkBuildLocks({ locks: [ref()], misnamed: [] }, pinning(), { dir: tmpDir(), fetchImpl: blossom({ [FIXTURE_SHA]: FIXTURE }) });
  for (const o of [result, buildLockForReaders(result)]) {
    assert.equal('pub' in o.platforms.android || 'cargo' in o.platforms.android, false);
    assert.equal('pubPackages' in o.files[0] || 'cargoPackages' in o.files[0], false);
  }
});
