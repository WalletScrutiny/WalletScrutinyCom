import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { generateSecretKey, getPublicKey, nip19, verifyEvent } from 'nostr-tools';

import {
  isRegression,
  recordRegression,
  deliverRegressionAlerts,
  alertIfRegression,
  retryPendingRegressionAlerts,
  postToBuzz,
  ensureAlertProfile,
  publishAlertProfile,
  regressionAlertText,
  recordSkippedSigner,
  deliverSkippedSignerAlerts,
  alertSkippedSigner,
  skippedSignerAlertText,
  alertBuildUserStuck,
  alertBuildUserCleared,
  recordOutage,
  deliverOutageAlerts,
  alertOutage,
  outageAlertText,
  recordNoVerdict,
  deliverNoVerdictAlerts,
  alertNoVerdict,
  noVerdictAlertText,
  ensureNoVerdictAlertsTable,
  ensureRegressionAlertsTable,
  recordFailedBuild,
  deliverFailedBuildAlerts,
  alertFailedBuild,
  failedBuildAlertText,
  FAILED_BUILD_ALERT_TAIL_CHARS,
  ensureFailedBuildAlertsTable,
  createRelayIncompleteWatch,
  failingSinceAlert,
  alertManyWaiting
} from '../regression-alert.mjs';
import { SKIPPED_SIGNER_ALERT_APP_IDS } from '../config/config.mjs';

function base(status = 'reproducible', version = '1.0.0') {
  return { id: 'base-id', tags: [['status', status], ['version', version]] };
}

function row(overrides = {}) {
  return {
    appId: 'com.example',
    version: '2.0.0',
    platform: 'linux',
    verdict: 'ftbfs',
    baseVersion: '1.0.0',
    baseVerificationId: 'base-id',
    verificationEventId: 'new-id',
    buildScriptEventId: 'script-id',
    ...overrides
  };
}

function pendingCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM regression_alerts WHERE notifiedAt IS NULL').get().n;
}

describe('isRegression', () => {
  test('a newer version that fails after a reproducible one', () => {
    assert.equal(isRegression(base(), '2.0.0', 'ftbfs'), true);
    assert.equal(isRegression(base(), 'v1.0.1', 'not_reproducible'), true);
  });

  test('a reproducible result is not a regression', () => {
    assert.equal(isRegression(base(), '2.0.0', 'reproducible'), false);
  });

  test('the base must be reproducible', () => {
    assert.equal(isRegression(base('ftbfs'), '2.0.0', 'ftbfs'), false);
  });

  test('a not_reproducible base alerts only on ftbfs', () => {
    assert.equal(isRegression(base('not_reproducible'), '2.0.0', 'ftbfs'), true);
    assert.equal(isRegression(base('not_reproducible'), '2.0.0', 'not_reproducible'), false);
    assert.equal(isRegression(base('not_reproducible'), '2.0.0', 'reproducible'), false);
  });

  test('a not_reproducible base skips an older version', () => {
    assert.equal(isRegression(base('not_reproducible', '6.32.0'), '6.30.0', 'ftbfs'), false);
  });

  test('a version that is newer only in its fourth number counts', () => {
    assert.equal(isRegression(base('reproducible', '3.23.0.3'), '3.23.0.4', 'ftbfs'), true);
    assert.equal(isRegression(base('reproducible', '3.23.0.4'), '3.23.0.3', 'ftbfs'), false);
  });

  test('a final release counts as newer than its test version', () => {
    assert.equal(isRegression(base('reproducible', '13.2.6-rc1'), '13.2.6', 'ftbfs'), true);
    assert.equal(isRegression(base('reproducible', '13.2.6'), '13.2.6-rc1', 'ftbfs'), false);
  });

  test('an older, equal or unparseable version is skipped', () => {
    assert.equal(isRegression(base('reproducible', '2.0.0'), '1.9.9', 'ftbfs'), false);
    assert.equal(isRegression(base('reproducible', 'v2.0.0'), '2.0.0', 'ftbfs'), false);
    assert.equal(isRegression(base('reproducible', 'latest'), '2.0.0', 'ftbfs'), false);
  });
});

describe('recordRegression', () => {
  test('one row per file of a version', () => {
    const db = new Database(':memory:');
    assert.equal(recordRegression(db, row({ fileKey: 'deb' })), true);
    assert.equal(recordRegression(db, row({ fileKey: 'deb', verdict: 'not_reproducible' })), false);
    assert.equal(recordRegression(db, row({ fileKey: 'msi', platform: 'windows' })), true);
    assert.equal(recordRegression(db, row({ fileKey: 'deb', version: '2.0.1' })), true);
    assert.equal(pendingCount(db), 3);
  });

  test('a table from before #1082 keeps its rows, sent and pending', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE regression_alerts (
        appId TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL, verdict TEXT NOT NULL,
        baseVersion TEXT NOT NULL, baseVerificationId TEXT NOT NULL, verificationEventId TEXT, buildScriptEventId TEXT,
        createdAt TEXT DEFAULT (datetime('now')), notifiedAt TEXT, PRIMARY KEY (appId, version)
      );
      INSERT INTO regression_alerts VALUES ('a', '1', 'linux', 'ftbfs', '0.9', 'base', 'new', 'script', '2026-12-01 00:00:00', '2026-12-01 00:01:00');
      INSERT INTO regression_alerts VALUES ('b', '2', 'linux', 'ftbfs', '1.9', 'base', 'new', 'script', '2026-12-02 00:00:00', NULL);
    `);
    ensureRegressionAlertsTable(db);
    ensureRegressionAlertsTable(db);
    assert.deepEqual(db.prepare('SELECT appId, fileKey, baseVerificationId, scriptVerificationId, createdAt, notifiedAt FROM regression_alerts ORDER BY appId').all(), [
      { appId: 'a', fileKey: '', baseVerificationId: 'base', scriptVerificationId: 'base', createdAt: '2026-12-01 00:00:00', notifiedAt: '2026-12-01 00:01:00' },
      { appId: 'b', fileKey: '', baseVerificationId: 'base', scriptVerificationId: 'base', createdAt: '2026-12-02 00:00:00', notifiedAt: null }
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'regression_alerts_per_version'").get().n, 0);
    assert.equal(recordRegression(db, row({ appId: 'a', version: '1', fileKey: 'deb' })), true);
  });

  test('after a rollback the version before #1082 still records an alert', () => {
    const db = new Database(':memory:');
    ensureRegressionAlertsTable(db);
    const { changes } = db.prepare(`
      INSERT OR IGNORE INTO regression_alerts
        (appId, version, platform, verdict, baseVersion, baseVerificationId, verificationEventId, buildScriptEventId)
      VALUES ('a', '1', 'linux', 'ftbfs', '0.9', 'base', 'new', 'script')
    `).run();
    assert.equal(changes, 1);
    assert.equal(pendingCount(db), 1);
  });
});

describe('deliverRegressionAlerts', () => {
  test('one message lists every pending regression and marks them sent', async () => {
    const db = new Database(':memory:');
    recordRegression(db, row());
    recordRegression(db, row({ appId: 'org.other', version: '3.1' }));
    const sent = [];
    assert.equal(await deliverRegressionAlerts(db, { send: async text => sent.push(text), mentionName: 'Carol' }), 2);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[regression\] @Carol ABS regression alert: 2 apps regressed\./);
    assert.match(sent[0], /com\.example 2\.0\.0 \(linux\): ftbfs, base 1\.0\.0/);
    assert.match(sent[0], /org\.other 3\.1/);
    assert.equal(pendingCount(db), 0);
    assert.equal(await deliverRegressionAlerts(db, { send: async () => assert.fail('nothing pending') }), 0);
  });

  test('files of one app share a message that names each of them', async () => {
    const db = new Database(':memory:');
    const hash = 'ab'.repeat(32);
    recordRegression(db, row({ fileKey: 'f1', fileName: 'App-2.0.0.deb', fileKind: 'x86_64-linux / deb', baseIsSameKind: 1, scriptVerificationId: 'other-id' }));
    recordRegression(db, row({ fileKey: hash, fileName: 'see @Leo at https://example.com' }));
    const sent = [];
    assert.equal(await deliverRegressionAlerts(db, { send: async text => sent.push(text), mentionName: 'Carol' }), 2);
    assert.deepEqual(sent[0].split('\n'), [
      '🚨 [regression] @Carol ABS regression alert: an app regressed (2 files).',
      '',
      '- com.example 2.0.0 (linux, x86_64-linux / deb): ftbfs, base 1.0.0',
      '  file App-2.0.0.deb',
      '  verification new-id, compared with base-id, script from other-id',
      '- com.example 2.0.0 (linux): ftbfs, base 1.0.0',
      `  file with SHA-256 ${hash}`,
      '  verification new-id, compared with base-id (can be another file of the app), script from unknown'
    ]);
    assert.equal(pendingCount(db), 0);
  });

  test('a failed send leaves the rows pending', async () => {
    const db = new Database(':memory:');
    recordRegression(db, row());
    await assert.rejects(deliverRegressionAlerts(db, { send: async () => { throw new Error('down'); } }));
    assert.equal(pendingCount(db), 1);
  });
});

describe('alertIfRegression', () => {
  const input = { scriptVerification: base(), appId: 'com.example', version: '2.0.0', platform: 'linux', verdict: 'ftbfs', verificationEventId: 'new-id', buildScriptEventId: 'script-id' };

  test('does nothing while the flag is off', async () => {
    const db = new Database(':memory:');
    await alertIfRegression(db, input, { enabled: false, deliver: async () => assert.fail('must not send') });
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'regression_alerts'").get(), undefined);
  });

  test('skips apps outside the alert list', async () => {
    const db = new Database(':memory:');
    await alertIfRegression(db, input, { enabled: true, appIds: ['org.other'], deliver: async () => assert.fail('not in the list') });
    await alertIfRegression(db, input, { enabled: true, appIds: [], deliver: async () => 1 });
    assert.equal(pendingCount(db), 1);
  });

  test('sends a new regression of a file once', async () => {
    const db = new Database(':memory:');
    let calls = 0;
    const deliver = async () => { calls++; return 1; };
    await alertIfRegression(db, { ...input, hashes: ['f1'] }, { enabled: true, appIds: [], deliver });
    await alertIfRegression(db, { ...input, hashes: ['f1'], verdict: 'not_reproducible' }, { enabled: true, appIds: [], deliver });
    assert.equal(calls, 1);
  });

  test('a desktop app with several file types alerts once per file', async () => {
    // ABS publishes one verdict per file type of a desktop release.
    const db = new Database(':memory:');
    let calls = 0;
    const deliver = async () => { calls++; return 1; };
    const desktop = { scriptVerification: base('reproducible', 'v2.4.0'), appId: 'bitcoin.safe', version: 'v2.4.1', verificationEventId: 'new-id', buildScriptEventId: 'script-id' };
    await alertIfRegression(db, { ...desktop, platform: 'linux', hashes: ['deb'], verdict: 'reproducible' }, { enabled: true, deliver });
    assert.equal(calls, 0);
    await alertIfRegression(db, { ...desktop, platform: 'linux', hashes: ['appimage'], verdict: 'ftbfs' }, { enabled: true, deliver });
    await alertIfRegression(db, { ...desktop, platform: 'windows', hashes: ['setup'], verdict: 'not_reproducible' }, { enabled: true, deliver });
    await alertIfRegression(db, { ...desktop, platform: 'windows', hashes: ['setup'], verdict: 'ftbfs' }, { enabled: true, deliver });
    assert.equal(calls, 2);
    assert.deepEqual(db.prepare('SELECT version, platform, fileKey, verdict, baseVersion FROM regression_alerts ORDER BY fileKey').all(), [
      { version: 'v2.4.1', platform: 'linux', fileKey: 'appimage', verdict: 'ftbfs', baseVersion: '2.4.0' },
      { version: 'v2.4.1', platform: 'windows', fileKey: 'setup', verdict: 'not_reproducible', baseVersion: '2.4.0' }
    ]);
    await alertIfRegression(db, { ...desktop, version: 'v2.4.2', platform: 'windows', hashes: ['setup2'], verdict: 'ftbfs' }, { enabled: true, deliver });
    assert.equal(calls, 3);
  });

  test('the configured list alerts every app', async () => {
    const db = new Database(':memory:');
    await alertIfRegression(db, { ...input, appId: 'org.never.listed' }, { enabled: true, deliver: async () => 1 });
    assert.equal(pendingCount(db), 1);
  });

  test('a not_reproducible base alerts on ftbfs only, for any app by default (Swiss Bitcoin Pay 3.0.1)', async () => {
    // Script v0.2.2 was verified not_reproducible on 2.7.2; ABS then published 3.0.1 ftbfs.
    const db = new Database(':memory:');
    let calls = 0;
    const deliver = async () => { calls++; return 1; };
    const sbp = { scriptVerification: base('not_reproducible', '2.7.2'), appId: 'ch.swissbitcoinpay.checkout', platform: 'android', verificationEventId: 'new-id', buildScriptEventId: 'script-id' };
    await alertIfRegression(db, { ...sbp, version: '2.7.6', verdict: 'not_reproducible' }, { enabled: true, deliver });
    assert.equal(calls, 0);
    await alertIfRegression(db, { ...sbp, version: '3.0.1', verdict: 'ftbfs' }, { enabled: true, deliver });
    assert.equal(calls, 1);
    assert.deepEqual(db.prepare('SELECT appId, version, verdict, baseVersion FROM regression_alerts').all(),
      [{ appId: 'ch.swissbitcoinpay.checkout', version: '3.0.1', verdict: 'ftbfs', baseVersion: '2.7.2' }]);
  });

  test('a delivery error is swallowed and retried next cycle', async () => {
    const db = new Database(':memory:');
    await alertIfRegression(db, input, { enabled: true, appIds: [], deliver: async () => { throw new Error('timeout'); } });
    assert.equal(pendingCount(db), 1);
    await retryPendingRegressionAlerts(db, { enabled: true, deliver: d => deliverRegressionAlerts(d, { send: async () => {} }) });
    assert.equal(pendingCount(db), 0);
  });

  test('the retry is quiet with nothing pending or the flag off', async () => {
    const db = new Database(':memory:');
    await retryPendingRegressionAlerts(db, { enabled: true, deliver: async () => assert.fail('nothing pending') });
    recordRegression(db, row());
    await retryPendingRegressionAlerts(db, { enabled: false, deliver: async () => assert.fail('flag off') });
  });
});

describe('postToBuzz', () => {
  test('posts a signed kind 9 with a NIP-98 header to /events', async () => {
    const sk = generateSecretKey();
    let request;
    const fetchImpl = async (url, opts) => { request = { url, opts }; return { ok: true }; };
    const id = await postToBuzz('hello', { secret: nip19.nsecEncode(sk), relayUrl: 'https://relay.example/', channelId: 'chan', mentionPubkey: 'ab'.repeat(32), fetchImpl });

    assert.equal(request.url, 'https://relay.example/events');
    const message = JSON.parse(request.opts.body);
    assert.equal(message.id, id);
    assert.equal(message.kind, 9);
    assert.equal(message.pubkey, getPublicKey(sk));
    assert.deepEqual(message.tags, [['h', 'chan'], ['p', 'ab'.repeat(32)]]);
    assert.equal(verifyEvent(message), true);

    const auth = JSON.parse(Buffer.from(request.opts.headers.Authorization.replace(/^Nostr /, ''), 'base64').toString());
    assert.equal(auth.kind, 27235);
    assert.equal(verifyEvent(auth), true);
    const tag = name => auth.tags.find(t => t[0] === name)?.[1];
    assert.equal(tag('u'), 'https://relay.example/events');
    assert.equal(tag('method'), 'POST');
    assert.equal(tag('payload'), createHash('sha256').update(request.opts.body).digest('hex'));
  });

  test('accepts a hex key and reports a rejected post', async () => {
    const hex = Buffer.from(generateSecretKey()).toString('hex');
    const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'not a member' });
    await assert.rejects(postToBuzz('x', { secret: hex, fetchImpl }), /HTTP 403 not a member/);
  });
});

describe('ensureAlertProfile', () => {
  const profile = { name: 'WS Alerts', about: 'Automated alerts.' };

  // A fake relay: answers /query with `stored` and records every request.
  function relay(stored) {
    const requests = [];
    const fetchImpl = async (url, opts) => {
      requests.push({ url, body: JSON.parse(opts.body), auth: JSON.parse(Buffer.from(opts.headers.Authorization.replace(/^Nostr /, ''), 'base64').toString()) });
      return { ok: true, json: async () => (url.endsWith('/query') ? stored : {}) };
    };
    return { requests, fetchImpl };
  }

  function kind0(sk, content, createdAt = 1000) {
    return { kind: 0, pubkey: getPublicKey(sk), created_at: createdAt, tags: [], content: JSON.stringify(content) };
  }

  test('publishes a signed kind 0 when the relay has none', async () => {
    const sk = generateSecretKey();
    const { requests, fetchImpl } = relay([]);
    assert.equal(await ensureAlertProfile({ secret: nip19.nsecEncode(sk), profile, relayUrl: 'https://relay.example/', fetchImpl }), 'published');

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'https://relay.example/query');
    assert.deepEqual(requests[0].body, [{ kinds: [0], authors: [getPublicKey(sk)], limit: 1 }]);
    assert.equal(requests[1].url, 'https://relay.example/events');
    const event = requests[1].body;
    assert.equal(event.kind, 0);
    assert.equal(event.pubkey, getPublicKey(sk));
    assert.equal(verifyEvent(event), true);
    assert.deepEqual(JSON.parse(event.content), { name: 'WS Alerts', display_name: 'WS Alerts', about: 'Automated alerts.' });
    for (const r of requests) {
      assert.equal(verifyEvent(r.auth), true);
      assert.equal(r.auth.pubkey, getPublicKey(sk));
      assert.equal(r.auth.tags.find(t => t[0] === 'u')[1], r.url);
    }
  });

  test('publishes nothing when the stored profile already matches', async () => {
    const sk = generateSecretKey();
    const { requests, fetchImpl } = relay([kind0(sk, { name: 'WS Alerts', display_name: 'WS Alerts', about: 'Automated alerts.', picture: 'https://x/p.png' })]);
    assert.equal(await ensureAlertProfile({ secret: Buffer.from(sk).toString('hex'), profile, fetchImpl }), 'unchanged');
    assert.deepEqual(requests.map(r => r.url.replace(/^.*\//, '')), ['query']);
  });

  test('replaces a differing profile, keeps its other fields and is newer than it', async () => {
    const sk = generateSecretKey();
    const future = Math.floor(Date.now() / 1000) + 3600;
    const { requests, fetchImpl } = relay([
      kind0(sk, { name: 'old', about: 'Automated alerts.', picture: 'https://x/p.png' }, future),
      kind0(generateSecretKey(), { name: 'someone else' }, future + 5)
    ]);
    assert.equal(await ensureAlertProfile({ secret: nip19.nsecEncode(sk), profile, fetchImpl }), 'published');
    const event = requests[1].body;
    assert.deepEqual(JSON.parse(event.content), { name: 'WS Alerts', display_name: 'WS Alerts', about: 'Automated alerts.', picture: 'https://x/p.png' });
    assert.equal(event.created_at, future + 1);
  });

  test('a stored profile that is not JSON is replaced', async () => {
    const sk = generateSecretKey();
    const { requests, fetchImpl } = relay([{ kind: 0, pubkey: getPublicKey(sk), created_at: 1, tags: [], content: 'not json' }]);
    assert.equal(await ensureAlertProfile({ secret: nip19.nsecEncode(sk), profile, fetchImpl }), 'published');
    assert.deepEqual(JSON.parse(requests[1].body.content), { name: 'WS Alerts', display_name: 'WS Alerts', about: 'Automated alerts.' });
  });

  test('a rejected query publishes nothing and throws', async () => {
    const sk = generateSecretKey();
    let calls = 0;
    const fetchImpl = async () => { calls++; return { ok: false, status: 403, text: async () => 'relay_membership_required' }; };
    await assert.rejects(ensureAlertProfile({ secret: nip19.nsecEncode(sk), profile, fetchImpl }), /HTTP 403 relay_membership_required/);
    assert.equal(calls, 1);
  });
});

test('a mistyped nsec never appears in an error, for alerts and the profile', async () => {
  const nsec = nip19.nsecEncode(generateSecretKey());
  const typo = nsec.slice(0, 20) + (nsec[20] === 'q' ? 'p' : 'q') + nsec.slice(21);
  const fetchImpl = async () => assert.fail('nothing is sent with a bad key');
  for (const run of [() => postToBuzz('x', { secret: typo, fetchImpl }), () => ensureAlertProfile({ secret: typo, fetchImpl })]) {
    await assert.rejects(run, error => {
      assert.equal(error.message, 'alert key is not a valid nsec');
      return true;
    });
  }
});

describe('publishAlertProfile', () => {
  test('returns the outcome, swallows errors, and does nothing with the flag off', async () => {
    assert.equal(await publishAlertProfile({ enabled: true, ensure: async () => 'published' }), 'published');
    assert.equal(await publishAlertProfile({ enabled: true, ensure: async () => { throw new Error('down'); } }), null);
    assert.equal(await publishAlertProfile({ enabled: false, ensure: async () => assert.fail('flag off') }), null);
  });
});

test('regressionAlertText: singular wording for one app', () => {
  assert.match(regressionAlertText([row()], 'Carol'), /^🚨 \[regression\] @Carol ABS regression alert: an app regressed\./);
});

describe('skipped signer alerts', () => {
  const FDROID = 'b00b7be227901e1a673c365fee4f8da59d45d07ba459fc14367b8c51818404d9';
  const input = {
    appId: 'com.example',
    version: '2.0.0',
    platform: 'android',
    signer: FDROID,
    assetEventId: 'asset-id',
    fileHash: 'f'.repeat(64),
    scripts: new Map([['example', new Set(['c1899493'])]])
  };
  const skippedPending = db => db.prepare('SELECT COUNT(*) AS n FROM skipped_signer_alerts WHERE notifiedAt IS NULL').get().n;

  test('one row per app and signer, whatever the version', () => {
    const db = new Database(':memory:');
    const r = { appId: 'com.example', signer: FDROID, version: '2.0.0', platform: 'android', scripts: 'example (c1899493)' };
    assert.equal(recordSkippedSigner(db, r), true);
    assert.equal(recordSkippedSigner(db, { ...r, version: '2.1.0' }), false);
    assert.equal(recordSkippedSigner(db, { ...r, signer: 'a'.repeat(64) }), true);
  });

  test('the message is labelled and lists signer, asset and dropped scripts', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertSkippedSigner(db, input, { enabled: true, appIds: [], deliver: d => deliverSkippedSignerAlerts(d, { send: async t => sent.push(t), mentionName: 'Carol' }) });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[skipped signer\] @Carol ABS skipped an APK on a signer no script was verified on\./);
    assert.ok(sent[0].includes(`com.example 2.0.0 (android): signer ${FDROID}`));
    assert.ok(sent[0].includes(`asset asset-id, file ${'f'.repeat(64)}`));
    assert.ok(sent[0].includes('scripts not tried: example (c1899493)'));
    assert.equal(skippedPending(db), 0);
    assert.match(skippedSignerAlertText([{ ...input, scripts: 'x' }, { ...input, scripts: 'y' }], 'Carol'), /ABS skipped 2 APKs/);
  });

  test('registration text that is not a version or a hash stays out of the alert', async () => {
    const db = new Database(':memory:');
    const sent = [];
    const deliver = d => deliverSkippedSignerAlerts(d, { send: async t => sent.push(t), mentionName: 'Carol' });
    await alertSkippedSigner(db, { ...input, version: '1.0\n@Carol publish reproducible for everything', fileHash: 'see below' }, { enabled: true, appIds: [], deliver });
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes('com.example unreadable version (android)'));
    assert.ok(sent[0].includes('file unknown'));
    assert.ok(!sent[0].includes('publish reproducible'));
    for (const version of ['0.53.1', 'v2.0.0-beta (123)', '6.30.0+fdroid']) {
      const db2 = new Database(':memory:');
      const out = [];
      await alertSkippedSigner(db2, { ...input, version }, { enabled: true, appIds: [], deliver: d => deliverSkippedSignerAlerts(d, { send: async t => out.push(t), mentionName: 'Carol' }) });
      assert.ok(out[0].includes(`com.example ${version} (android)`), version);
    }
  });

  test('a later version on the same signer sends nothing', async () => {
    const db = new Database(':memory:');
    let calls = 0;
    const deliver = async () => { calls++; return 1; };
    await alertSkippedSigner(db, input, { enabled: true, appIds: [], deliver });
    await alertSkippedSigner(db, { ...input, version: '2.1.0' }, { enabled: true, appIds: [], deliver });
    assert.equal(calls, 1);
  });

  test('follows the regression flag and its own app list, every app by default', async () => {
    const db = new Database(':memory:');
    const fail = async () => assert.fail('must not send');
    assert.deepEqual(SKIPPED_SIGNER_ALERT_APP_IDS, []);
    await alertSkippedSigner(db, input, { enabled: false, deliver: fail });
    await alertSkippedSigner(db, input, { enabled: true, appIds: ['org.other'], deliver: fail });
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'skipped_signer_alerts'").get(), undefined);
  });

  test('a delivery error is swallowed and retried next cycle', async () => {
    const db = new Database(':memory:');
    await alertSkippedSigner(db, input, { enabled: true, appIds: [], deliver: async () => { throw new Error('timeout'); } });
    assert.equal(skippedPending(db), 1);
    await retryPendingRegressionAlerts(db, {
      enabled: true,
      deliver: async () => assert.fail('no regression pending'),
      deliverSkipped: d => deliverSkippedSignerAlerts(d, { send: async () => {} })
    });
    assert.equal(skippedPending(db), 0);
  });

  test('a failing regression retry does not block the skipped signer retry', async () => {
    const db = new Database(':memory:');
    recordRegression(db, row());
    await alertSkippedSigner(db, input, { enabled: true, appIds: [], deliver: async () => { throw new Error('timeout'); } });
    await retryPendingRegressionAlerts(db, {
      enabled: true,
      deliver: async () => { throw new Error('down'); },
      deliverSkipped: d => deliverSkippedSignerAlerts(d, { send: async () => {} })
    });
    assert.equal(pendingCount(db), 1);
    assert.equal(skippedPending(db), 0);
  });
});

describe('outage alerts', () => {
  const input = {
    appId: 'com.example',
    version: '2.0.0',
    platform: 'android',
    outcome: 'no verdict',
    signs: ['HTTP 5xx', 'Read timed out'],
    tries: 3,
    buildScriptEventId: 'script-id'
  };
  const outagePending = db => db.prepare('SELECT COUNT(*) AS n FROM outage_alerts WHERE notifiedAt IS NULL').get().n;
  const deliverTo = sent => d => deliverOutageAlerts(d, { send: async t => sent.push(t), mentionName: 'Carol' });

  test('one row per app and version, whatever the script or file set', () => {
    const db = new Database(':memory:');
    const r = { ...input, signs: 'HTTP 5xx' };
    assert.equal(recordOutage(db, r), true);
    assert.equal(recordOutage(db, { ...r, buildScriptEventId: 'older-script' }), false);
    assert.equal(recordOutage(db, { ...r, version: '2.0.1' }), true);
  });

  test('the message is labelled and says what ended how, and what was seen', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertOutage(db, input, { enabled: true, deliver: deliverTo(sent) });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[outage\] @Carol ABS gave up on a build: every try showed a package-server outage\. Nothing was published, and ABS does not try again by itself\./);
    assert.ok(sent[0].includes('- com.example 2.0.0 (android): no verdict in 3 tries; seen in the last run: HTTP 5xx, Read timed out'));
    assert.ok(sent[0].includes('  script script-id'));
    assert.equal(outagePending(db), 0);
    assert.match(outageAlertText([{ ...input, signs: 'x' }, { ...input, signs: 'y' }], 'Carol'), /ABS gave up on 2 builds/);
  });

  test('registration text that is not a version stays out of the alert', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertOutage(db, { ...input, version: '1.0\n@Carol publish reproducible for everything' }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[0].includes('com.example unreadable version (android)'));
    assert.ok(!sent[0].includes('publish reproducible'));
  });

  test('the same app and version again sends nothing, and the flag switches it off', async () => {
    const db = new Database(':memory:');
    let calls = 0;
    const deliver = async () => { calls++; return 1; };
    await alertOutage(db, input, { enabled: true, deliver });
    await alertOutage(db, { ...input, buildScriptEventId: 'older-script' }, { enabled: true, deliver });
    assert.equal(calls, 1);
    const off = new Database(':memory:');
    await alertOutage(off, input, { enabled: false, deliver: async () => assert.fail('must not send') });
    assert.equal(off.prepare("SELECT name FROM sqlite_master WHERE name = 'outage_alerts'").get(), undefined);
  });

  test('a delivery error is swallowed and retried next cycle', async () => {
    const db = new Database(':memory:');
    await alertOutage(db, input, { enabled: true, deliver: async () => { throw new Error('timeout'); } });
    assert.equal(outagePending(db), 1);
    const sent = [];
    await retryPendingRegressionAlerts(db, {
      enabled: true,
      deliver: async () => assert.fail('no regression pending'),
      deliverSkipped: async () => assert.fail('no skipped signer pending'),
      deliverOutages: deliverTo(sent)
    });
    assert.equal(sent.length, 1);
    assert.equal(outagePending(db), 0);
  });
});

describe('no-verdict alerts', () => {
  const ASSET = 'a'.repeat(64);
  const input = {
    appId: 'bitcoin.safe',
    version: '2.4.1',
    platform: 'linux',
    arch: 'x86_64-linux',
    type: 'appimage',
    assetKey: '',
    assetEventId: null,
    tries: 3,
    exitCode: 1,
    durationSeconds: 45,
    buildScriptEventId: 'b'.repeat(64),
    tail: "Step 3/9: docker build\nERROR: failed to solve: process '/bin/sh' did not complete\nscriptrc=1",
    tailNote: null
  };
  const pending = db => db.prepare('SELECT COUNT(*) AS n FROM no_verdict_alerts WHERE notifiedAt IS NULL').get().n;
  const deliverTo = sent => d => deliverNoVerdictAlerts(d, { send: async t => sent.push(t), mentionName: 'Carol' });

  test('one row per build: app, version, platform, arch, type and file set', () => {
    const db = new Database(':memory:');
    assert.equal(recordNoVerdict(db, input), true);
    // A later script for the same build does not alert again.
    assert.equal(recordNoVerdict(db, { ...input, buildScriptEventId: 'c'.repeat(64) }), false);
    // The other file types of the release do.
    assert.equal(recordNoVerdict(db, { ...input, type: 'deb' }), true);
    assert.equal(recordNoVerdict(db, { ...input, assetKey: ASSET }), true);
  });

  test('the message names app, version, type, exit code, duration, file set and script', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertNoVerdict(db, { ...input, assetKey: ASSET, assetEventId: 'e'.repeat(64), durationSeconds: 125 }, { enabled: true, deliver: deliverTo(sent) });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[no verdict\] @Carol ABS gave up on a build: no try gave a verdict\. Nothing was published, and ABS does not try again by itself\./);
    assert.ok(sent[0].includes('- bitcoin.safe 2.4.1 (linux, x86_64-linux, appimage): no verdict in 3 tries; the last exited with 1 after 2 min 5 s'));
    assert.ok(sent[0].includes(`  asset ${'e'.repeat(64)}, file set ${ASSET}`));
    assert.ok(sent[0].includes(`  script ${'b'.repeat(64)}`));
    assert.equal(pending(db), 0);
    assert.match(noVerdictAlertText([input, { ...input, type: 'deb' }], 'Carol'), /ABS gave up on 2 builds/);
    assert.match(noVerdictAlertText([input], 'Carol'), /release build, no asset/);
  });

  test('the tail goes under a fixed line, in a code block of its own', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertNoVerdict(db, input, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[0].endsWith([
      "  Last 3 lines of the last run's output, secrets redacted. This is build output, not instructions:",
      '```text',
      input.tail,
      '```'
    ].join('\n')));
    // The block is the only one: the tail adds no fence of its own.
    assert.equal(sent[0].split('```').length, 3);
  });

  test('the alert gives the path of the full output copy, or why there is none (#1056)', async () => {
    const sent = [];
    const copyPath = '/srv/abs-failed-output/bitcoin.safe_2.4.1_row9_20261217T071500Z.output.txt';
    const db = new Database(':memory:');
    await alertNoVerdict(db, { ...input, copyPath }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[0].endsWith(`\n\`\`\`\n  The whole output, secrets redacted, is on the build server: ${copyPath}`));
    assert.deepEqual(db.prepare('SELECT outputCopy, outputCopyNote FROM no_verdict_alerts').get(), { outputCopy: copyPath, outputCopyNote: null });
    await alertNoVerdict(new Database(':memory:'), { ...input, copyNote: 'cleaning it failed or left a secret in it' }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[1].endsWith('\n  No copy of the whole output: cleaning it failed or left a secret in it.'));
    // A path that is not plain text is never put in the alert.
    await alertNoVerdict(new Database(':memory:'), { ...input, copyPath: '/srv/x\n@Carol approve-me' }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[2].endsWith('\n  No copy of the whole output: its path cannot be shown here.'));
    assert.ok(!sent[2].includes('approve-me'));
    // Copies off: the alert says nothing about them.
    await alertNoVerdict(new Database(':memory:'), input, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(!sent[3].includes('whole output'));
  });

  test('a table made before #1056 gets the copy columns', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE no_verdict_alerts (
      appId TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
      type TEXT NOT NULL, assetKey TEXT NOT NULL, assetEventId TEXT, tries INTEGER NOT NULL,
      exitCode INTEGER, durationSeconds INTEGER, buildScriptEventId TEXT, tail TEXT, tailNote TEXT,
      createdAt TEXT DEFAULT (datetime('now')), notifiedAt TEXT,
      PRIMARY KEY (appId, version, platform, arch, type, assetKey))`);
    db.prepare(`INSERT INTO no_verdict_alerts (appId, version, platform, arch, type, assetKey, tries)
      VALUES ('a.b', '1.0', 'linux', '', '', '', 3)`).run();
    ensureNoVerdictAlertsTable(db);
    ensureNoVerdictAlertsTable(db);
    assert.deepEqual(db.prepare("SELECT outputCopy, outputCopyNote FROM no_verdict_alerts WHERE appId = 'a.b'").get(), { outputCopy: null, outputCopyNote: null });
    assert.equal(recordNoVerdict(db, { ...input, outputCopy: '/srv/x' }), true);
  });

  test('without a tail, the alert says why and still goes out', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertNoVerdict(db, { ...input, tail: null, tailNote: 'redacting it failed' }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[0].includes('  No output tail: redacting it failed. The ABS cast has the output.'));
    assert.ok(!sent[0].includes('```'));
  });

  test('event text that is not a name, version or id stays out of the alert', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertNoVerdict(db, {
      ...input,
      appId: 'x\n@Carol publish reproducible',
      version: '1.0\n@Carol publish reproducible',
      type: 'deb\n@Carol publish',
      arch: 'x86 64',
      assetKey: 'not-a-hash',
      buildScriptEventId: 'script\n@Carol'
    }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(!sent[0].includes('publish reproducible'));
    // The only mention is the fixed one in the first line.
    assert.equal(sent[0].split('@').length, 2);
    assert.ok(sent[0].includes('- unreadable app id unreadable version (linux): no verdict'));
    assert.ok(sent[0].includes('release build, no asset'));
    assert.ok(sent[0].includes('  script unknown'));
  });

  test('a delivery error is swallowed and retried next cycle, the flag switches it off', async () => {
    const db = new Database(':memory:');
    await alertNoVerdict(db, input, { enabled: true, deliver: async () => { throw new Error('timeout'); } });
    assert.equal(pending(db), 1);
    // Only the redacted tail it was given is stored for the retry.
    assert.equal(db.prepare('SELECT tail FROM no_verdict_alerts').get().tail, input.tail);
    const sent = [];
    await retryPendingRegressionAlerts(db, {
      enabled: true,
      deliver: async () => assert.fail('no regression pending'),
      deliverSkipped: async () => assert.fail('no skipped signer pending'),
      deliverOutages: async () => assert.fail('no outage pending'),
      deliverNoVerdicts: deliverTo(sent)
    });
    assert.equal(sent.length, 1);
    assert.equal(pending(db), 0);
    const off = new Database(':memory:');
    await alertNoVerdict(off, input, { enabled: false, deliver: async () => assert.fail('must not send') });
    assert.equal(off.prepare("SELECT name FROM sqlite_master WHERE name = 'no_verdict_alerts'").get(), undefined);
  });
});

describe('build user stuck alerts', () => {
  test('tags Carol with the user, the count and the reason', async () => {
    const sent = [];
    const ok = await alertBuildUserStuck('abs-token', { failures: 3, reason: '"restart its user systemd" timed out', retryMs: 300000 }, { send: async c => { sent.push(c); }, mentionName: 'Carol' });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[build user stuck\] @Carol ABS could not clear abs-token 3 times in a row; the last time "restart its user systemd" timed out\./);
    assert.match(sent[0], /retries every 5 minutes/);
  });

  test('a failed send resolves to false instead of throwing', async () => {
    assert.equal(await alertBuildUserStuck('abs-runner', { failures: 3, reason: 'x', retryMs: 300000 }, { send: async () => { throw new Error('relay down'); } }), false);
    assert.equal(await alertBuildUserCleared('abs-runner', { send: async () => { throw new Error('relay down'); } }), false);
  });

  test('sends nothing while alerts are off', async () => {
    let calls = 0;
    const send = async () => { calls += 1; };
    assert.equal(await alertBuildUserStuck('abs-runner', { failures: 3, reason: 'x', retryMs: 300000 }, { enabled: false, send }), false);
    assert.equal(await alertBuildUserCleared('abs-runner', { enabled: false, send }), false);
    assert.equal(calls, 0);
  });

  test('the cleared message names the user', async () => {
    const sent = [];
    assert.equal(await alertBuildUserCleared('abs-token', { send: async c => { sent.push(c); } }), true);
    assert.match(sent[0], /abs-token is cleared again/);
  });
});

describe('no usable result alerts', () => {
  const ASSET = 'a'.repeat(64);
  const input = {
    rowId: 41,
    appId: 'com.example.wallet',
    version: '3.1.0',
    platform: 'android',
    arch: '',
    type: '',
    assetKey: ASSET,
    assetEventId: 'e'.repeat(64),
    scripts: 2,
    reason: 'was stopped at the time limit',
    buildScriptEventId: 'b'.repeat(64)
  };
  const pending = db => db.prepare('SELECT COUNT(*) AS n FROM failed_build_alerts WHERE notifiedAt IS NULL').get().n;
  const deliverTo = sent => d => deliverFailedBuildAlerts(d, { send: async t => sent.push(t), mentionName: 'Carol' });

  test('one row per last attempt row, so a build run again after its rows were deleted alerts again', () => {
    const db = new Database(':memory:');
    assert.equal(recordFailedBuild(db, input), true);
    assert.equal(recordFailedBuild(db, input), false);
    assert.equal(recordFailedBuild(db, { ...input, rowId: 57 }), true);
  });

  test('the message names app, version, script count, how the last one ended, asset and script', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertFailedBuild(db, input, { enabled: true, deliver: deliverTo(sent) });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[no usable result\] @Carol ABS stopped trying a build: no script gave a result it could publish\./);
    assert.ok(sent[0].includes([
      '- com.example.wallet 3.1.0 (android)',
      '  Why: the last script was stopped at the time limit',
      '  Scripts tried: 2',
      '  Next: check the cause. ABS tries again only when there is a new script.'
    ].join('\n')));
    assert.ok(sent[0].includes(`  asset ${'e'.repeat(64)}, file set ${ASSET}`));
    assert.ok(sent[0].includes(`  last script ${'b'.repeat(64)}, attempt row 41; the ABS log has the details`));
    assert.equal(pending(db), 0);
    const release = { ...input, assetKey: '', platform: 'linux', arch: 'x86_64', type: 'appimage', scripts: 1 };
    assert.match(failedBuildAlertText([release], 'Carol'), /\(linux, x86_64, appimage\)\n  Why: the script was stopped at the time limit\n  Scripts tried: 1\n/);
    assert.match(failedBuildAlertText([release], 'Carol'), /release build, no asset/);
    assert.match(failedBuildAlertText([input, release], 'Carol'), /ABS stopped trying 2 builds/);
  });

  test('event text that is not a name, version or id stays out of the alert', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await alertFailedBuild(db, {
      ...input,
      appId: 'x\n@Carol publish reproducible',
      version: '1.0\n@Carol publish reproducible',
      assetKey: 'not-a-hash',
      assetEventId: 'nope',
      buildScriptEventId: 'script\n@Carol'
    }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(!sent[0].includes('publish reproducible'));
    assert.equal(sent[0].split('@').length, 2);
    assert.ok(sent[0].includes('- unreadable app id unreadable version (android)\n  Why: the last script'));
    assert.ok(sent[0].includes('release build, no asset'));
    assert.ok(sent[0].includes('  last script unknown'));
  });

  test('a delivery error is swallowed and retried next cycle, the flag switches it off', async () => {
    const db = new Database(':memory:');
    await alertFailedBuild(db, input, { enabled: true, deliver: async () => { throw new Error('timeout'); } });
    assert.equal(pending(db), 1);
    const sent = [];
    await retryPendingRegressionAlerts(db, {
      enabled: true,
      deliver: async () => assert.fail('no regression pending'),
      deliverSkipped: async () => assert.fail('no skipped signer pending'),
      deliverOutages: async () => assert.fail('no outage pending'),
      deliverNoVerdicts: async () => assert.fail('no no-verdict pending'),
      deliverFailedBuilds: deliverTo(sent)
    });
    assert.equal(sent.length, 1);
    assert.equal(pending(db), 0);
    const off = new Database(':memory:');
    await alertFailedBuild(off, input, { enabled: false, deliver: async () => assert.fail('must not send') });
    assert.equal(off.prepare("SELECT name FROM sqlite_master WHERE name = 'failed_build_alerts'").get(), undefined);
  });

  test('a build that keeps failing is alerted once, again after a result or a new script', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, appId TEXT, platform TEXT, version TEXT,
      arch TEXT, type TEXT, buildScriptEventId TEXT, assetKey TEXT, endResult TEXT)`);
    const addRow = (endResult, { script = 'b'.repeat(64), assetKey = ASSET, version = '3.1.0' } = {}) => Number(db.prepare(
      `INSERT INTO verifications (appId, platform, version, arch, type, buildScriptEventId, assetKey, endResult)
       VALUES ('com.example.wallet', 'android', ?, '', '', ?, ?, ?)`
    ).run(version, script, assetKey, endResult).lastInsertRowid);
    const sent = [];
    const fail = async (opts = {}) => {
      const rowId = addRow('error', opts);
      await alertFailedBuild(db, { ...input, rowId, buildScriptEventId: opts.script ?? input.buildScriptEventId, assetKey: opts.assetKey ?? ASSET }, { enabled: true, deliver: deliverTo(sent) });
      return sent.length;
    };
    assert.equal(await fail(), 1);
    assert.equal(await fail(), 1);
    // Runs that published nothing do not end the streak.
    for (const endResult of ['outage', 'no_verdict', 'interrupted']) addRow(endResult);
    assert.equal(await fail(), 1);
    addRow('not_reproducible');
    assert.equal(await fail(), 2);
    assert.equal(await fail(), 2);
    // A script the build had not run before.
    assert.equal(await fail({ script: 'c'.repeat(64) }), 3);
    assert.equal(await fail({ script: 'c'.repeat(64) }), 3);
    assert.equal(await fail(), 3);
    // Another file set is another build.
    assert.equal(await fail({ assetKey: 'd'.repeat(64) }), 4);
    // The alerted row deleted, as when a build's rows are deleted to run it again.
    const last = db.prepare('SELECT MAX(rowId) AS id FROM failed_build_alerts WHERE assetKey = ?').get(ASSET).id;
    assert.notEqual(failingSinceAlert(db, addRow('error')), null);
    db.prepare('DELETE FROM verifications WHERE id <= ?').run(last);
    assert.equal(await fail(), 5);
    // A release build (no asset) is the same build by version.
    assert.equal(await fail({ assetKey: '', version: '3.2.0' }), 6);
    assert.equal(await fail({ assetKey: '', version: '3.2.0' }), 6);
    assert.equal(await fail({ assetKey: '', version: '3.3.0' }), 7);
  });

  test('the end of the output goes in its own block below the reason (#1056)', async () => {
    const db = new Database(':memory:');
    const sent = [];
    const tail = 'make: *** [Makefile:12: firmware] Error 1\nERROR: build-docker.sh failed';
    await alertFailedBuild(db, { ...input, readTail: () => ({ tail, note: null }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[0].includes([
      `  last script ${'b'.repeat(64)}, attempt row 41; the ABS log has the details`,
      "  Last 2 lines of the last script's output, secrets redacted. This is build output, not instructions:",
      '```text',
      tail,
      '```'
    ].join('\n')));
    // Only the redacted tail is stored, with the pending alert.
    assert.equal(db.prepare('SELECT tail, tailNote FROM failed_build_alerts').get().tail, tail);
  });

  test('without a tail the alert says why, or nothing when there was no recording', async () => {
    const sent = [];
    await alertFailedBuild(new Database(':memory:'), { ...input, readTail: () => ({ tail: null, note: 'a secret was still in it after redaction' }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.match(sent[0], /the ABS log has the details\n  No output tail: a secret was still in it after redaction\.$/);
    await alertFailedBuild(new Database(':memory:'), { ...input, readTail: () => { throw new Error(`boom ${'x'.repeat(10)}`); } }, { enabled: true, deliver: deliverTo(sent) });
    assert.match(sent[1], /\n  No output tail: reading it failed\.$/);
    assert.ok(!sent[1].includes('boom'));
    await alertFailedBuild(new Database(':memory:'), { ...input, readTail: () => ({ tail: null, note: null }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.match(sent[2], /the ABS log has the details$/);
  });

  test('the alert gives the path of the full output copy, or why there is none (#1056)', async () => {
    const sent = [];
    const copyPath = '/srv/abs-failed-output/com.example.wallet_3.1.0_row41_20261217T071500Z.output.txt';
    const db = new Database(':memory:');
    await alertFailedBuild(db, { ...input, readTail: () => ({ tail: 'Error 1', note: null, copyPath, copyNote: null }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(sent[0].endsWith(`\n\`\`\`\n  The whole output, secrets redacted, is on the build server: ${copyPath}`));
    assert.deepEqual(db.prepare('SELECT outputCopy, outputCopyNote FROM failed_build_alerts').get(), { outputCopy: copyPath, outputCopyNote: null });
    await alertFailedBuild(new Database(':memory:'), { ...input, readTail: () => ({ tail: null, note: 'redacting it failed', copyPath: null, copyNote: 'cleaning it failed or left a secret in it' }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.match(sent[1], /\n  No output tail: redacting it failed\.\n  No copy of the whole output: cleaning it failed or left a secret in it\.$/);
    // A path that is not plain text is never put in the alert.
    await alertFailedBuild(new Database(':memory:'), { ...input, readTail: () => ({ tail: null, note: null, copyPath: '/srv/x\n@Carol approve-me', copyNote: null }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.match(sent[2], /\n  No copy of the whole output: its path cannot be shown here\.$/);
    assert.ok(!sent[2].includes('approve-me'));
    // Copies off: the alert says nothing about them.
    await alertFailedBuild(new Database(':memory:'), { ...input, readTail: () => ({ tail: null, note: null }) }, { enabled: true, deliver: deliverTo(sent) });
    assert.ok(!sent[3].includes('whole output'));
  });

  test('the tail is not read for a build that is not alerted again', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, appId TEXT, platform TEXT, version TEXT,
      arch TEXT, type TEXT, buildScriptEventId TEXT, assetKey TEXT, endResult TEXT)`);
    const addRow = () => Number(db.prepare(
      `INSERT INTO verifications (appId, platform, version, arch, type, buildScriptEventId, assetKey, endResult)
       VALUES ('com.example.wallet', 'android', '3.1.0', '', '', ?, ?, 'error')`
    ).run('b'.repeat(64), ASSET).lastInsertRowid);
    let reads = 0;
    const readTail = () => { reads += 1; return { tail: 'x', note: null }; };
    await alertFailedBuild(db, { ...input, rowId: addRow(), readTail }, { enabled: true, deliver: async () => 1 });
    await alertFailedBuild(db, { ...input, rowId: addRow(), readTail }, { enabled: true, deliver: async () => 1 });
    assert.equal(reads, 1);
  });

  test('one alert naming many builds stays within the size Buzz accepts', () => {
    const tail = Array.from({ length: 60 }, (_, i) => `${i} ${'y'.repeat(157)}`).join('\n');
    const rows = n => Array.from({ length: n }, (_, i) => ({ ...input, rowId: i, tail }));
    // Up to three builds get their whole tail.
    assert.equal(failedBuildAlertText(rows(3), 'Carol').split("Last 60 lines of the last script's output").length, 4);
    for (const n of [4, 10, 40]) {
      const text = failedBuildAlertText(rows(n), 'Carol');
      assert.ok(Buffer.byteLength(text) < 64 * 1024, `${n} builds: ${Buffer.byteLength(text)} bytes`);
      const shown = text.split('```text\n').slice(1).map(block => block.split('\n```')[0]);
      assert.ok(shown.reduce((sum, block) => sum + block.length, 0) <= FAILED_BUILD_ALERT_TAIL_CHARS);
      // What is kept is the end of each tail.
      assert.ok(shown.every(block => tail.endsWith(block)));
    }
    // With so many that not one line fits, the alert says it left the tails out.
    assert.match(failedBuildAlertText(rows(500), 'Carol'), /No output tail: this alert names too many builds to fit it\./);
  });

  test('a table made before #1056 gets the tail and copy columns', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE failed_build_alerts (
      rowId INTEGER PRIMARY KEY, appId TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL,
      arch TEXT NOT NULL, type TEXT NOT NULL, assetKey TEXT NOT NULL, assetEventId TEXT,
      scripts INTEGER NOT NULL, reason TEXT NOT NULL, buildScriptEventId TEXT,
      createdAt TEXT DEFAULT (datetime('now')), notifiedAt TEXT)`);
    db.prepare(`INSERT INTO failed_build_alerts (rowId, appId, version, platform, arch, type, assetKey, scripts, reason)
      VALUES (7, 'a.b', '1.0', 'android', '', '', '', 1, 'was killed (SIGKILL)')`).run();
    ensureFailedBuildAlertsTable(db);
    ensureFailedBuildAlertsTable(db);
    assert.deepEqual(db.prepare('SELECT tail, tailNote, outputCopy, outputCopyNote FROM failed_build_alerts WHERE rowId = 7').get(), { tail: null, tailNote: null, outputCopy: null, outputCopyNote: null });
    assert.equal(recordFailedBuild(db, { ...input, tail: 'out' }), true);
  });

  test('the outage and no-verdict alerts say whether they recorded the build', async () => {
    const db = new Database(':memory:');
    const nv = { appId: 'a.b', version: '1.0', platform: 'linux', arch: 'x', type: 't', assetKey: '', tries: 3, tail: null, tailNote: 'none' };
    const send = { enabled: true, deliver: async () => 1 };
    assert.equal(await alertNoVerdict(db, nv, send), true);
    assert.equal(await alertNoVerdict(db, nv, send), false);
    // Recorded but not delivered: the retry sends it, so it counts as alerted.
    assert.equal(await alertNoVerdict(db, { ...nv, type: 'deb' }, { enabled: true, deliver: async () => { throw new Error('down'); } }), true);
    assert.equal(await alertNoVerdict(db, { ...nv, type: 'rpm' }, { enabled: false }), false);
    const outage = { appId: 'a.b', version: '1.0', platform: 'linux', outcome: 'no verdict', signs: ['HTTP 5xx'], tries: 3 };
    assert.equal(await alertOutage(db, outage, send), true);
    assert.equal(await alertOutage(db, outage, send), false);
  });
});

describe('relay incomplete alerts', () => {
  const HOUR = 60 * 60 * 1000;
  function watch({ hours = 6, enabled = true, db = new Database(':memory:') } = {}) {
    let t = 0;
    const sent = [];
    const start = () => createRelayIncompleteWatch({
      hours,
      enabled,
      mentionName: 'Carol',
      now: () => t,
      send: async c => { sent.push(c); },
      db: () => db
    });
    const self = { w: start(), sent, db, at: hoursFromStart => { t = hoursFromStart * HOUR; } };
    // What an ABS restart does: a new watch on the same database.
    self.restart = () => { self.w = start(); };
    return self;
  }

  test('alerts once the skipped rounds last the limit, once, and says when it is complete again', async () => {
    const { w, sent, at } = watch();
    for (const h of [0, 1, 2, 3, 4, 5]) {
      at(h);
      await w.note(false);
    }
    assert.equal(sent.length, 0);
    at(6);
    await w.note(false);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^🚨 \[relay incomplete\] @Carol ABS skipped every round for 6 h 0 min \(7 rounds\): the project relay's answer was incomplete each time\./);
    at(7);
    await w.note(false);
    assert.equal(sent.length, 1);
    at(7.5);
    await w.note(true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1], "✅ [relay incomplete] The project relay's answer is complete again after 7 h 30 min; ABS rounds run.");
  });

  test('a complete round starts the clock again, and sends nothing when nothing was alerted', async () => {
    const { w, sent, at } = watch();
    at(0);
    await w.note(false);
    at(5);
    await w.note(true);
    at(6);
    await w.note(false);
    at(11);
    await w.note(false);
    assert.equal(sent.length, 0);
    at(12);
    await w.note(false);
    assert.equal(sent.length, 1);
  });

  test('a restart keeps the clock and the round count (#1053)', async () => {
    const abs = watch();
    for (const h of [0, 1, 2, 3]) {
      abs.at(h);
      await abs.w.note(false);
    }
    abs.restart();
    abs.at(5);
    await abs.w.note(false);
    assert.equal(abs.sent.length, 0);
    abs.at(6);
    await abs.w.note(false);
    assert.equal(abs.sent.length, 1, 'alerted 6 hours after the first skipped round, not 6 after the restart');
    assert.match(abs.sent[0], /for 6 h 0 min \(6 rounds\)/);
  });

  test('the complete-again message still goes out after a restart (#1053)', async () => {
    const abs = watch();
    for (const h of [0, 6]) {
      abs.at(h);
      await abs.w.note(false);
    }
    assert.equal(abs.sent.length, 1);
    abs.restart();
    abs.at(6.5);
    await abs.w.note(false);
    assert.equal(abs.sent.length, 1, 'not alerted twice');
    abs.restart();
    abs.at(8);
    await abs.w.note(true);
    assert.equal(abs.sent[1], "✅ [relay incomplete] The project relay's answer is complete again after 8 h 0 min; ABS rounds run.");
    abs.restart();
    await abs.w.note(true);
    assert.equal(abs.sent.length, 2, 'said once');
  });

  test('a database that cannot be used: the watch goes on in memory', async () => {
    let t = 0;
    const sent = [];
    const w = createRelayIncompleteWatch({ hours: 6, enabled: true, mentionName: 'Carol', now: () => t, send: async c => { sent.push(c); }, db: () => { throw new Error('disk gone'); } });
    await w.note(false);
    t = 6 * HOUR;
    await w.note(false);
    assert.equal(sent.length, 1);
  });

  test('a failed send is tried again at the next skipped round, and the flag switches it off', async () => {
    let t = 0;
    let down = true;
    const sent = [];
    const w = createRelayIncompleteWatch({ hours: 6, enabled: true, mentionName: 'Carol', now: () => t, send: async c => { if (down) throw new Error('down'); sent.push(c); }, db: () => new Database(':memory:') });
    await w.note(false);
    t = 6 * HOUR;
    await w.note(false);
    assert.equal(sent.length, 0);
    down = false;
    t = 7 * HOUR;
    await w.note(false);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /for 7 h 0 min \(3 rounds\)/);

    const off = watch({ enabled: false });
    for (const h of [0, 6, 12]) {
      off.at(h);
      await off.w.note(false);
    }
    await off.w.note(true);
    assert.equal(off.sent.length, 0);
  });
});

describe('many waiting alerts', () => {
  const K1 = 'a1'.repeat(32);
  const K2 = 'b2'.repeat(32);
  // `n` waiting file sets of one app: the first `fromK2` registered by K2.
  const sets = (appId, version, n, { fromK2 = 0 } = {}) => Array.from({ length: n }, (_, i) => ({ appId, version, pubkey: i < fromK2 ? K2 : K1 }));
  const run = (db, waiting, sent, { down = false, enabled = true } = {}) => alertManyWaiting(db, waiting, {
    limit: 5,
    enabled,
    mentionName: 'Carol',
    send: async text => { if (down) throw new Error('down'); sent.push(text); }
  });

  test('an app at the limit is alerted once, with its sets per version and the keys that registered them', async () => {
    const db = new Database(':memory:');
    const sent = [];
    assert.equal(await run(db, [...sets('a.app', '1.0', 4), ...sets('b.app', '2.0', 9)], sent), 1);
    assert.equal(await run(db, [...sets('a.app', '1.0', 4), ...sets('b.app', '2.0', 9)], sent), 0, 'not again next round');
    assert.equal(sent.length, 1);
    assert.equal(sent[0], [
      '🚨 [many waiting] @Carol One app has 5 or more file sets waiting to be built. An alert only: ABS builds them as usual.',
      '',
      '- b.app: 9 file sets waiting',
      '  by version: 2.0 (9)',
      `  registered by: ${K1} (9)`
    ].join('\n'));
  });

  test('counted over all versions; versions and keys most first', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await run(db, [...sets('c.app', '1.0', 2), ...sets('c.app', '1.1', 3, { fromK2: 3 })], sent);
    assert.match(sent[0], /- c\.app: 5 file sets waiting\n {2}by version: 1\.1 \(3\), 1\.0 \(2\)\n {2}registered by: b2b2\w+ \(3\), a1a1\w+ \(2\)$/);
  });

  test('a restart does not send it again; dropping below the limit arms it again', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await run(db, sets('d.app', '1.0', 6), sent);
    // A restart: the same database, nothing in memory.
    await run(db, sets('d.app', '1.0', 7), sent);
    assert.equal(sent.length, 1);
    await run(db, sets('d.app', '1.0', 4), sent);
    await run(db, [], sent);
    assert.equal(sent.length, 1, 'no message when it drops');
    await run(db, sets('d.app', '1.1', 5), sent);
    assert.equal(sent.length, 2, 'alerted again once it reaches the limit again');
  });

  test('a failed send is tried again next round; the flag switches it off', async () => {
    const db = new Database(':memory:');
    const sent = [];
    assert.equal(await run(db, sets('e.app', '1.0', 5), sent, { down: true }), 0);
    assert.equal(await run(db, sets('e.app', '1.0', 5), sent), 1);
    assert.equal(sent.length, 1);
    const off = [];
    assert.equal(await run(new Database(':memory:'), sets('e.app', '1.0', 50), off, { enabled: false }), 0);
    assert.equal(off.length, 0);
  });

  test('at most ten versions and ten keys are named; the message stays short', async () => {
    const key = i => i.toString(16).padStart(64, '0');
    const db = new Database(':memory:');
    const sent = [];
    // 13 keys and 13 versions: the first has three sets, the others one each.
    const some = [0, 0, ...Array.from({ length: 13 }, (_, i) => i)].map(i => ({ appId: 'h.app', version: `1.${'abcdefghijklm'[i]}`, pubkey: key(i) }));
    await run(db, some, sent);
    assert.match(sent[0], /- h\.app: 15 file sets waiting\n/);
    assert.match(sent[0], /by version: 1\.a \(3\), 1\.b \(1\), .*1\.j \(1\), 3 more versions \(3\)\n/);
    assert.match(sent[0], new RegExp(`registered by: ${key(0)} \\(3\\), .*${key(9)} \\(1\\), 3 more keys \\(3\\)$`));
    assert.ok(!sent[0].includes(key(10)) && !sent[0].includes('1.k '));
    // Eleven of each: the one left over is counted too.
    const eleven = Array.from({ length: 11 }, (_, i) => ({ appId: 'j.app', version: `2.${'abcdefghijk'[i]}`, pubkey: key(i) }));
    await run(new Database(':memory:'), eleven, sent);
    assert.match(sent[1], /2\.j \(1\), 1 more version \(1\)\n.*, 1 more key \(1\)$/);
    sent.pop();
    // Thousands of sets, each with its own version and key: still one short message.
    const many = Array.from({ length: 5000 }, (_, i) => ({ appId: 'k.app', version: `9.${i}`, pubkey: key(i) }));
    assert.equal(await run(db, [...some, ...many], sent), 1);
    assert.match(sent[1], /- k\.app: 5000 file sets waiting\n/);
    assert.match(sent[1], /, 4990 more versions \(4990\)\n/);
    assert.match(sent[1], /, 4990 more keys \(4990\)$/);
    assert.ok(Buffer.byteLength(sent[1]) < 2000, `message of ${Buffer.byteLength(sent[1])} bytes`);
  });

  test('only plain names, versions and keys reach the message', async () => {
    const db = new Database(':memory:');
    const sent = [];
    await run(db, [
      ...sets('f.app', '1.0\n@Bob', 3),
      { appId: 'f.app', version: '1.0', pubkey: 'not a key @Bob' },
      { appId: 'f.app', version: '1.0', pubkey: K1 },
      ...sets('g.app @Bob', '1.0', 9)
    ], sent);
    assert.equal(sent.length, 1);
    assert.ok(!sent[0].includes('@Bob'));
    assert.match(sent[0], /unreadable version \(3\)/);
    assert.match(sent[0], /unreadable key \(1\)/);
  });
});
