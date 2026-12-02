import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey, nip19, nip17 } from 'nostr-tools';
import { initDatabase } from '../ddbbUtils.mjs';
import { createServer } from 'node:net';
import { recordMalwareAlerts, deliverAlerts, alertChannels, alertText, alertSecretKey, relayAccepted } from '../alerts.mjs';

const quiet = { warn: () => {}, log: () => {} };
const mal = { id: 'MAL-2025-21003', severity: 'malicious', ecosystem: 'npm', name: 'fs', version: '0.0.2', summary: 'Malicious code in fs (npm)', scope: 'build', dependants: ['@starcoin/starcoin'], aliases: [] };
const cve = { id: 'GHSA-aaaa-bbbb-cccc', severity: 'critical', ecosystem: 'npm', name: 'ejs', version: '3.1.5', aliases: [] };

describe('alerts', () => {
  test('a malicious package raises one alert per release, delivered once; a failed channel is retried', async () => {
    const db = initDatabase(':memory:');
    assert.equal(recordMalwareAlerts(db, 'w.one', 'v1', [mal, cve]).length, 1, 'only MAL- findings alert');
    assert.equal(recordMalwareAlerts(db, 'w.one', 'v1', [mal]).length, 0, 'the same finding again is no new alert');
    const sent = [];
    let up = false;
    const flaky = { name: 'flaky', send: async (a) => { if (!up) throw new Error('down'); sent.push(a); } };
    assert.deepEqual(await deliverAlerts(db, { channels: [flaky], log: quiet }), { sent: 0, failed: 1, pending: 1, channels: ['flaky'] });
    up = true;
    assert.deepEqual(await deliverAlerts(db, { channels: [flaky], log: quiet }), { sent: 1, failed: 0, pending: 1, channels: ['flaky'] });
    assert.equal((await deliverAlerts(db, { channels: [flaky], log: quiet })).pending, 0, 'delivered alerts are not sent again');
    assert.match(alertText(sent[0]), /possible malware in w\.one v1\nnpm:fs@0\.0\.2 is listed as malicious: MAL-2025-21003[\s\S]*Where: build, required by @starcoin\/starcoin[\s\S]*a build dependency can still patch the app/);
  });

  test('channels come from the environment, the key from a credential file; the Nostr message is a NIP-17 DM the recipient can open', async () => {
    assert.deepEqual(alertChannels({}).map(c => c.name), []);
    const sk = generateSecretKey();
    const to = generateSecretKey();
    // like the build server: the key itself is never an environment variable
    assert.deepEqual(alertChannels({ ALERT_NOSTR_NSEC: nip19.nsecEncode(sk) }).map(c => c.name), []);
    const dir = mkdtempSync(join(tmpdir(), 'alerts-test-'));
    const keyFile = join(dir, 'source-analysis-alert-nsec');
    writeFileSync(keyFile, nip19.nsecEncode(sk) + '\n'); // a trailing newline from typing it in is fine
    const env = { ALERT_WEBHOOK_URL: 'https://example.org/hook', ALERT_NOSTR_NSEC_FILE: keyFile, ALERT_NOSTR_TO: nip19.npubEncode(getPublicKey(to)) };
    let posted = null;
    const channels = alertChannels(env, { fetchImpl: async (url, opts) => { posted = { url, body: JSON.parse(opts.body) }; return { ok: true }; } });
    rmSync(dir, { recursive: true });
    assert.deepEqual(channels.map(c => c.name), ['webhook', 'nostr']);
    const db = initDatabase(':memory:');
    recordMalwareAlerts(db, 'w.one', 'v1', [mal]);
    const [a] = db.prepare('SELECT * FROM alerts').all();
    await channels[0].send(a);
    assert.equal(posted.url, 'https://example.org/hook');
    assert.equal(posted.body.advisory, 'MAL-2025-21003');
    assert.equal(posted.body.details.scope, 'build');
    // what the nostr channel sends, opened with the recipient's key
    const wrap = nip17.wrapEvent(sk, { publicKey: getPublicKey(to) }, alertText(a));
    assert.match(nip17.unwrapEvent(wrap, to).content, /^WalletScrutiny dependency check: possible malware in w\.one v1/);
  });
  test('a mistyped key never reaches the log: the nostr channel fails with a fixed reason (#1038)', async () => {
    const nsec = nip19.nsecEncode(generateSecretKey());
    const typo = nsec.slice(0, 20) + (nsec[20] === 'q' ? 'p' : 'q') + nsec.slice(21);
    const dir = mkdtempSync(join(tmpdir(), 'alerts-test-'));
    const keyFile = join(dir, 'source-analysis-alert-nsec');
    writeFileSync(keyFile, typo + '\n');
    const channels = alertChannels({ ALERT_NOSTR_NSEC_FILE: keyFile, ALERT_NOSTR_TO: nip19.npubEncode(getPublicKey(generateSecretKey())) });
    rmSync(dir, { recursive: true });
    const db = initDatabase(':memory:');
    recordMalwareAlerts(db, 'w.one', 'v1', [mal]);
    const lines = [];
    const log = { warn: (...a) => lines.push(a.join(' ')), log: (...a) => lines.push(a.join(' ')) };
    assert.deepEqual(await deliverAlerts(db, { channels, log }), { sent: 0, failed: 1, pending: 1, channels: ['nostr'] });
    assert.ok(lines.some(l => l.includes('alert key is not a valid nsec')), lines.join('\n'));
    for (const l of lines) assert.ok(!l.includes(typo.slice(5, 25)), 'no part of the key in the log');
    // a valid key in either form still decodes
    const sk = generateSecretKey();
    assert.deepEqual(alertSecretKey(nip19.nsecEncode(sk), nip19), sk);
    assert.deepEqual(alertSecretKey(Buffer.from(sk).toString('hex'), nip19), sk);
  });
  test('with every relay unreachable the alert stays pending and is retried (#1039)', async () => {
    // a port nothing listens on: the connection is refused at once
    const srv = createServer().listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    const { port } = srv.address();
    await new Promise(r => srv.close(r));
    const dir = mkdtempSync(join(tmpdir(), 'alerts-test-'));
    const keyFile = join(dir, 'source-analysis-alert-nsec');
    writeFileSync(keyFile, nip19.nsecEncode(generateSecretKey()) + '\n');
    const channels = alertChannels({ ALERT_NOSTR_NSEC_FILE: keyFile, ALERT_NOSTR_TO: nip19.npubEncode(getPublicKey(generateSecretKey())), ALERT_NOSTR_RELAYS: `ws://127.0.0.1:${port}/,ws://127.0.0.1:${port}/other` });
    rmSync(dir, { recursive: true });
    const db = initDatabase(':memory:');
    recordMalwareAlerts(db, 'w.one', 'v1', [mal]);
    assert.deepEqual(await deliverAlerts(db, { channels, log: quiet }), { sent: 0, failed: 1, pending: 1, channels: ['nostr'] });
    assert.equal(db.prepare('SELECT notified_at FROM alerts').get().notified_at, null, 'not marked sent');
    assert.equal((await deliverAlerts(db, { channels, log: quiet })).pending, 1, 'tried again next time');
    // what pool.publish settles to: a relay's OK reason counts, a connection failure does not
    assert.equal(relayAccepted([{ status: 'fulfilled', value: 'connection failure: Error: refused' }, { status: 'rejected', reason: 'blocked' }]), false);
    assert.equal(relayAccepted([{ status: 'fulfilled', value: 'connection failure: x' }, { status: 'fulfilled', value: '' }]), true);
  });
});
