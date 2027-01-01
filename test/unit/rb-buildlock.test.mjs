import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/rb/ws-buildlock.sh against a fake Gradle home and a fake post-build checkout.

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '../../scripts/rb/ws-buildlock.sh');

function write(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

const run = (args) => spawnSync('bash', [script, ...args], { encoding: 'utf8' });

test('records every cached Gradle artifact with its hash, and the lockfiles the build left', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const cache = 'gh/caches/modules-2/files-2.1';
  write(root, {
    [`${cache}/com.squareup.okio/okio/3.6.0/${'a'.repeat(40)}/okio-3.6.0.jar`]: 'jar bytes',
    [`${cache}/com.squareup.okio/okio/3.6.0/${'b'.repeat(40)}/okio-3.6.0.pom`]: 'pom bytes',
    'gh/caches/modules-2/metadata-2.106/descriptors/x': 'not an artifact',
    'src/node_modules/.package-lock.json': '{}',
    'src/node_modules/a/node_modules/.package-lock.json': '{}', // nested, not the tree's
    'src/app/pubspec.lock': '',
    'src/rust/Cargo.lock': '',
    'src/build/Cargo.lock': '', // build output
  });
  const out = path.join(root, 'out');
  const yamlFile = path.join(root, 'COMPARISON_RESULTS.yaml');
  const r = run(['--out', out, '--gradle-home', path.join(root, 'gh'), '--src', path.join(root, 'src'), '--yaml', yamlFile]);
  assert.equal(r.status, 0, r.stderr);
  const lock = JSON.parse(fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8'));
  assert.deepEqual(lock.artifacts, [
    { ecosystem: 'gradle', name: 'com.squareup.okio:okio', version: '3.6.0', file: 'okio-3.6.0.jar', sha1: 'a'.repeat(40),
      sha256: crypto.createHash('sha256').update('jar bytes').digest('hex') },
    { ecosystem: 'gradle', name: 'com.squareup.okio:okio', version: '3.6.0', file: 'okio-3.6.0.pom', sha1: 'b'.repeat(40),
      sha256: crypto.createHash('sha256').update('pom bytes').digest('hex') },
  ]);
  assert.deepEqual(lock.lockfiles, ['app/pubspec.lock', 'node_modules/.package-lock.json', 'rust/Cargo.lock']);
  assert.ok(fs.existsSync(path.join(out, 'lockfiles/rust/Cargo.lock')));
  const yamlText = fs.readFileSync(yamlFile, 'utf8');
  assert.match(yamlText, /^build_lock:\n  tool_version: .*\n  status: ok\n  gradle_artifacts: 2\n/);
});

test('a Gradle folder name without its leading zeros becomes the full sha1', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
  const files = { 'one.module': 'module 18', 'two.module': 'module 969' }; // one and two leading zeros
  for (const [file, content] of Object.entries(files)) {
    write(root, { [`gh/caches/modules-2/files-2.1/g/a/1/${sha1(content).replace(/^0+/, '')}/${file}`]: content });
  }
  const out = path.join(root, 'out');
  const r = run(['--out', out, '--gradle-home', path.join(root, 'gh')]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8')).artifacts;
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(row.sha1, sha1(files[row.file]), row.file);
});

test('nothing to record is said out loud, and is still not a failure', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  fs.mkdirSync(path.join(root, 'src'));
  const yamlFile = path.join(root, 'y.yaml');
  const r = run(['--out', path.join(root, 'out'), '--src', path.join(root, 'src'), '--yaml', yamlFile]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /exact dependency versions are unknown/);
  assert.match(fs.readFileSync(yamlFile, 'utf8'), /status: empty/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'out/build-lock.json'), 'utf8')).artifacts, []);
});

test('a wrong invocation exits 2', () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(['--out', '/tmp/x']).status, 2);
  assert.equal(run(['--out', '/tmp/x', '--app-id', 'a']).status, 2);
});

test('lists the binaries the checkout commits, with their hash, and not build output', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const src = path.join(root, 'src');
  write(src, {
    'app/libs/vendor.aar': 'aar bytes',
    'app/src/main/jniLibs/arm64-v8a/libsecp.so': 'so bytes',
    'app/src/Main.kt': 'class Main',
    'app/build/out.jar': 'built, not committed',
  });
  const git = (...a) => spawnSync('git', ['-C', src, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', 'app/libs', 'app/src');
  const out = path.join(root, 'out');
  const r = run(['--out', out, '--src', src]);
  assert.equal(r.status, 0, r.stderr);
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8')).artifacts, [
    { ecosystem: 'committed', name: 'app/libs/vendor.aar', sha256: sha('aar bytes') },
    { ecosystem: 'committed', name: 'app/src/main/jniLibs/arm64-v8a/libsecp.so', sha256: sha('so bytes') },
  ]);
  assert.match(r.stdout, /Binaries committed in the checkout: 2/);
});

test('schema 2: the flags and the checkout commit go into the file, and the upload block names it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const src = path.join(root, 'src');
  write(src, { 'README': 'x' });
  const git = (...a) => spawnSync('git', ['-C', src, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', 'README');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const out = path.join(root, 'out');
  // a relative --out is printed in full
  const r = spawnSync('bash', [script, '--out', 'out', '--src', src, '--app-id', 'com.example.wallet', '--version', '1.2.3', '--platform', 'android'],
    { encoding: 'utf8', cwd: root });
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8');
  const lock = JSON.parse(text);
  assert.deepEqual(Object.keys(lock), ['schema', 'tool', 'version', 'appId', 'appVersion', 'platform', 'commit', 'generatedAt', 'lockfiles', 'jsLockfiles', 'artifacts']);
  assert.equal(lock.schema, 2);
  assert.equal(lock.version, '0.5.3');
  assert.deepEqual([lock.appId, lock.appVersion, lock.platform, lock.commit], ['com.example.wallet', '1.2.3', 'android', head]);
  const sha = crypto.createHash('sha256').update(text).digest('hex');
  assert.ok(r.stdout.includes(`=== Upload this file with the verification ===
  file:     ${fs.realpathSync(out)}/build-lock.json
  sha256:   ${sha}
  app:      com.example.wallet
  version:  1.2.3
  platform: android
  commit:   ${head}
`), r.stdout);
  assert.doesNotMatch(r.stdout, /will not use/);
});

test('a missing flag leaves its field null and warns, and the run still succeeds', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  fs.mkdirSync(path.join(root, 'src'));
  const out = path.join(root, 'out');
  const r = run(['--out', out, '--src', path.join(root, 'src'), '--app-id', 'com.example.wallet']);
  assert.equal(r.status, 0);
  const lock = JSON.parse(fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8'));
  assert.deepEqual([lock.appId, lock.appVersion, lock.platform, lock.commit], ['com.example.wallet', null, null, null]);
  assert.match(r.stdout, /\[WARN\] ws-buildlock: no --version --platform given; the dependency checker will not use this build-lock.json/);
  assert.match(r.stdout, /  version:  \(none\)\n/);
});

test('an old build-lock.json in --out is removed first, even when the run then fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const out = path.join(root, 'out');
  // a file where the lockfiles directory goes: the run stops before writing
  write(out, { 'build-lock.json': 'last week', 'lockfiles': 'in the way' });
  fs.mkdirSync(path.join(root, 'src'));
  const r = run(['--out', out, '--src', path.join(root, 'src')]);
  assert.equal(r.status, 2);
  assert.ok(!fs.existsSync(path.join(out, 'build-lock.json')));
});

// a checkout at a known HEAD, for the --commit cases
function checkout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const src = path.join(root, 'src');
  write(src, { 'README': 'x' });
  const git = (...a) => spawnSync('git', ['-C', src, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', 'README');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  return { root, src, head: git('rev-parse', 'HEAD').stdout.trim() };
}
const flags = ['--app-id', 'com.example.wallet', '--version', '1.2.3', '--platform', 'android'];
const readLock = (out) => JSON.parse(fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8'));

test('--commit names the build when there is no checkout on the host', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  write(root, { 'gh/caches/modules-2/files-2.1/g/a/1.0/aaaa/a-1.0.jar': 'jar' });
  const sha = '774b1b2bb492958091e835aafe20cef71cb6c44a';
  const out = path.join(root, 'out');
  const r = run(['--out', out, '--gradle-home', path.join(root, 'gh'), ...flags, '--commit', sha.toUpperCase()]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readLock(out).commit, sha);
  assert.match(r.stdout, new RegExp(`  commit:   ${sha}\n`));
  assert.doesNotMatch(r.stdout, /WARN/);
});

test('a --commit that is not a full sha warns, leaves commit null, and does not fall back to --src', () => {
  for (const bad of ['v1.1.1', '774b1b2']) {
    const { root, src } = checkout();
    const out = path.join(root, 'out');
    const r = run(['--out', out, '--src', src, ...flags, '--commit', bad]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readLock(out).commit, null);
    assert.ok(r.stdout.includes(`[WARN] ws-buildlock: --commit ${bad} is not a full 40-hex commit`), r.stdout);
    assert.match(r.stdout, /  commit:   \(none\)\n/);
  }
});

test('a --commit that differs from the HEAD of --src warns and is the one kept', () => {
  const { root, src, head } = checkout();
  const sha = 'a'.repeat(40);
  const out = path.join(root, 'out');
  const r = run(['--out', out, '--src', src, ...flags, '--commit', sha]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readLock(out).commit, sha);
  assert.ok(r.stdout.includes(`[WARN] ws-buildlock: --commit ${sha} differs from the HEAD of --src (${head})`), r.stdout);
  // the same commit as --src is no warning
  const r2 = run(['--out', out, '--src', src, ...flags, '--commit', head]);
  assert.equal(readLock(out).commit, head);
  assert.doesNotMatch(r2.stdout, /differs from the HEAD/);
});

// Issue 1045: one npm row per JavaScript package, from the real output of each
// package manager (test/unit/fixtures/rb-buildlock/README.md).
const fixtures = path.join(here, 'fixtures/rb-buildlock');
const fixture = (rel) => fs.readFileSync(path.join(fixtures, rel), 'utf8');

// a committed checkout with these files, then `after` written over it as the build left it
function jsCheckout(committed, after = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  const src = path.join(root, 'src');
  write(src, { 'package.json': fixture('package.json'), ...committed });
  const git = (...a) => spawnSync('git', ['-C', src, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  write(src, after);
  const out = path.join(root, 'out');
  const yamlFile = path.join(root, 'y.yaml');
  const r = run(['--out', out, '--src', src, '--app-id', 'a', '--version', '1', '--platform', 'android', '--yaml', yamlFile]);
  assert.equal(r.status, 0, r.stderr);
  const lock = JSON.parse(fs.readFileSync(path.join(out, 'build-lock.json'), 'utf8'));
  return { lock, out, stdout: r.stdout, yaml: fs.readFileSync(yamlFile, 'utf8'), npm: lock.artifacts.filter(a => a.ecosystem === 'npm') };
}
const ids = (rows) => rows.map(a => `${a.name}@${a.version}`).sort();

test('npm: one row per installed package from node_modules/.package-lock.json, nested versions too', () => {
  const { lock, npm, stdout, yaml } = jsCheckout({}, { 'node_modules/.package-lock.json': fixture('npm/installed.package-lock.json') });
  // --omit=dev left ms out, and fsevents is macOS only: neither was installed
  assert.deepEqual(ids(npm), ['@isaacs/string-locale-compare@1.1.0', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1']);
  assert.deepEqual(npm.find(a => a.version === '6.0.0'), {
    ecosystem: 'npm', name: 'is-number', version: '6.0.0',
    resolved: 'https://registry.npmjs.org/is-number/-/is-number-6.0.0.tgz',
    integrity: 'sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==',
    from: 'node_modules/.package-lock.json',
  });
  assert.deepEqual(lock.lockfiles, ['node_modules/.package-lock.json']);
  assert.deepEqual(lock.jsLockfiles, []);
  assert.match(stdout, /JavaScript packages: 4/);
  assert.match(yaml, /\n  npm_packages: 4\n/);
});

test('npm: an alias is recorded under the package it installs, a workspace link not at all', () => {
  const tree = JSON.stringify({ name: 'w', lockfileVersion: 3, packages: {
    'node_modules/fs': { name: '@favware/skip-dependency', version: '1.2.1', resolved: 'https://registry.npmjs.org/@favware/skip-dependency/-/skip-dependency-1.2.1.tgz', integrity: 'sha512-x' },
    'node_modules/own': { resolved: 'packages/own', link: true },
    'packages/own': { version: '0.0.1' },
  } }, null, 2);
  const { npm } = jsCheckout({}, { 'node_modules/.package-lock.json': tree });
  assert.deepEqual(ids(npm), ['@favware/skip-dependency@1.2.1']);
});

test('Yarn 1: rows from yarn.lock, which lists more than was installed', () => {
  const { lock, npm } = jsCheckout({ 'yarn.lock': fixture('yarn1/yarn.lock') });
  // ms (dev) and fsevents (macOS) were not installed, but yarn.lock names them
  assert.deepEqual(ids(npm), ['@isaacs/string-locale-compare@1.1.0', 'fsevents@2.3.3', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1', 'ms@2.1.3']);
  assert.deepEqual(npm.find(a => a.name === 'is-odd'), {
    ecosystem: 'npm', name: 'is-odd', version: '3.0.1',
    resolved: 'https://registry.yarnpkg.com/is-odd/-/is-odd-3.0.1.tgz#65101baf3727d728b66fa62f50cda7f2d3989601',
    integrity: 'sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==',
    from: 'yarn.lock',
  });
  assert.deepEqual(lock.jsLockfiles, [{ path: 'yarn.lock', sameAsCommitted: true }]);
});

test('Yarn 2+: rows from node_modules/.yarn-state.yml, checksums from yarn.lock', () => {
  const { lock, npm } = jsCheckout({ 'yarn.lock': fixture('yarn4/yarn.lock') },
    { 'node_modules/.yarn-state.yml': fixture('yarn4/installed.yarn-state.yml') });
  // not fsevents and its node-gyp tree, which yarn.lock lists; not the workspace itself
  assert.deepEqual(ids(npm), ['@isaacs/string-locale-compare@1.1.0', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1', 'ms@2.1.3']);
  assert.deepEqual(npm.find(a => a.version === '6.0.0'), {
    ecosystem: 'npm', name: 'is-number', version: '6.0.0', resolved: 'is-number@npm:6.0.0',
    integrity: '10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008',
    from: 'node_modules/.yarn-state.yml',
  });
  assert.deepEqual(lock.lockfiles, ['node_modules/.yarn-state.yml', 'yarn.lock']);
});

test('Yarn 2+: a package with peer dependencies is installed as a virtual copy, and listed under its real version', () => {
  // react-dom has a peer dependency on react: .yarn-state.yml names it
  // react-dom@virtual:<hash>#npm:18.2.0, yarn.lock react-dom@npm:18.2.0
  const state = fixture('yarn4-peer/installed.yarn-state.yml');
  assert.match(state, /^"react-dom@virtual:[0-9a-f]+#npm:18\.2\.0":$/m);
  const { npm } = jsCheckout({ 'yarn.lock': fixture('yarn4-peer/yarn.lock') }, { 'node_modules/.yarn-state.yml': state });
  assert.deepEqual(ids(npm), ['function-bind@1.1.2', 'hasown@2.0.4', 'is-core-module@2.18.0', 'js-tokens@4.0.0', 'loose-envify@1.4.0', 'path-parse@1.0.7',
    'react-dom@18.2.0', 'react@18.2.0', 'resolve@1.22.8', 'scheduler@0.23.2', 'supports-preserve-symlinks-flag@1.0.0']);
  assert.deepEqual(npm.find(a => a.name === 'react-dom'), {
    ecosystem: 'npm', name: 'react-dom', version: '18.2.0', resolved: 'react-dom@npm:18.2.0',
    integrity: '10c0/66dfc5f93e13d0674e78ef41f92ed21dfb80f9c4ac4ac25a4b51046d41d4d2186abc915b897f69d3d0ebbffe6184e7c5876f2af26bfa956f179225d921be713a',
    from: 'node_modules/.yarn-state.yml',
  });
  // a patched package (yarn's own patch of resolve) keeps its patch locator and gets its version from yarn.lock
  assert.match(npm.find(a => a.name === 'resolve').resolved, /^resolve@patch:resolve@npm%3A1\.22\.8#/);
});

test('Yarn 2+ without node_modules (Plug\'n\'Play): rows from yarn.lock, without workspaces', () => {
  const { npm } = jsCheckout({ 'yarn.lock': fixture('yarn4/yarn.lock') });
  assert.ok(npm.length > 20);
  assert.ok(npm.every(a => a.from === 'yarn.lock'));
  assert.ok(ids(npm).includes('node-gyp@13.1.0'));
  assert.ok(!npm.some(a => a.name === 'fixture'));
});

test('pnpm: rows from node_modules/.pnpm/lock.yaml, less what .modules.yaml skipped', () => {
  const { lock, npm } = jsCheckout({ 'pnpm-lock.yaml': fixture('pnpm/pnpm-lock.yaml') }, {
    'node_modules/.pnpm/lock.yaml': fixture('pnpm/installed.lock.yaml'),
    'node_modules/.modules.yaml': fixture('pnpm/installed.modules.yaml'),
  });
  // --prod dropped ms from the list; fsevents is in it but skipped on Linux
  assert.deepEqual(ids(npm), ['@isaacs/string-locale-compare@1.1.0', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1']);
  assert.deepEqual(npm.find(a => a.name === '@isaacs/string-locale-compare'), {
    ecosystem: 'npm', name: '@isaacs/string-locale-compare', version: '1.1.0', resolved: '',
    integrity: 'sha512-SQ7Kzhh9+D+ZW9MA0zkYv3VXhIDNx+LzM6EJ+/65I3QY+enU6Itte7E5XX7EWrqLW2FN4n06GWzBnPoC3th2aQ==',
    from: 'node_modules/.pnpm/lock.yaml',
  });
  assert.deepEqual(lock.lockfiles, ['node_modules/.pnpm/lock.yaml', 'pnpm-lock.yaml']);
  assert.deepEqual(lock.jsLockfiles, [{ path: 'pnpm-lock.yaml', sameAsCommitted: true }]);
});

test('pnpm: a YAML skipped list, and pnpm-lock.yaml when node_modules is gone', () => {
  const yamlSkipped = 'layoutVersion: 5\nskipped:\n  - fsevents@2.3.3\nstoreDir: /tmp/s\n';
  const { npm } = jsCheckout({ 'pnpm-lock.yaml': fixture('pnpm/pnpm-lock.yaml') }, {
    'node_modules/.pnpm/lock.yaml': fixture('pnpm/pnpm-lock.yaml'),
    'node_modules/.modules.yaml': yamlSkipped,
  });
  assert.ok(!ids(npm).includes('fsevents@2.3.3'));
  assert.ok(ids(npm).includes('ms@2.1.3'));
  const gone = jsCheckout({ 'pnpm-lock.yaml': fixture('pnpm/pnpm-lock.yaml') }).npm;
  assert.deepEqual(ids(gone), ['@isaacs/string-locale-compare@1.1.0', 'fsevents@2.3.3', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1', 'ms@2.1.3']);
  assert.ok(gone.every(a => a.from === 'pnpm-lock.yaml'));
});

test('pnpm 7 and older: /name/version keys, peers after an underscore', () => {
  const v5 = 'lockfileVersion: 5.4\n\nspecifiers:\n  is-odd: 3.0.1\n\ndependencies:\n  is-odd: 3.0.1\n\npackages:\n\n' +
    '  /is-number/6.0.0:\n    resolution: {integrity: sha512-a}\n    dev: false\n\n' +
    '  /@babel/core/7.20.0_react@18.2.0:\n    resolution: {integrity: sha512-b}\n    dev: false\n\n' +
    '  github.com/juliangruber/isarray/63ea4ca0a0d6b0574d6a470ebd26880c3026db4a:\n' +
    '    resolution: {tarball: https://codeload.github.com/juliangruber/isarray/tar.gz/63ea4ca0a0d6b0574d6a470ebd26880c3026db4a}\n' +
    '    name: isarray\n    version: 2.0.5\n    dev: false\n';
  const { npm } = jsCheckout({ 'pnpm-lock.yaml': v5 });
  assert.deepEqual(ids(npm), ['@babel/core@7.20.0', 'is-number@6.0.0', 'isarray@2.0.5']);
  assert.equal(npm.find(a => a.name === '@babel/core').integrity, 'sha512-b');
});

test('pnpm: a package from GitHub has its real version, not the URL of its key', () => {
  // pnpm 10.33.0, `pnpm add github:juliangruber/isarray#v2.0.5`
  const url = 'https://codeload.github.com/juliangruber/isarray/tar.gz/63ea4ca0a0d6b0574d6a470ebd26880c3026db4a';
  const text = fixture('pnpm/pnpm-lock.yaml').replace('\npackages:\n\n', `\npackages:\n\n  isarray@${url}:\n    resolution: {tarball: ${url}}\n    version: 2.0.5\n\n`);
  const { npm } = jsCheckout({ 'pnpm-lock.yaml': text });
  assert.deepEqual(npm.find(a => a.name === 'isarray'), {
    ecosystem: 'npm', name: 'isarray', version: '2.0.5', resolved: url, integrity: '', from: 'pnpm-lock.yaml',
  });
});

test('bun: rows from bun.lock, trailing commas and GitHub packages too', () => {
  const github = '    "native-base": ["native-base@github:hsjoberg/NativeBase#ad673eb", { "dependencies": { "x": "github:a/b#c" } }, "hsjoberg-NativeBase-ad673eb", "sha512-vN2c"],\n';
  const text = fixture('bun/bun.lock').replace('  "packages": {\n', `  "packages": {\n${github}\n`);
  const { lock, npm } = jsCheckout({ 'app/bun.lock': text });
  assert.deepEqual(ids(npm), ['@isaacs/string-locale-compare@1.1.0', 'fsevents@2.3.3', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1', 'ms@2.1.3',
    'native-base@github:hsjoberg/NativeBase#ad673eb']);
  assert.deepEqual(npm.find(a => a.name === 'native-base'), {
    ecosystem: 'npm', name: 'native-base', version: 'github:hsjoberg/NativeBase#ad673eb', resolved: 'github:hsjoberg/NativeBase#ad673eb',
    integrity: 'sha512-vN2c', from: 'app/bun.lock',
  });
  assert.equal(npm.find(a => a.name === 'ms').resolved, '');
  assert.deepEqual(lock.jsLockfiles, [{ path: 'app/bun.lock', sameAsCommitted: true }]);
});

test('same as committed: false when the build changed the lockfile, null when the checkout does not commit it', () => {
  const lock = fixture('yarn1/yarn.lock');
  const changed = jsCheckout({ 'yarn.lock': lock }, { 'yarn.lock': lock.replace(/\nms@2\.1\.3:[\s\S]*$/, '\n') }).lock;
  assert.deepEqual(changed.jsLockfiles, [{ path: 'yarn.lock', sameAsCommitted: false }]);
  const untracked = jsCheckout({}, { 'gui/yarn.lock': lock });
  assert.deepEqual(untracked.lock.jsLockfiles, [{ path: 'gui/yarn.lock', sameAsCommitted: null }]);
  assert.ok(untracked.npm.every(a => a.from === 'gui/yarn.lock'));
});

test('pnpm: a fork from GitHub with the name and version of a registry package keeps its own row', () => {
  // Verus Mobile, pnpm 11.5.2: bitcoin-ops 1.4.1 from the registry and from VerusCoin's fork; verus-zkedid-utils 1.0.0 from two forks
  const gh = (repo, commit) => `https://codeload.github.com/${repo}/tar.gz/${commit}`;
  const forks = [['bitcoin-ops', gh('VerusCoin/bitcoin-ops', 'a5f8f56e658301bc39881d41740b3a0010530efd'), '1.4.1'],
    ['verus-zkedid-utils', gh('VerusCoin/verus-zkedid-utils', '70d7f5ed6b4787da14b06de5d2d669d714d1860b'), '1.0.0'],
    ['verus-zkedid-utils', gh('michaeltout/verus-zkedid-utils', 'f9a97d448a0b460794132bea9789e278a0084a62'), '1.0.0']];
  const entries = '  bitcoin-ops@1.4.1:\n    resolution: {integrity: sha512-registry}\n\n' +
    forks.map(([name, url, version]) => `  ${name}@${url}:\n    resolution: {gitHosted: true, tarball: ${url}}\n    version: ${version}\n\n`).join('');
  const text = fixture('pnpm/pnpm-lock.yaml').replace('\npackages:\n\n', `\npackages:\n\n${entries}`);
  // the same entry twice in one file is still one row
  const { npm } = jsCheckout({ 'pnpm-lock.yaml': text.replace('\nsnapshots:', `\n${entries.split('\n\n')[1]}\n\nsnapshots:`) });
  const rows = npm.filter(a => /^(bitcoin-ops|verus-zkedid-utils)$/.test(a.name)).map(a => `${a.name}@${a.version} ${a.resolved}`).sort();
  assert.deepEqual(rows, ['bitcoin-ops@1.4.1 ', ...forks.map(([name, url, version]) => `${name}@${version} ${url}`)].sort());
});

// Issue 1073: one row per source of a name and version.
const sources = (rows, name = 'dep') => rows.filter(a => a.name === name).map(a => `${a.version} ${a.resolved}`);
const [commitA, commitB] = ['1'.repeat(40), '2'.repeat(40)];

test('Yarn 1: two commits with the same package name and version are two rows', () => {
  const git = (commit) => `git+https://example.org/x/dep.git#${commit}`;
  const { npm } = jsCheckout({ 'yarn.lock': [commitA, commitB].map(c => `"dep@${git(c)}":\n  version "1.0.8"\n  resolved "${git(c)}"\n`).join('\n') });
  assert.deepEqual(sources(npm), [`1.0.8 ${git(commitA)}`, `1.0.8 ${git(commitB)}`]);
});

test('Yarn 1: a .tgz from elsewhere has its own row, the two addresses of the npm registry share one', () => {
  const entry = (spec, resolved) => `"${spec}":\n  version "1.0.8"\n  resolved "${resolved}"\n`;
  const registry = `https://registry.yarnpkg.com/@s/dep/-/dep-1.0.8.tgz#${commitA}`;
  const { npm } = jsCheckout({ 'yarn.lock': [
    entry('@s/dep@^1.0.0', registry),
    entry('@s/dep@1.0.8', 'https://registry.npmjs.org/@s%2fdep/-/dep-1.0.8.tgz'),
    entry('@s/dep@https://example.org/dep-1.0.8.tgz', `https://example.org/dep-1.0.8.tgz#${commitB}`),
  ].join('\n') });
  assert.deepEqual(sources(npm, '@s/dep'), [`1.0.8 ${registry}`, `1.0.8 https://example.org/dep-1.0.8.tgz#${commitB}`]);
});

test('Yarn 2+: a fork beside the registry package has its own row, from .yarn-state.yml and from yarn.lock', () => {
  const locators = ['dep@npm:1.0.8', `dep@https://example.org/x/dep.git#commit=${commitA}`];
  const yarnLock = '__metadata:\n  version: 8\n\n' + locators.map((l, i) => `"${l}":\n  version: 1.0.8\n  resolution: "${l}"\n  checksum: 10c0/${i}\n`).join('\n');
  // a virtual copy of the registry package is the same source
  const state = '__metadata:\n  version: 1\n\n' + [...locators, `dep@virtual:${'a'.repeat(128)}#npm:1.0.8`].map(l => `"${l}":\n  locations:\n    - "x"\n`).join('\n');
  const installed = jsCheckout({ 'yarn.lock': yarnLock }, { 'node_modules/.yarn-state.yml': state }).npm;
  for (const npm of [installed, jsCheckout({ 'yarn.lock': yarnLock }).npm]) {
    assert.deepEqual(sources(npm), locators.map(l => `1.0.8 ${l}`));
    assert.deepEqual(npm.map(a => a.integrity), ['10c0/0', '10c0/1']);
  }
});

test('npm: a fork has its own row beside the registry package, an entry without a source has none', () => {
  const registry = { version: '1.0.8', resolved: 'https://registry.npmjs.org/dep/-/dep-1.0.8.tgz', integrity: 'sha512-x' };
  const fork = `git+ssh://git@example.org/x/dep.git#${commitA}`;
  const tree = JSON.stringify({ name: 'w', lockfileVersion: 3, packages: {
    'node_modules/a/node_modules/dep': { version: '1.0.8', resolved: fork },
    'node_modules/b/node_modules/dep': { version: '1.0.8', inBundle: true },
    'node_modules/c/node_modules/dep': registry,
    'node_modules/dep': registry,
    'node_modules/d/node_modules/other': { version: '2.0.0', inBundle: true },
    'node_modules/other': { version: '2.0.0', resolved: fork },
  } }, null, 2);
  const { npm } = jsCheckout({}, { 'node_modules/.package-lock.json': tree });
  assert.deepEqual(sources(npm), [`1.0.8 ${fork}`, `1.0.8 ${registry.resolved}`]);
  // no registry package of this name and version is listed: the entry without a source stays
  assert.deepEqual(sources(npm, 'other'), [`2.0.0 ${fork}`, '2.0.0 ']);
});

test('npm: the same rows whatever the indentation and line ends of .package-lock.json, and a warning when none can be read', () => {
  // npm writes the file the way package.json is written: tabs in our nostr-opinion plugin
  const committed = JSON.parse(fixture('npm/installed.package-lock.json'));
  const installed = (text) => jsCheckout({}, { 'node_modules/.package-lock.json': text });
  const expected = installed(JSON.stringify(committed, null, 2)).npm;
  assert.ok(expected.length > 0);
  for (const indent of ['\t', 1, 3, 4, 8]) assert.deepEqual(installed(JSON.stringify(committed, null, indent)).npm, expected, `indentation ${JSON.stringify(indent)}`);
  assert.deepEqual(installed(JSON.stringify(committed, null, 4).replace(/\n/g, '\r\n')).npm, expected);
  // all on one line: no rows, and the run says so
  const warning = '[WARN] ws-buildlock: could not read node_modules/.package-lock.json';
  const oneLine = installed(JSON.stringify(committed));
  assert.deepEqual(oneLine.npm, []);
  assert.ok(oneLine.stdout.includes(warning));
  // nothing installed, or only links to the checkout's own workspaces: nothing to warn about
  for (const packages of [{}, { 'node_modules/gui': { resolved: 'gui', link: true } }]) {
    const none = installed(JSON.stringify({ name: 'w', lockfileVersion: 3, packages }, null, '\t'));
    assert.deepEqual(none.npm, []);
    assert.ok(!none.stdout.includes(warning));
  }
});

test('lockfiles inside pnpm\'s store are those of fetched packages, not the build\'s', () => {
  // pnpm 11.5.2 with the checkout as a mount of its own: the store is <checkout>/.pnpm-store, and a
  // package from GitHub stays unpacked in its tmp folder, yarn.lock included (Verus Mobile: 5,405 rows)
  const { lock, npm } = jsCheckout({ 'pnpm-lock.yaml': fixture('pnpm/pnpm-lock.yaml') }, {
    'node_modules/.pnpm/lock.yaml': fixture('pnpm/installed.lock.yaml'),
    'node_modules/.modules.yaml': fixture('pnpm/installed.modules.yaml'),
    '.pnpm-store/v11/tmp/_tmp_1_303ee8c02dded36ae5bbaace46f5ee42/yarn.lock': fixture('yarn1/yarn.lock'),
    '.pnpm-store/v11/tmp/_tmp_1_303ee8c02dded36ae5bbaace46f5ee42/example/Cargo.lock': '',
  });
  assert.deepEqual(lock.lockfiles, ['node_modules/.pnpm/lock.yaml', 'pnpm-lock.yaml']);
  assert.deepEqual(lock.jsLockfiles, [{ path: 'pnpm-lock.yaml', sameAsCommitted: true }]);
  assert.ok(npm.length > 0 && npm.every(a => a.from === 'node_modules/.pnpm/lock.yaml'));
});

test('lockfiles inside node_modules are the packages\' own, not the build\'s', () => {
  const { lock, npm } = jsCheckout({}, {
    'node_modules/.package-lock.json': fixture('npm/installed.package-lock.json'),
    'node_modules/react-native-quick-crypto/Cargo.lock': '',
    'node_modules/some-dep/yarn.lock': fixture('yarn1/yarn.lock'),
    'node_modules/some-dep/node_modules/.package-lock.json': '{}',
  });
  assert.deepEqual(lock.lockfiles, ['node_modules/.package-lock.json']);
  assert.ok(npm.every(a => a.from === 'node_modules/.package-lock.json'));
});

// Issue 992: Dart packages from pubspec.lock, Rust packages from what cargo downloaded.
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index';
const REGISTRY = 'registry/cache/index.crates.io-1949cf8c6b5b557f';

// blocks as in the real pubspec.lock of Bull Bitcoin 6.16.0, plus a path package
const PUBSPEC_LOCK = `# Generated by pub
# See https://dart.dev/tools/pub/glossary#lockfile
packages:
  _fe_analyzer_shared:
    dependency: transitive
    description:
      name: _fe_analyzer_shared
      sha256: "3b19a47f6ea7c2632760777c78174f47f6aec1e05f0cd611380d4593b8af1dbc"
      url: "https://pub.dev"
    source: hosted
    version: "96.0.0"
  accessibility_tools:
    dependency: transitive
    description:
      name: accessibility_tools
      sha256: c29732e423175a51e0a6ace7df1255f5d77812c7c7b7101d8ba0186a43d533aa
      url: "https://pub.dev"
    source: hosted
    version: "2.8.0"
  bdk_dart:
    dependency: "direct main"
    description:
      path: "."
      ref: "757d4e81a55d920fdf5c9d48d65723aa8790e6bd"
      resolved-ref: "757d4e81a55d920fdf5c9d48d65723aa8790e6bd"
      url: "https://github.com/ethicnology/bdk-dart"
    source: git
    version: "1.0.1"
  flutter:
    dependency: "direct main"
    description: flutter
    source: sdk
    version: "0.0.0"
  own_package:
    dependency: "direct main"
    description:
      path: "packages/own"
      relative: true
    source: path
    version: "0.0.1"
sdks:
  dart: "3.12.2"
  flutter: "3.44.9"
`;
const pkg = (name, version, source, checksum) => `[[package]]\nname = "${name}"\nversion = "${version}"\n` +
  (source ? `source = "${source}"\n` : '') + (checksum ? `checksum = "${checksum}"\n` : '') + 'dependencies = [\n "libc",\n]\n\n';
const cargoLock = (...packages) => `version = 4\n\n${packages.join('')}[metadata]\nname = "not a package"\n`;
const COMMIT = '7e531f74f04b7f99db0099d4a1ab5dd41e1b28f1';
const BWK = `git+https://github.com/bwk-bitcoin/bwk?rev=${COMMIT}#${COMMIT}`;
const checkoutFiles = (dir, commit) => ({ [`${dir}/.git/HEAD`]: 'ref: refs/heads/master\n', [`${dir}/.git/refs/heads/master`]: `${commit}\n`, [`${dir}/.cargo-ok`]: '' });

// a run over fake download folders; files are relative to the root that holds src, pub and cargo
function lockedRun(files, args = ['--src', 'src', '--pub-cache', 'pub', '--cargo-home', 'cargo']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlock-'));
  for (const d of ['src', 'pub/hosted', 'cargo/registry/cache']) fs.mkdirSync(path.join(root, d), { recursive: true });
  write(root, files);
  const r = spawnSync('bash', [script, '--out', 'out', ...flags, '--yaml', 'y.yaml', ...args], { encoding: 'utf8', cwd: root });
  assert.equal(r.status, 0, r.stderr);
  const lock = readLock(path.join(root, 'out'));
  const of = (ecosystem) => lock.artifacts.filter(a => a.ecosystem === ecosystem);
  return { root, lock, pub: of('pub'), cargo: of('cargo'), stdout: r.stdout.replace(/^.* src is not a git checkout; .*\n/m, ''), stderr: r.stderr, yaml: fs.readFileSync(path.join(root, 'y.yaml'), 'utf8') };
}

test('pub: one row per package of pubspec.lock, with its sha256 or commit; the SDK\'s say so, path packages are left out', () => {
  const { lock, pub, stdout, yaml } = lockedRun({ 'src/app/pubspec.lock': PUBSPEC_LOCK });
  const from = 'app/pubspec.lock';
  assert.deepEqual(pub, [
    { ecosystem: 'pub', name: '_fe_analyzer_shared', version: '96.0.0', source: 'hosted', resolved: 'https://pub.dev', sha256: '3b19a47f6ea7c2632760777c78174f47f6aec1e05f0cd611380d4593b8af1dbc', from },
    { ecosystem: 'pub', name: 'accessibility_tools', version: '2.8.0', source: 'hosted', resolved: 'https://pub.dev', sha256: 'c29732e423175a51e0a6ace7df1255f5d77812c7c7b7101d8ba0186a43d533aa', from },
    { ecosystem: 'pub', name: 'bdk_dart', version: '1.0.1', source: 'git', resolved: 'git+https://github.com/ethicnology/bdk-dart#757d4e81a55d920fdf5c9d48d65723aa8790e6bd', sha256: '', from },
    { ecosystem: 'pub', name: 'flutter', version: '0.0.0', source: 'sdk', resolved: '', sha256: '', from },
  ]);
  assert.deepEqual(lock.lockfiles, [from]);
  assert.match(stdout, /Dart packages: 4 \(1 come with the Flutter SDK, 0 are downloads no pubspec\.lock names\)/);
  assert.match(yaml, /\n  pub_packages: 4\n  cargo_packages: 0\n/);
});

test('cargo: every downloaded .crate with its sha256, name and version split where the version starts', () => {
  const names = ['md-5-0.10.6', 'secp256k1-0.32.0-beta.2', 'utf-8-0.7.6', 'wasi-0.11.1+wasi-snapshot-preview1'];
  const { cargo, stdout, yaml } = lockedRun(Object.fromEntries(names.map(n => [`cargo/${REGISTRY}/${n}.crate`, n])));
  assert.deepEqual(cargo.map(a => [a.name, a.version]), [['md-5', '0.10.6'], ['secp256k1', '0.32.0-beta.2'], ['utf-8', '0.7.6'], ['wasi', '0.11.1+wasi-snapshot-preview1']]);
  assert.deepEqual(cargo[0], { ecosystem: 'cargo', name: 'md-5', version: '0.10.6', resolved: CRATES_IO, sha256: sha256('md-5-0.10.6') });
  assert.match(stdout, /Rust packages the build fetched: 4/);
  assert.match(yaml, /\n  status: ok\n[\s\S]*\n  cargo_packages: 4\n/);
  assert.doesNotMatch(stdout, /WARN/);
});

test('cargo: a crate in two index folders is listed once, one from another registry names that registry', () => {
  const { cargo } = lockedRun({
    [`cargo/${REGISTRY}/libc-0.2.1.crate`]: 'libc',
    'cargo/registry/cache/github.com-1ecc6299db9ec823/libc-0.2.1.crate': 'libc',
    'cargo/registry/cache/crates.example.com-0123456789abcdef/own-1.0.0.crate': 'own',
  });
  assert.deepEqual(cargo.map(a => [a.name, a.resolved]).sort(), [['libc', CRATES_IO], ['own', 'registry+crates.example.com']]);
});

test('cargo: a git checkout gets its packages from the Cargo.lock inside a Dart package, only the ones of its commit', () => {
  const other = '3722a83da1c440c8a8c8edc79b7dc89ed01ae11c';
  const rust = cargoLock(pkg('app', '0.1.0'), pkg('bwk', '0.1.0', BWK), pkg('bwk-sign', '0.0.3', BWK),
    pkg('sideswap', '1.0.0', `git+https://github.com/sideswap-io/sideswap_rust.git?rev=${other}#${other}`));
  const { root, lock, cargo, stdout } = lockedRun({
    'src/pubspec.lock': PUBSPEC_LOCK.replaceAll('757d4e81a55d920fdf5c9d48d65723aa8790e6bd', 'f4ee00bf61a810d034a397a41a2e40cd7903aa51'),
    'pub/git/bull_sdk-f4ee00bf61a810d034a397a41a2e40cd7903aa51/Cargo.lock': rust,
    ...checkoutFiles('cargo/git/checkouts/bwk-0123456789abcdef/7e531f7', COMMIT),
  });
  assert.deepEqual(cargo, [
    { ecosystem: 'cargo', name: 'bwk', version: '0.1.0', resolved: BWK, sha256: '' },
    { ecosystem: 'cargo', name: 'bwk-sign', version: '0.0.3', resolved: BWK, sha256: '' },
  ]);
  const kept = 'pub-cache/git/bull_sdk-f4ee00bf61a810d034a397a41a2e40cd7903aa51/Cargo.lock';
  assert.deepEqual(lock.lockfiles, ['pubspec.lock', kept]);
  assert.equal(fs.readFileSync(path.join(root, 'out/lockfiles', kept), 'utf8'), rust);
  assert.doesNotMatch(stdout, /WARN/);
});

test('cargo: a git checkout no Cargo.lock names is listed under its repository, and its commit is read from packed-refs too', () => {
  const dir = 'cargo/git/checkouts/ur-rs-082beb999e036734/2e267e5';
  const commit = '2e267e5e019b6c8129f66efba00327ff3d0ae5a4';
  const { cargo, stdout } = lockedRun({ [`${dir}/.git/HEAD`]: 'ref: refs/heads/master\n', [`${dir}/.git/packed-refs`]: `# pack-refs with: peeled\n${commit} refs/heads/master\n` });
  assert.deepEqual(cargo, [{ ecosystem: 'cargo', name: 'ur-rs', version: commit, resolved: `git+ur-rs#${commit}`, sha256: '' }]);
  assert.match(stdout, /\[WARN\] ws-buildlock: no Cargo\.lock names the packages of the git checkout ur-rs-082beb999e036734/);
});

test('cargo: a checkout whose commit does not match its folder is known by the folder, and said out loud', () => {
  const { cargo, stdout } = lockedRun({ 'src/Cargo.lock': cargoLock(pkg('bwk', '0.1.0', BWK)), ...checkoutFiles('cargo/git/checkouts/bwk-0123456789abcdef/7e531f7', 'a'.repeat(40)) });
  assert.deepEqual(cargo.map(a => a.resolved), [BWK]);
  assert.match(stdout, /\[WARN\] ws-buildlock: could not read the full commit of the git checkout bwk-0123456789abcdef\/7e531f7/);
});

test('cargo: a .crate with another hash than Cargo.lock says is reported, and keeps the hash it has', () => {
  const files = { [`cargo/${REGISTRY}/good-1.0.0.crate`]: 'good', [`cargo/${REGISTRY}/bad-1.0.0.crate`]: 'swapped',
    'pub/hosted/pub.dev/payjoin-0.25.1/native/Cargo.lock': cargoLock(pkg('good', '1.0.0', CRATES_IO, sha256('good')), pkg('bad', '1.0.0', CRATES_IO, sha256('bad'))) };
  const { cargo, stdout } = lockedRun(files);
  assert.equal(cargo.find(a => a.name === 'bad').sha256, sha256('swapped'));
  assert.ok(stdout.includes(`[WARN] ws-buildlock: bad-1.0.0.crate has sha256 ${sha256('swapped')}, Cargo.lock says ${sha256('bad')}`), stdout);
  assert.doesNotMatch(stdout, /good-1\.0\.0/);
});

test('pub: a pubspec.lock inside the Dart download folder gives no rows, wherever that folder is', () => {
  const inPackage = 'hosted/pub.dev/some_plugin-1.0.0/example/pubspec.lock';
  for (const [dir, args] of [['pub', undefined], ['src/dart', ['--src', 'src', '--pub-cache', 'src/dart']], ['src/.pub-cache', ['--src', 'src']]]) {
    const { lock, pub } = lockedRun({ [`${dir}/${inPackage}`]: PUBSPEC_LOCK, 'src/pubspec.lock': PUBSPEC_LOCK }, args);
    assert.deepEqual(lock.lockfiles, ['pubspec.lock'], dir);
    // the package itself is a download no pubspec.lock names; what its own lockfile names is not
    const downloaded = args?.includes('--pub-cache') === false ? [] : ['some_plugin'];
    assert.deepEqual(pub.filter(a => a.from !== 'pubspec.lock').map(a => a.name), downloaded, dir);
    assert.equal(pub.length, 4 + downloaded.length, dir);
  }
});

test('cargo: without --cargo-home there are no rows, and a folder without packages is said out loud', () => {
  const files = { 'src/rust/Cargo.lock': cargoLock(pkg('good', '1.0.0', CRATES_IO, sha256('good'))) };
  const without = lockedRun(files, ['--src', 'src']);
  assert.deepEqual([without.cargo, without.lock.lockfiles], [[], ['rust/Cargo.lock']]);
  assert.doesNotMatch(without.stdout, /WARN/);
  const empty = lockedRun(files, ['--src', 'src', '--pub-cache', 'nope', '--cargo-home', 'nope']);
  assert.match(empty.stdout, /no Dart packages in nope/);
  assert.match(empty.stdout, /no Rust packages in nope/);
  assert.deepEqual(fs.readdirSync(path.join(empty.root, 'out')).sort(), ['build-lock.json', 'lockfiles']);
});

test('pub: a downloaded package no pubspec.lock names gets a row, with the hash pub keeps; the named ones are not repeated', () => {
  const hash = 'a'.repeat(64);
  const { pub, stdout, yaml } = lockedRun({
    'src/pubspec.lock': PUBSPEC_LOCK.replace('url: "https://pub.dev"\n    source: hosted\n    version: "2.8.0"', 'url: "https://pub.dartlang.org"\n    source: hosted\n    version: "2.8.0"'),
    'pub/hosted/pub.dev/_fe_analyzer_shared-96.0.0/pubspec.yaml': '',
    'pub/hosted/pub.dev/accessibility_tools-2.8.0/pubspec.yaml': '',
    'pub/hosted/pub.dev/_fe_analyzer_shared-61.0.0/lib/src/a.dart': '',
    'pub/hosted/pub.dev/archive-3.4.0-dev.1+2/pubspec.yaml': '',
    'pub/hosted/pub.dev/.cache/args-versions.json': '{}',
    'pub/hosted-hashes/pub.dev/_fe_analyzer_shared-61.0.0.sha256': hash,
    'pub/git/bdk-dart-757d4e81a55d920fdf5c9d48d65723aa8790e6bd/pubspec.yaml': '',
    'pub/git/cache/bdk-dart-0123456789012345678901234567890123456789/HEAD': '',
  });
  const extra = pub.filter(a => a.from !== 'pubspec.lock');
  assert.equal(pub.length, 4 + 2);
  assert.deepEqual(extra, [
    { ecosystem: 'pub', name: '_fe_analyzer_shared', version: '61.0.0', source: 'hosted', resolved: 'https://pub.dev', sha256: hash, from: 'pub-cache/hosted/pub.dev/_fe_analyzer_shared-61.0.0' },
    { ecosystem: 'pub', name: 'archive', version: '3.4.0-dev.1+2', source: 'hosted', resolved: 'https://pub.dev', sha256: '', from: 'pub-cache/hosted/pub.dev/archive-3.4.0-dev.1+2' },
  ]);
  assert.match(stdout, /Dart packages: 6 \(1 come with the Flutter SDK, 2 are downloads no pubspec\.lock names\)/);
  assert.match(yaml, /\n  pub_packages: 6\n/);
  assert.doesNotMatch(stdout, /WARN/);
});

test('pub: a git checkout no pubspec.lock names is listed under its repository, with a warning', () => {
  const dir = `some-tool-${COMMIT}`;
  const { pub, stdout, yaml } = lockedRun({ [`pub/git/${dir}/pubspec.yaml`]: '' }, ['--pub-cache', 'pub']);
  assert.deepEqual(pub, [{ ecosystem: 'pub', name: 'some-tool', version: COMMIT, source: 'git', resolved: `git+some-tool#${COMMIT}`, sha256: '', from: `pub-cache/git/${dir}` }]);
  assert.match(stdout, /\[WARN\] ws-buildlock: no pubspec\.lock names the packages of the Dart git checkout some-tool-7e531f7/);
  assert.match(yaml, /\n  status: ok\n/);
});
