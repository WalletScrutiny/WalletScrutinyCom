import './setup.mjs';

import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';

import {
  connectToNostr,
  disconnectFromNostr,
  NoRelayAcceptedError,
  publishNotification,
  relayAccepted,
} from '../nostr.mjs';
import { cursorAfterRun } from '../utils.mjs';
import { startFakeRelay, unreachableRelayUrl } from './fake-relay.mjs';

const key = bytesToHex(generateSecretKey());
const verification = {
  id: 'a'.repeat(64),
  pubkey: 'b'.repeat(64),
  created_at: 1_800_000_000,
  tags: [['i', 'app.test'], ['version', '1.0'], ['platform', 'android'], ['status', 'reproducible']],
};

after(() => disconnectFromNostr());

// Local relays only (#1052).
describe('publishNotification', () => {
  test('a relay that stores the note: published', async () => {
    const relay = await startFakeRelay();
    try {
      await connectToNostr(key, { relays: [relay.url] });
      const id = await publishNotification(verification);
      assert.deepEqual(relay.events.map(e => e.id), [id]);
    } finally { await disconnectFromNostr(); await relay.close(); }
  });

  test('one relay cannot be reached, another stores the note: published', async () => {
    const relay = await startFakeRelay();
    try {
      await connectToNostr(key, { relays: [await unreachableRelayUrl(), relay.url] });
      const id = await publishNotification(verification);
      assert.deepEqual(relay.events.map(e => e.id), [id]);
    } finally { await disconnectFromNostr(); await relay.close(); }
  });

  test('every relay down or refusing: it throws, so the verification is not marked notified', async () => {
    const refusing = await startFakeRelay({ accept: false });
    try {
      await connectToNostr(key, { relays: [await unreachableRelayUrl(), await unreachableRelayUrl(), refusing.url] });
      await assert.rejects(publishNotification(verification), (e) => e instanceof NoRelayAcceptedError
        && /connection failure/.test(e.message) && /blocked/.test(e.message));
    } finally { await disconnectFromNostr(); await refusing.close(); }
  });

  test('relayAccepted: a connection failure is no acceptance', () => {
    assert.equal(relayAccepted([{ status: 'fulfilled', value: 'connection failure: Error: refused' }, { status: 'rejected', reason: 'blocked' }]), false);
    assert.equal(relayAccepted([{ status: 'fulfilled', value: 'connection failure: x' }, { status: 'fulfilled', value: '' }]), true);
  });
});

describe('cursorAfterRun', () => {
  test('without failures the cursor moves to the newest verification', () => {
    assert.equal(cursorAfterRun(100, 500), 500);
    assert.equal(cursorAfterRun(100, 500, Infinity), 500);
  });

  test('it stops just before the oldest unpublished verification, so the next fetch (since + 1) includes it', () => {
    assert.equal(cursorAfterRun(100, 500, 300), 299);
    assert.equal(cursorAfterRun(100, 500, 101), 100, 'the first one failed: the cursor stays');
  });
});
