import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

import { compareEntitlements, readEntitlements } from '../entitlements.mjs';
import { fixtureEntitlementsFile, hasPython, makeStoreCopy, makeZip, removeTempDirs, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

const MAKE_BUNDLES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'make_bundles.py');

const TEAM = 'ABCDE12345';
const APPLE = {
  'application-identifier': `${TEAM}.com.example.wallet`,
  'com.apple.developer.team-identifier': TEAM,
  'get-task-allow': false,
  'beta-reports-active': true
};
const store = (bundles, problems = []) => ({ bundles, problems, declared: [] });
const app = (entitlements, extra = {}) => ({ path: 'Wallet.app', bundle_id: 'com.example.wallet', entitlements, ...extra });
const rebuilt = declared => ({ bundles: [], problems: [], declared });
const declared = (entitlements, name = 'Wallet.app') => ({ name, entitlements });

describe('compareEntitlements', () => {
  test('a store copy granted what the source declares, filled in, plus Apple\'s keys, is reproducible', () => {
    const result = compareEntitlements({
      store: store([app({ ...APPLE, 'keychain-access-groups': [`${TEAM}.com.example.wallet`], 'aps-environment': 'production' })]),
      rebuilt: rebuilt([declared({
        'keychain-access-groups': ['$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)'],
        'aps-environment': 'development',
        'com.apple.security.app-sandbox': true
      })])
    });
    assert.equal(result.outcome, 'reproducible');
    assert.match(result.reason, /declared by the source or added by Apple's signing \(1 bundle\)/);
    // A key Apple dropped is no power the store copy has: listed, not a difference.
    assert.deepEqual(result.onlyDeclared, ['Wallet.app: com.apple.security.app-sandbox']);
  });

  test('a power the source does not declare, or another value, is not reproducible', () => {
    const source = declared({ 'keychain-access-groups': ['$(AppIdentifierPrefix)com.example.wallet'] });
    const extra = compareEntitlements({
      store: store([app({ ...APPLE, 'keychain-access-groups': [`${TEAM}.com.example.wallet`], 'com.apple.security.application-groups': ['group.other'] })]),
      rebuilt: rebuilt([source])
    });
    assert.equal(extra.outcome, 'not_reproducible');
    assert.deepEqual(extra.differing, ['Wallet.app: com.apple.security.application-groups']);

    const other = compareEntitlements({
      store: store([app({ ...APPLE, 'keychain-access-groups': [`${TEAM}.com.example.wallet`, `${TEAM}.com.example.shared`] })]),
      rebuilt: rebuilt([source])
    });
    assert.equal(other.outcome, 'not_reproducible');
    assert.deepEqual(other.differing, ['Wallet.app: keychain-access-groups']);
  });

  test('Apple\'s keys only pass with the values its signing gives them', () => {
    for (const [key, value] of [
      ['get-task-allow', true],
      ['application-identifier', `${TEAM}.com.example.other`],
      ['com.apple.developer.team-identifier', 'ZZZZZ99999'],
      ['beta-reports-active', false]
    ]) {
      const result = compareEntitlements({ store: store([app({ ...APPLE, [key]: value })]), rebuilt: rebuilt([declared({})]) });
      if (key === 'com.apple.developer.team-identifier') {
        // The team is read from this key: another one makes every other check
        // fail instead.
        assert.notEqual(result.outcome, 'reproducible', key);
      } else {
        assert.equal(result.outcome, 'not_reproducible', key);
        assert.deepEqual(result.differing, [`Wallet.app: ${key}`], key);
      }
    }
  });

  test('only the known App Store rewrites of a value pass', () => {
    const run = (declaredValue, signedValue) => compareEntitlements({
      store: store([app({ ...APPLE, 'aps-environment': signedValue })]),
      rebuilt: rebuilt([declared({ 'aps-environment': declaredValue })])
    }).outcome;
    assert.equal(run('development', 'production'), 'reproducible');
    assert.equal(run('production', 'development'), 'not_reproducible');
    assert.equal(run('development', 'staging'), 'not_reproducible');
  });

  test('values compare by type and order: 1 is not "1", and a reordered list differs', () => {
    const run = (declaredValue, signedValue) => compareEntitlements({
      store: store([app({ ...APPLE, 'com.example.key': signedValue })]),
      rebuilt: rebuilt([declared({ 'com.example.key': declaredValue })])
    }).outcome;
    assert.equal(run({ integer: '1' }, '1'), 'not_reproducible');
    assert.equal(run(['a', 'b'], ['b', 'a']), 'not_reproducible');
    assert.equal(run({ a: 1, b: [true] }, { b: [true], a: 1 }), 'reproducible');
  });

  test('without the source\'s entitlements file nothing is compared: inconclusive', () => {
    const none = compareEntitlements({ store: store([app(APPLE)]), rebuilt: rebuilt([]) });
    assert.equal(none.outcome, 'inconclusive');
    assert.match(none.reason, /left no entitlements file, so the store copy's entitlements were not compared/);

    // An extension without its file, next to an app with one.
    const extension = { path: 'Wallet.app/PlugIns/Widget.appex', bundle_id: 'com.example.wallet.widget', entitlements: { ...APPLE, 'application-identifier': `${TEAM}.com.example.wallet.widget` } };
    const partly = compareEntitlements({ store: store([extension, app(APPLE)]), rebuilt: rebuilt([declared({})]) });
    assert.equal(partly.outcome, 'inconclusive');
    assert.deepEqual(partly.undeclared, ['Wallet.app/PlugIns/Widget.appex']);
    // With it, the extension's own bundle id fills in its variables.
    const whole = compareEntitlements({ store: store([extension, app(APPLE)]), rebuilt: rebuilt([declared({}), declared({}, 'Widget.appex')]) });
    assert.equal(whole.outcome, 'reproducible');
    assert.match(whole.reason, /\(2 bundles\)/);
  });

  test('a store copy without any entitlements names no team: inconclusive', () => {
    assert.equal(compareEntitlements({ store: store([app(null)]), rebuilt: rebuilt([]) }).outcome, 'inconclusive');
  });

  test('an unknown variable, an unreadable file or store copy is inconclusive, but a difference still wins', () => {
    const unknown = compareEntitlements({ store: store([app(APPLE)]), rebuilt: rebuilt([declared({ 'keychain-access-groups': ['$(SOME_SETTING).x'] })]) });
    assert.equal(unknown.outcome, 'inconclusive');
    assert.deepEqual(unknown.unreadable, ['Wallet.app.entitlements: unknown variables SOME_SETTING']);

    const broken = compareEntitlements({ store: store([app(APPLE)]), rebuilt: rebuilt([{ name: 'Wallet.app', error: 'the file is not a property list' }]) });
    assert.equal(broken.outcome, 'inconclusive');

    const unread = compareEntitlements({ store: store([app(APPLE)], ['Wallet.app: not a 64-bit Mach-O']), rebuilt: rebuilt([declared({})]) });
    assert.equal(unread.outcome, 'inconclusive');
    assert.deepEqual(unread.unreadable, ['store copy: Wallet.app: not a 64-bit Mach-O']);

    const both = compareEntitlements({
      store: store([app({ ...APPLE, 'com.example.power': true })], ['Other.appex: not a 64-bit Mach-O']),
      rebuilt: rebuilt([declared({})])
    });
    assert.equal(both.outcome, 'not_reproducible');
  });

  test('a key named like an object\'s own property is no key of Apple\'s', () => {
    const result = compareEntitlements({ store: store([app({ ...APPLE, constructor: true, toString: 'x' })]), rebuilt: rebuilt([declared({ toString: 'y' })]) });
    assert.equal(result.outcome, 'not_reproducible');
    assert.deepEqual(result.differing, ['Wallet.app: constructor', 'Wallet.app: toString']);
  });

  test('a variable with a modifier is not filled in: inconclusive, not a difference', () => {
    const result = compareEntitlements({
      store: store([app({ ...APPLE, 'keychain-access-groups': [`${TEAM}.com.example.wallet`] })]),
      rebuilt: rebuilt([declared({ 'keychain-access-groups': ['$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER:lower)'] })])
    });
    assert.equal(result.outcome, 'inconclusive');
    assert.deepEqual(result.unreadable, ['Wallet.app.entitlements: unknown variables PRODUCT_BUNDLE_IDENTIFIER:lower']);
  });

  test('a rebuild whose files could not be read at all is inconclusive', () => {
    const result = compareEntitlements({ store: store([app(APPLE)]), rebuilt: { bundles: [], declared: [], problems: ['the reader wrote too much'] } });
    assert.equal(result.outcome, 'inconclusive');
    assert.deepEqual(result.unreadable, ['rebuild: the reader wrote too much']);
    assert.match(result.reason, /could not be read/);
  });

  test('a store copy that names no team is inconclusive', () => {
    const result = compareEntitlements({ store: store([app({ 'keychain-access-groups': ['x'] })]), rebuilt: rebuilt([declared({ 'keychain-access-groups': ['x'] })]) });
    assert.equal(result.outcome, 'inconclusive');
    assert.deepEqual(result.unreadable, ['store copy: its entitlements name no team']);
  });
});

describe('readEntitlements', { skip: !hasPython && 'needs python3 for the fixture apps and the reader' }, () => {
  test('reads the store copy\'s signed entitlements and the rebuild\'s declared file, which match', async () => {
    const copy = makeStoreCopy();
    const signed = await readEntitlements({ ipa: copy.ipaPath });
    assert.deepEqual(signed.problems, []);
    assert.deepEqual(signed.declared, []);
    assert.equal(signed.bundles.length, 1);
    assert.equal(signed.bundles[0].path, 'Demo.app');
    assert.equal(signed.bundles[0].bundle_id, 'info.example.demo');
    assert.equal(signed.bundles[0].entitlements['get-task-allow'], false);
    assert.deepEqual(signed.bundles[0].entitlements['keychain-access-groups'], ['ABCDE12345.info.example.demo']);

    const source = await readEntitlements({ ipa: copy.rebuilt });
    assert.deepEqual(source.bundles, [{ path: 'Demo.app', bundle_id: 'info.example.demo', entitlements: null }]);
    assert.deepEqual(source.declared.map(entry => entry.name), ['Demo.app']);
    assert.equal(compareEntitlements({ store: signed, rebuilt: source }).outcome, 'reproducible');
  });

  test('catches a power granted in the store copy\'s signature only', async () => {
    const copy = makeStoreCopy({ tamper: 'entitlement' });
    const result = compareEntitlements({ store: await readEntitlements({ ipa: copy.ipaPath }), rebuilt: await readEntitlements({ ipa: copy.rebuilt }) });
    assert.equal(result.outcome, 'not_reproducible');
    assert.deepEqual(result.differing, ['Demo.app: com.apple.security.application-groups']);
  });

  test('reads apps, extensions and XPC services at any depth, not frameworks, and says what it cannot read', async () => {
    const ipa = path.join(tempDir('bundles'), 'bundles.ipa');
    const made = spawnSync('python3', ['-B', MAKE_BUNDLES, ipa], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const read = await readEntitlements({ ipa });
    assert.deepEqual(read.bundles.map(bundle => [bundle.path, bundle.bundle_id]), [
      ['Wallet.app', 'com.example.wallet'],
      ['Wallet.app/PlugIns/Widget.appex', 'com.example.wallet.widget']
    ]);
    assert.equal(read.bundles[1].entitlements['application-identifier'], 'ABCDE12345.com.example.wallet.widget');
    assert.deepEqual(read.problems, [
      'Wallet.app/Extensions/Der.appex: the signature holds its entitlements in DER form only, which is not read here',
      'Wallet.app/Watch/Watch.app: the slices of the universal executable carry different entitlements'
    ]);
    // Read as the rebuild, its executables are left alone.
    assert.deepEqual(await readEntitlements({ ipa, declaredOnly: true }), { bundles: [], declared: [], problems: [] });
  });

  test('refuses a source file that nests too deep or expands to too many values, and goes on', async () => {
    const binary = spawnSync('python3', ['-c', [
      'import plistlib, sys',
      'a = []',
      'for _ in range(30):',
      '    a = [a, a]',
      'sys.stdout.buffer.write(plistlib.dumps({"k": a}, fmt=plistlib.FMT_BINARY))'
    ].join('\n')]);
    assert.equal(binary.status, 0);
    assert.ok(binary.stdout.length < 2000, `${binary.stdout.length} bytes`);
    const deep = `<?xml version="1.0"?><plist version="1.0"><dict><key>k</key>${'<array>'.repeat(5000)}${'</array>'.repeat(5000)}</dict></plist>`;
    const ipa = makeZip(path.join(tempDir('hostile'), 'x.ipa'), {
      'Entitlements/Shared.app.entitlements': binary.stdout,
      'Entitlements/Deep.app.entitlements': deep,
      'Entitlements/Fine.app.entitlements': fixtureEntitlementsFile()
    });
    const started = Date.now();
    const read = await readEntitlements({ ipa, declaredOnly: true });
    assert.ok(Date.now() - started < 10000);
    const byName = Object.fromEntries(read.declared.map(entry => [entry.name, entry]));
    assert.match(byName['Shared.app'].error, /more than 100000 values/);
    assert.match(byName['Deep.app'].error, /nested more than 32 deep|not a property list/);
    assert.ok(byName['Fine.app'].entitlements);
  });

  test('writes plist types JSON lacks so that they stay apart, and reports what it cannot read', async () => {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>n</key><integer>1</integer><key>s</key><string>1</string><key>d</key><data>AAE=</data><key>b</key><true/>
</dict></plist>`;
    const ipa = makeZip(path.join(tempDir('ent'), 'x.ipa'), {
      'Payload/X.app/Info.plist': '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>X</string></dict></plist>',
      'Payload/X.app/X': 'not a Mach-O at all, but long enough to be read as one',
      'Entitlements/X.app.entitlements': plist,
      'Entitlements/Y.app.entitlements': 'not a plist',
      'Entitlements/<!ENTITY>.entitlements': '<?xml version="1.0"?><!DOCTYPE plist [<!ENTITY a "aaaa">]><plist version="1.0"><dict><key>k</key><string>&a;</string></dict></plist>',
      'Entitlements/notes.txt': fixtureEntitlementsFile()
    });
    const read = await readEntitlements({ ipa });
    assert.deepEqual(read.bundles, []);
    assert.equal(read.problems.length, 1);
    assert.match(read.problems[0], /^X\.app: not a 64-bit Mach-O$/);
    const byName = Object.fromEntries(read.declared.map(entry => [entry.name, entry]));
    assert.deepEqual(byName['X.app'].entitlements, { n: { integer: '1' }, s: '1', d: { data: 'AAE=' }, b: true });
    assert.match(byName['Y.app'].error, /not a property list/);
    assert.match(byName['<!ENTITY>'].error, /not a property list/);
    assert.match(byName['notes.txt'].error, /not a file named <bundle>\.entitlements/);
  });
});
