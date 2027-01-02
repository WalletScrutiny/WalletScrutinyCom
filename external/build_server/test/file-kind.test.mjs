import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';

import { alertFileFor, fileKind, lastResultOfKind, registeredFiles } from '../file-kind.mjs';
import { alertIfRegression, isRegression } from '../regression-alert.mjs';

// Published results of the apps in #1082 as of 2027-01-02 (id, tags and
// description), their asset registrations, and the `builds` of their pages.
const { appInfo, results, assets } = JSON.parse(fs.readFileSync(new URL('./fixtures/file-kind-results.json', import.meta.url), 'utf8'));
const event = id => results.find(result => result.id.startsWith(id));
const hash = n => String(n).repeat(64).slice(0, 64);
const files = (...names) => names.map((fileName, i) => ({ hash: hash(i + 1), fileName }));

// The file under test is registered itself, as every file ABS builds is.
function fileOf(appId, platform, entries, verifications = results) {
  const own = entries.length === 1
    ? { kind: 1063, tags: [['x', entries[0].hash], ['file-name', entries[0].fileName]] }
    : { kind: 9401, tags: entries.map(({ hash, fileName }) => ['x', hash, fileName]) };
  return alertFileFor({ verifications, appInfo, appId, platform, entries, registered: registeredFiles([...assets, own]) });
}

async function alertRows(input) {
  const db = new Database(':memory:');
  await alertIfRegression(db, { verificationEventId: 'new-id', buildScriptEventId: 'script-id', ...input }, { enabled: true, appIds: [], deliver: async () => 1 });
  return db.prepare("SELECT name FROM sqlite_master WHERE name = 'regression_alerts'").get()
    ? db.prepare('SELECT fileName, fileKind, baseVerificationId, scriptVerificationId FROM regression_alerts').all()
    : [];
}

// `script` is the newest result of the app and platform, the base of every
// file before #1082; `base` is the one the file is compared with now.
const CASES = [
  { title: 'LNbits T-Display, silent before', appId: 'arcbtc.lnbits.hww', platform: 'hardware', version: '0.8.4', names: ['Bowser-Wallet-v0.8.4-lilygo_tdisplay.bin'], kind: 'lilygo_tdisplay / bin', script: 'ef23b7d0', base: '298b867e', before: false, now: true },
  { title: 'LNbits ESP32-2432S028R, silent before', appId: 'arcbtc.lnbits.hww', platform: 'hardware', version: '0.8.4', names: ['Bowser-Wallet-v0.8.4-esp32_2432s028r.bin'], kind: 'esp32_2432s028r / bin', script: 'ef23b7d0', base: '2bd9b539', before: false, now: true },
  { title: 'LNbits ESP32-3248S035C, silent before', appId: 'arcbtc.lnbits.hww', platform: 'hardware', version: '0.8.4', names: ['Bowser-Wallet-v0.8.4-esp32_3248s035c.bin'], kind: 'esp32_3248s035c / bin', script: 'ef23b7d0', base: '20ccc878', before: false, now: true },
  { title: 'LNbits C6, was not_reproducible already', appId: 'arcbtc.lnbits.hww', platform: 'hardware', version: '0.8.4', names: ['Bowser-Wallet-v0.8.4-waveshare_esp32_c6_lcd_1_3.bin'], kind: 'waveshare_esp32_c6_lcd_1_3 / bin', script: 'ef23b7d0', base: 'ef23b7d0', before: false, now: false },
  { title: 'Wasabi zip, silent before', appId: 'wasabi', platform: 'windows', version: '2.8.6', names: ['Wasabi-2.8.6-win-x64.zip'], kind: 'win64 / zip', script: 'fb274c97', base: '13ad79b5', before: false, now: true },
  { title: 'Wasabi MSI, was not_reproducible already', appId: 'wasabi', platform: 'windows', version: '2.8.6', names: ['Wasabi-2.8.6.msi'], kind: 'win64 / msi', script: 'fb274c97', base: 'fb274c97', before: false, now: false },
  { title: 'Bitcoin Safe AppImage, silent before', appId: 'bitcoin.safe', platform: 'linux', version: '2.5.0', names: ['Bitcoin-Safe-2.5.0-x86_64.AppImage.tar.gz'], kind: 'x86_64-linux / appimage', script: 'afaa6b0f', base: 'fe674476', before: false, now: true },
  { title: 'Bitcoin Safe deb, silent before', appId: 'bitcoin.safe', platform: 'linux', version: '2.5.0', names: ['Bitcoin-Safe-2.5.0-x86_64.deb'], kind: 'x86_64-linux / deb', script: 'afaa6b0f', base: 'f4ba8485', before: false, now: true },
  { title: 'Verus AppImage, false alert before', appId: 'veruswallet', platform: 'linux', version: '1.3.1', names: ['Verus-Desktop-Linux-v1.3.1-x86_64.tgz'], kind: 'x86_64-linux-gnu / appimage', script: 'e2a41e2e', base: '720e68a7', before: true, now: false },
  { title: 'Verus verusd, still alerts', appId: 'veruswallet', platform: 'linux', version: '1.3.1', names: ['Verus-CLI-Linux-v1.3.1-x86_64.tgz'], kind: 'x86_64-linux-gnu / verusd', script: 'e2a41e2e', base: 'e2a41e2e', before: true, now: true },
  { title: 'SSP Key splits, false alert before', appId: 'io.runonflux.sspkey', platform: 'android', version: '2.3.3', names: ['base.apk', 'split_config.en.apk'], kind: 'split APKs', script: 'adb0565d', base: '0f1da9d9', before: true, now: false },
  { title: 'SSP Key GitHub APK, still alerts', appId: 'io.runonflux.sspkey', platform: 'android', version: '2.3.3', names: ['ssp-key-v2.3.3.apk'], kind: 'single APK', script: 'adb0565d', base: 'adb0565d', before: true, now: true },
  { title: 'Cosmostation, silent before', appId: 'wannabit.io.cosmostaion', platform: 'android', version: '1.10.53', names: ['base.apk'], kind: 'single APK', script: '1ca07cd6', base: '09214cd2', before: false, now: true }
];

describe('the cases of #1082: the next version is not_reproducible', () => {
  for (const { title, appId, platform, version, names, kind, script, base, before, now } of CASES) {
    test(title, async () => {
      const file = fileOf(appId, platform, files(...names));
      assert.equal(file.fileKind, kind);
      assert.equal(lastResultOfKind(file, version)?.id, event(base).id);
      assert.equal(isRegression(event(script), version, 'not_reproducible'), before);
      assert.deepEqual(await alertRows({ scriptVerification: event(script), file, appId, platform, version, verdict: 'not_reproducible' }), now
        ? [{ fileName: names[0], fileKind: kind, baseVerificationId: event(base).id, scriptVerificationId: event(script).id }]
        : []);
    });
  }
});

describe('fileKind', () => {
  const kindOf = (appId, platform, name, more = {}) => fileKind({ appInfo, appId, platform, hashes: [hash(1)], names: [name], ...more });

  test('a file no pattern matches is unclear (Bitcoin Safe flatpak)', () => {
    assert.equal(kindOf('bitcoin.safe', 'linux', 'Bitcoin-Safe-2.4.1-x86_64.flatpak'), null);
  });

  test('types that share a pattern are unclear (Keystone 3 Pro), also in an ABS description', () => {
    assert.equal(kindOf('keystone3.pro', 'hardware', 'keystone3.bin'), null);
    assert.equal(kindOf('keystone3.pro', 'hardware', null, { description: 'Automatic verification by WalletScrutiny Build Server arm / cypherpunk' }), null);
  });

  test('the first pattern that matches wins, as for the build (Trezor Safe 3)', () => {
    assert.equal(kindOf('trezorSafe3', 'hardware', 'trezor-t2b1-2.9.0-bitcoinonly.bin'), 'arm / btc-only');
    assert.equal(kindOf('trezorSafe3', 'hardware', 'trezor-t2b1-2.9.0.bin'), 'arm / universal');
  });

  test('a result tagged with another desktop platform keeps its kind', () => {
    assert.equal(kindOf('wasabi', 'desktop', 'Wasabi-2.8.4.msi'), 'win64 / msi');
    assert.equal(kindOf('bitcoin.safe', 'linux', 'Bitcoin-Safe-2.1.0-portable.exe'), 'x86_64-windows / portable');
  });

  test('without a name: the registered one, a description that is one, or what ABS wrote', () => {
    const withName = registeredFiles([{ kind: 1063, tags: [['x', hash(1)], ['file-name', 'Wasabi-2.8.5.deb']] }]);
    assert.equal(kindOf('wasabi', 'linux', null, { registered: withName }), 'x86_64-linux-gnu / deb');
    assert.equal(kindOf('wasabi', 'linux', null, { description: 'Wasabi-2.8.5.deb' }), 'x86_64-linux-gnu / deb');
    assert.equal(kindOf('wasabi', 'linux', null, { description: 'Automatic verification by WalletScrutiny Build Server x86_64-linux-gnu / deb' }), 'x86_64-linux-gnu / deb');
    assert.equal(kindOf('wasabi', 'linux', null, { description: 'Downloaded from the website' }), null);
  });

  test('registrations that give a file two kinds make it unclear', () => {
    const twoNames = registeredFiles(['Wasabi-2.8.5.deb', 'Wasabi-2.8.5.msi'].map(name => ({ kind: 1063, tags: [['x', hash(1)], ['file-name', name]] })));
    assert.equal(kindOf('wasabi', 'linux', null, { registered: twoNames }), null);
  });

  test('Android: a base.apk alone is a single APK only when registered so', () => {
    const android = (registrations, name = 'base.apk', hashes = [hash(1)]) => fileKind({ appInfo, appId: 'com.example', platform: 'android', hashes, names: [name], registered: registeredFiles(registrations) });
    const bundle = (...hashes) => ({ kind: 9401, tags: hashes.map(h => ['x', h, 'base.apk']) });
    assert.equal(android([]), null);
    assert.equal(android([bundle(hash(1))]), 'single APK');
    assert.equal(android([bundle(hash(1), hash(2))]), 'split APKs');
    assert.equal(android([], 'app-v1.apk'), 'single APK');
    assert.equal(android([], null, [hash(1), hash(2)]), null);
  });
});

describe('lastResultOfKind', () => {
  let n = 0;
  const result = (version, status, more = {}) => ({ id: `${version} ${status}`, created_at: ++n, tags: [['version', version], ['status', status], ['x', more.hash ?? hash(1)]] });
  const pick = (ofKind, version, unclear = []) => lastResultOfKind({ ofKind, unclear }, version)?.id ?? null;

  test('the highest earlier version, not the newest result', () => {
    assert.equal(pick([result('1.10', 'reproducible'), result('1.9', 'not_reproducible')], 'v1.11'), '1.10 reproducible');
  });

  test('the newest result of that version', () => {
    assert.equal(pick([result('1.0', 'not_reproducible'), result('1.0', 'reproducible')], '1.1'), '1.0 reproducible');
  });

  test('an ftbfs is passed over, so a script that stays broken keeps alerting', () => {
    assert.equal(pick([result('1.0', 'reproducible'), result('1.1', 'ftbfs')], '1.2'), '1.0 reproducible');
    assert.equal(pick([result('1.1', 'ftbfs')], '1.2'), null);
  });

  test('none for an old version built later', () => {
    assert.equal(pick([result('1.0', 'reproducible'), result('2.0', 'reproducible')], '1.1'), null);
    assert.equal(pick([result('1.0', 'reproducible'), result('1.1', 'ftbfs')], '1.1'), null);
  });

  test('none when a newer result has an unclear kind, one that is older does not count', () => {
    const ofKind = [result('1.0', 'not_reproducible')];
    assert.equal(pick(ofKind, '1.2', [result('1.1', 'reproducible')]), null);
    assert.equal(pick(ofKind, '1.2', [result('0.9', 'reproducible')]), '1.0 not_reproducible');
    assert.equal(pick(ofKind, '1.2', [result('1.1', 'ftbfs')]), '1.0 not_reproducible');
  });

  test('none when two files of that version have different results', () => {
    assert.equal(pick([result('1.0', 'reproducible'), result('1.0', 'not_reproducible', { hash: hash(2) })], '1.1'), null);
  });

  test('none without a file or for a version that is no number', () => {
    assert.equal(lastResultOfKind(undefined, '1.0'), null);
    assert.equal(pick([result('1.0', 'reproducible')], 'nightly'), null);
  });
});

describe('alertFileFor', () => {
  test('an unclear file is compared with the result whose script ran', async () => {
    const file = fileOf('bitcoin.safe', 'linux', files('Bitcoin-Safe-2.5.0-x86_64.flatpak'));
    assert.deepEqual([file.fileKind, file.ofKind, file.unclear], [null, [], []]);
    const script = event('fe674476');
    assert.deepEqual(await alertRows({ scriptVerification: script, file, appId: 'bitcoin.safe', platform: 'linux', version: '2.5.0', verdict: 'ftbfs' }),
      [{ fileName: 'Bitcoin-Safe-2.5.0-x86_64.flatpak', fileKind: null, baseVerificationId: script.id, scriptVerificationId: script.id }]);
  });

  test('split APKs go by their base.apk, whichever other files are registered', () => {
    const entries = [{ hash: hash(1), fileName: 'split_config.en.apk' }, { hash: hash(9), fileName: 'base.apk' }];
    assert.equal(fileOf('io.runonflux.sspkey', 'android', entries).fileKey, hash(9));
  });

  // A release ABS found itself has no registered file, only its build.
  const ofBuild = (appId, platform, architecture, type) =>
    alertFileFor({ verifications: results, appInfo, appId, platform, build: { architecture, type }, registered: registeredFiles(assets) });

  test('a build without a registered file is compared with its own board', () => {
    const file = ofBuild('arcbtc.lnbits.hww', 'hardware', 'lilygo_tdisplay', 'bin');
    assert.deepEqual([file.fileName, file.fileKey, file.fileKind], [null, '', 'lilygo_tdisplay / bin']);
    assert.equal(lastResultOfKind(file, '0.8.4')?.id, event('298b867e').id);
  });

  test('a build whose pattern is shared is named, but compared with the result whose script ran (Keystone 3 Pro)', () => {
    const own = { ...event('298b867e'), content: JSON.stringify({ description: 'Automatic verification by WalletScrutiny Build Server arm / cypherpunk' }) };
    own.tags = own.tags.map(([name, value]) => (name === 'i' ? [name, 'keystone3.pro'] : [name, value]));
    const file = alertFileFor({ verifications: [own], appInfo, appId: 'keystone3.pro', platform: 'hardware', build: { architecture: 'arm', type: 'cypherpunk' }, registered: new Map() });
    assert.equal(file.fileKind, 'arm / cypherpunk');
    assert.deepEqual(file.ofKind, []);
    assert.equal(lastResultOfKind(file, '9.0.0'), null);
  });

  test('a build without architecture and type is unclear', () => {
    assert.equal(ofBuild('arcbtc.lnbits.hww', 'hardware', null, null).fileKind, null);
  });

  test('survives JSON, as in pending_uploads', () => {
    const file = fileOf('wasabi', 'windows', files('Wasabi-2.8.6-win-x64.zip'));
    assert.deepEqual(JSON.parse(JSON.stringify(file)), file);
  });

  test('an error gives null', () => {
    assert.equal(fileOf('wasabi', 'windows', files('Wasabi-2.8.6.msi'), [{ id: 'broken' , tags: [['i', 'wasabi'], ['platform', 'windows'], ['status', 'reproducible'], ['x']], get content() { return '{}'; } }, null]), null);
  });
});
