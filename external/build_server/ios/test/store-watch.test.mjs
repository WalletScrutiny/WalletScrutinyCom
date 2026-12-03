import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { isBundleId, listStoreCopies, runStoreWatch } from '../store-watch.mjs';
import { hasPython, makeStoreIpa, removeTempDirs, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

const WATCH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'store-watch');

describe('isBundleId', () => {
  test('accepts App Store bundle ids', () => {
    for (const id of ['com.gemwallet.ios', 'to.bitkit', 'world.bitkey.app', 'a-b.c9']) {
      assert.equal(isBundleId(id), true, id);
    }
  });

  test('refuses anything that is not safe as a folder name', () => {
    for (const id of ['', null, undefined, '../x', 'a/b', 'a..b', '.hidden', 'a b', 'a\nb', 'x'.repeat(200)]) {
      assert.equal(isBundleId(id), false, JSON.stringify(id));
    }
  });
});

describe('listStoreCopies', () => {
  function storeWith(appId, versions) {
    const storeDir = tempDir('copies');
    for (const [folder, { record = {}, ipa = true } = {}] of Object.entries(versions)) {
      const dir = path.join(storeDir, appId, folder);
      fs.mkdirSync(dir, { recursive: true });
      if (record !== null) {
        fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ bundle_id: appId, version: folder, ...record }));
      }
      if (ipa) {
        fs.writeFileSync(path.join(dir, `${appId}-${folder}.ipa`), 'ipa');
      }
    }
    return storeDir;
  }

  test('lists the newest version first', () => {
    const storeDir = storeWith('a.b', { '1.2.3': {}, '1.10.0': {}, '1.9.9': {} });
    const copies = listStoreCopies(storeDir, 'a.b');
    assert.deepEqual(copies.map(copy => copy.record.version), ['1.10.0', '1.9.9', '1.2.3']);
    assert.equal(copies[0].ipaPath, path.join(storeDir, 'a.b', '1.10.0', 'a.b-1.10.0.ipa'));
    assert.equal(copies[0].recordPath, path.join(storeDir, 'a.b', '1.10.0', 'record.json'));
  });

  test('leaves out unfinished downloads and records of something else', () => {
    const storeDir = storeWith('a.b', {
      '1.0.0': {},
      '.incoming': {},
      '2.0.0': { record: null },
      '3.0.0': { ipa: false },
      '4.0.0': { record: { bundle_id: 'other.app' } },
      '5.0.0': { record: { version: '5.0.1' } }
    });
    fs.writeFileSync(path.join(storeDir, 'a.b', '6.0.0'), 'a file, not a folder');
    assert.deepEqual(listStoreCopies(storeDir, 'a.b').map(copy => copy.record.version), ['1.0.0']);
  });

  test('an unknown app, a missing folder and a bad id have no copies', () => {
    const storeDir = storeWith('a.b', { '1.0.0': {} });
    assert.deepEqual(listStoreCopies(storeDir, 'c.d'), []);
    assert.deepEqual(listStoreCopies(path.join(storeDir, 'missing'), 'a.b'), []);
    assert.deepEqual(listStoreCopies(storeDir, '../a.b'), []);
  });
});

describe('runStoreWatch', () => {
  // Runs this JavaScript in place of the Python script, with the options
  // (and so the environment) runStoreWatch chose.
  const nodeInstead = (code, seen = {}) => (command, args, options) => {
    Object.assign(seen, { command, args, options });
    return spawn(process.execPath, ['-e', code], options);
  };

  test('hands the apps to the script and returns what it printed', async () => {
    const storeDir = path.join(tempDir('watch'), 'store');
    const seen = {};
    const result = await runStoreWatch(
      [{ appId: 'a.b', country: 'us' }, { appId: 'c.d', country: 'de' }],
      { storeDir, passphrase: 'sekrit-pass', timeoutMs: 20000, script: '/x/watch.py', spawnImpl: nodeInstead('console.log("a.b 1.0: downloaded"); console.error(Object.keys(process.env).sort().join(","))', seen) }
    );
    assert.equal(result.ok, true);
    assert.match(result.output, /a\.b 1\.0: downloaded/);
    // The script gets the ipatool passphrase and nothing else of ABS's environment.
    const expected = ['HOME', 'IPATOOL_KEYCHAIN_PASSPHRASE', 'PATH'].filter(name => name === 'IPATOOL_KEYCHAIN_PASSPHRASE' || process.env[name] !== undefined);
    assert.equal(result.output.trim().split('\n').pop(), expected.join(','));
    assert.equal(seen.options.env.IPATOOL_KEYCHAIN_PASSPHRASE, 'sekrit-pass');

    const appsFile = path.join(storeDir, '.watched-apps.json');
    assert.deepEqual(seen.args, ['-E', '-s', '-B', '/x/watch.py', 'run', '--apps', appsFile, '--state', storeDir]);
    assert.deepEqual(JSON.parse(fs.readFileSync(appsFile, 'utf8')), [{ bundle_id: 'a.b', country: 'us' }, { bundle_id: 'c.d', country: 'de' }]);
    assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700);
  });

  test('a failed run is not ok, and never throws', async () => {
    const storeDir = tempDir('watch');
    const failed = await runStoreWatch([], { storeDir, timeoutMs: 20000, spawnImpl: nodeInstead('console.error("a.b 1.0: ipatool download failed"); process.exit(1)') });
    assert.deepEqual(failed, { ok: false, output: 'a.b 1.0: ipatool download failed\n' });

    const missing = await runStoreWatch([], { storeDir, timeoutMs: 20000, python: path.join(storeDir, 'no-such-python') });
    assert.equal(missing.ok, false);
    assert.match(missing.output, /could not run the store watch/);

    const slow = await runStoreWatch([], { storeDir, timeoutMs: 200, spawnImpl: nodeInstead('setTimeout(() => {}, 60000)') });
    assert.equal(slow.ok, false);
    assert.match(slow.output, /the store watch was killed \(SIGTERM\)/);

    const file = path.join(storeDir, 'a-file');
    fs.writeFileSync(file, '');
    const unwritable = await runStoreWatch([], { storeDir: path.join(file, 'store'), timeoutMs: 20000 });
    assert.equal(unwritable.ok, false);
    assert.match(unwritable.output, /cannot write to/);
  });
});

// The real script, with the two things it reaches outside replaced: Apple's
// lookup (by the table below) and ipatool (by a script that delivers the
// fixture app).
describe('store watch script', { skip: !hasPython && 'needs python3' }, () => {
  function setup(store, delivered = '1.2.3') {
    const dir = tempDir('script');
    const ipatoolLog = path.join(dir, 'ipatool.log');
    const ipatool = path.join(dir, 'ipatool');
    fs.writeFileSync(ipatool, [
      '#!/bin/sh',
      `printf '%s\\n' "$@" >> '${ipatoolLog}'`,
      'out=""',
      'while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done',
      `cp '${makeStoreIpa(delivered)}' "$out"`,
      'echo \'{"success":true}\'',
      ''
    ].join('\n'), { mode: 0o755 });
    const script = path.join(dir, 'watch_with_fakes.py');
    fs.writeFileSync(script, [
      'import json, os, sys',
      `sys.path.insert(0, ${JSON.stringify(WATCH_DIR)})`,
      'import ios_store_watch as watch',
      `STORE = json.loads(${JSON.stringify(JSON.stringify(store))})`,
      'def lookup(bundle_id, country):',
      '    entry = STORE.get(bundle_id)',
      '    if entry == "down":',
      '        raise OSError("network is unreachable")',
      '    return entry and {"bundle_id": bundle_id, "country": country, "track_id": 42, **entry}',
      'watch.lookup = lookup',
      `os.environ["IPATOOL"] = ${JSON.stringify(ipatool)}`,
      'sys.exit(watch.main())',
      ''
    ].join('\n'));
    return { storeDir: path.join(dir, 'store'), script, ipatoolLog };
  }

  test('downloads a new version once, in the layout ABS reads', async () => {
    const { storeDir, script, ipatoolLog } = setup({ 'info.example.demo': { version: '1.2.3' }, 'down.app': 'down' });
    const apps = [
      { appId: 'down.app', country: 'us' },
      { appId: 'gone.app', country: 'de' },
      { appId: 'info.example.demo', country: 'us' }
    ];
    const first = await runStoreWatch(apps, { storeDir, passphrase: 'sekrit-pass', timeoutMs: 60000, script });
    // One app's failed lookup shows in the result and does not stop the others.
    assert.equal(first.ok, false);
    assert.match(first.output, /down\.app: lookup failed: network is unreachable/);
    assert.match(first.output, /gone\.app: not in the de storefront/);
    assert.match(first.output, /info\.example\.demo 1\.2\.3: downloaded, Xcode 27B52/);

    const [copy, ...more] = listStoreCopies(storeDir, 'info.example.demo');
    assert.deepEqual(more, []);
    assert.equal(copy.record.version, '1.2.3');
    assert.equal(copy.record.build, '45');
    assert.equal(copy.record.pre_encryption_hashes, true);
    assert.match(copy.record.executable_sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(copy.ipaPath), true);

    const ipatoolArgs = fs.readFileSync(ipatoolLog, 'utf8').split('\n');
    assert.deepEqual(ipatoolArgs.slice(0, 4), ['download', '-i', '42', '--purchase']);
    assert.ok(ipatoolArgs.includes('--non-interactive'));
    assert.equal(ipatoolArgs[ipatoolArgs.indexOf('--keychain-passphrase') + 1], 'sekrit-pass');

    // The next cycle has nothing to download.
    fs.rmSync(ipatoolLog);
    const second = await runStoreWatch([apps[2]], { storeDir, timeoutMs: 60000, script });
    assert.deepEqual(second, { ok: true, output: '' });
    assert.equal(fs.existsSync(ipatoolLog), false);
  });

  test('a version the store lists in another form than the app is downloaded once, not every cycle', async () => {
    // The store says 1.2, the app's Info.plist says 1.2.0.
    const { storeDir, script, ipatoolLog } = setup({ 'info.example.demo': { version: '1.2' } }, '1.2.0');
    const apps = [{ appId: 'info.example.demo', country: 'us' }];
    const first = await runStoreWatch(apps, { storeDir, timeoutMs: 60000, script });
    assert.match(first.output, /the store lists 1\.2, the download is 1\.2\.0/);
    const [copy] = listStoreCopies(storeDir, 'info.example.demo');
    assert.equal(copy.record.version, '1.2.0');
    assert.equal(copy.record.store_version, '1.2');

    fs.rmSync(ipatoolLog);
    assert.deepEqual(await runStoreWatch(apps, { storeDir, timeoutMs: 60000, script }), { ok: true, output: '' });
    assert.equal(fs.existsSync(ipatoolLog), false);
  });

  test('refuses a download whose version is not usable as a folder name', async () => {
    const { storeDir, script } = setup({ 'info.example.demo': { version: '1.2.3' } }, '../../1.2.3');
    const result = await runStoreWatch([{ appId: 'info.example.demo', country: 'us' }], { storeDir, timeoutMs: 60000, script });
    assert.equal(result.ok, false);
    assert.match(result.output, /the download has an unusable version '\.\.\/\.\.\/1\.2\.3'/);
    assert.deepEqual(listStoreCopies(storeDir, 'info.example.demo'), []);
    assert.deepEqual(fs.readdirSync(path.join(storeDir, 'info.example.demo')), ['.incoming']);
  });
});
