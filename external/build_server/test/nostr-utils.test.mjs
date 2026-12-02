import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';

import {
  createEventDraft,
  signEvent,
  setPrivateKey,
} from '../../../src/nostr-client.mjs';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { getAssetHashesDigest, getVerificationReplaceableKey } from '../../../src/verifications_common.mjs';
import { verificationKind } from '../nostr-constants.mjs';
import { createVerification, fetchAllEventsSince, getAllVerifications, getAllAssetsForTheseAppIds } from '../nostr-utils.mjs';
import { mainRelayUrl, eventRelayUrls } from '../nostr-constants.mjs';
import { WS_BOT_NOSTR_PUBKEY_HEX } from '../config/config.mjs';

const HASH = 'a'.repeat(64);
const CAST_HASH = 'b'.repeat(64);

const baseVerificationParams = {
  hashes: [HASH],
  description: 'Automatic verification by WalletScrutiny Build Server',
  content: 'Build server test content',
  status: 'reproducible',
  appId: 'app.zeusln.zeus',
  version: '13.1.0',
  platform: 'android',
  reusedFileIds: ['file-event-id'],
  outputFiles: [{ name: 'script.cast', hash: CAST_HASH }],
  basedOn: 'based-on-event:author-pubkey',
};

function assertValidCreatedAt(createdAt, label) {
  assert.ok(Number.isFinite(createdAt), `${label}: created_at must be a finite number`);
  assert.ok(createdAt > 0, `${label}: created_at must be positive`);
  assert.equal(JSON.stringify({ created_at: createdAt }).includes('null'), false,
    `${label}: created_at must not serialize as null`);
}

function mockPublishSuccess() {
  return async () => ({
    successful: 1,
    total: 1,
    results: [{ status: 'fulfilled' }],
  });
}

function captureEventAndSign(id = '2'.repeat(64)) {
  const holder = { event: undefined };
  return {
    get event() {
      return holder.event;
    },
    signEventFn: async (event) => {
      holder.event = event;
      return {
        ...event,
        id,
        sig: '3'.repeat(128),
        pubkey: '4'.repeat(64),
      };
    },
  };
}

describe('createEventDraft', () => {
  test('uses a valid timestamp when created_at is omitted', () => {
    const draft = createEventDraft({ kind: 1, content: 'hello', tags: [] });
    assertValidCreatedAt(draft.created_at, 'omitted created_at');
  });

  test('uses a valid timestamp when created_at is null', () => {
    const draft = createEventDraft({ kind: 1, content: 'hello', tags: [], created_at: null });
    assertValidCreatedAt(draft.created_at, 'null created_at');
  });

  test('replaces NaN created_at with the current timestamp', () => {
    const brokenCreatedAt = Math.floor(new Date(undefined).getTime() / 1000);
    assert.equal(Number.isNaN(brokenCreatedAt), true);

    const draft = createEventDraft({
      kind: verificationKind,
      content: '{}',
      tags: [],
      created_at: brokenCreatedAt,
    });
    assertValidCreatedAt(draft.created_at, 'NaN created_at');
  });

  test('preserves an explicit valid created_at', () => {
    const createdAt = 1_700_000_000;
    const draft = createEventDraft({
      kind: 1,
      content: 'hello',
      tags: [],
      created_at: createdAt,
    });
    assert.equal(draft.created_at, createdAt);
  });
});

describe('getAssetHashesDigest', () => {
  test('returns the sole hash unchanged', () => {
    assert.equal(getAssetHashesDigest([HASH]), HASH);
  });

  test('sorts, concatenates, and re-hashes multiple hashes', () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const expected = bytesToHex(sha256(new TextEncoder().encode(hashA + hashB)));
    assert.equal(getAssetHashesDigest([hashB, hashA]), expected);
  });
});

describe('createVerification', () => {
  test('builds a verification event with a valid created_at when createdAt is omitted', async () => {
    const capture = captureEventAndSign();

    await createVerification(baseVerificationParams, {
      signEventFn: capture.signEventFn,
      publishEventFn: mockPublishSuccess(),
    });

    assert.equal(capture.event.kind, verificationKind);
    assertValidCreatedAt(capture.event.created_at, 'verification event without createdAt');
    assert.equal(capture.event.tags.find(tag => tag[0] === 'status')?.[1], 'reproducible');
    assert.equal(capture.event.tags.find(tag => tag[0] === 'i')?.[1], 'app.zeusln.zeus');
    assert.equal(
      capture.event.tags.find(tag => tag[0] === 'd')?.[1],
      getVerificationReplaceableKey('app.zeusln.zeus', '13.1.0', 'android', [HASH])
    );
    assert.equal(capture.event.tags.find(tag => tag[0] === 'x')?.[1], HASH);
  });

  test('does not reproduce the legacy NaN created_at bug', async () => {
    const legacyBrokenCreatedAt = Math.floor(new Date(undefined).getTime() / 1000);
    assert.equal(Number.isNaN(legacyBrokenCreatedAt), true);

    const capture = captureEventAndSign();

    await createVerification(baseVerificationParams, {
      signEventFn: capture.signEventFn,
      publishEventFn: mockPublishSuccess(),
    });

    assert.notEqual(capture.event.created_at, legacyBrokenCreatedAt);
    assertValidCreatedAt(capture.event.created_at, 'verification event regression guard');
  });

  test('honors an explicit createdAt parameter', async () => {
    const createdAt = '2024-06-01T12:00:00.000Z';
    const capture = captureEventAndSign();

    await createVerification({ ...baseVerificationParams, createdAt }, {
      signEventFn: capture.signEventFn,
      publishEventFn: mockPublishSuccess(),
    });

    assert.equal(capture.event.created_at, Math.floor(new Date(createdAt).getTime() / 1000));
  });

  test('returns a string event id, not an object with an id property', async () => {
    const eventId = await createVerification(baseVerificationParams, {
      signEventFn: async (event) => ({
        ...event,
        id: '2'.repeat(64),
        sig: '3'.repeat(128),
        pubkey: '4'.repeat(64),
      }),
      publishEventFn: mockPublishSuccess(),
    });

    assert.equal(typeof eventId, 'string');
    assert.equal(eventId.length, 64);
    assert.equal(eventId.id, undefined);
  });

  test('throws when no relay accepts the event', async () => {
    await assert.rejects(
      () => createVerification(baseVerificationParams, {
        signEventFn: async (event) => ({
          ...event,
          id: 'f'.repeat(64),
          sig: '0'.repeat(128),
          pubkey: '1'.repeat(64),
        }),
        publishEventFn: async () => ({
          successful: 0,
          total: 2,
          results: [
            { status: 'rejected', reason: new Error('invalid: created_at') },
            { status: 'rejected', reason: new Error('blocked') },
          ],
        }),
      }),
      /Failed to publish to any relay/
    );
  });

  test('produces a relay-acceptable signed event when createdAt is omitted', async () => {
    setPrivateKey(generateSecretKey());

    let signedEvent;
    await createVerification(baseVerificationParams, {
      signEventFn: async (event) => {
        signedEvent = await signEvent(event);
        return signedEvent;
      },
      publishEventFn: mockPublishSuccess(),
    });

    assertValidCreatedAt(signedEvent.created_at, 'signed verification event');
    assert.equal(typeof signedEvent.id, 'string');
    assert.equal(signedEvent.id.length, 64);
  });

  test('keeps the combinations of a release build without hashes apart', async () => {
    const dTags = [];
    for (const [architecture, type] of [['x86_64-linux-gnu', 'tar'], ['x86_64-linux-gnu', 'deb'], ['win64', 'setup']]) {
      const capture = captureEventAndSign();
      await createVerification(
        { ...baseVerificationParams, hashes: [], appId: 'sparrow', version: '2.5.6', platform: 'desktop', architecture, type },
        { signEventFn: capture.signEventFn, publishEventFn: mockPublishSuccess() }
      );
      dTags.push(capture.event.tags.find(tag => tag[0] === 'd')?.[1]);
      assert.equal(capture.event.tags.some(tag => tag[0] === 'x'), false);
    }
    assert.deepEqual(dTags, [
      'sparrow:2.5.6:desktop:x86_64-linux-gnu:tar',
      'sparrow:2.5.6:desktop:x86_64-linux-gnu:deb',
      'sparrow:2.5.6:desktop:win64:setup',
    ]);
  });

  test('keeps the shared key when the verification has hashes', async () => {
    const capture = captureEventAndSign();
    await createVerification(
      { ...baseVerificationParams, architecture: 'x86_64-linux-gnu', type: 'tar' },
      { signEventFn: capture.signEventFn, publishEventFn: mockPublishSuccess() }
    );
    assert.equal(
      capture.event.tags.find(tag => tag[0] === 'd')?.[1],
      getVerificationReplaceableKey('app.zeusln.zeus', '13.1.0', 'android', [HASH])
    );
  });
});

// GitLab #1037: one capped query missed older verifications; the project relay is now paged.
function fakeEvent(id, { x = HASH, client = 'WalletScrutiny.com', kind = verificationKind } = {}) {
  return { id, kind, pubkey: WS_BOT_NOSTR_PUBKEY_HEX, created_at: 1790000000, content: '',
    tags: [['client', client], ['x', x], ['i', 'app.zeusln.zeus']] };
}

function fakeFetchers({ main = [], mainComplete = true, publics = [], publicsFail = false } = {}) {
  const calls = { paged: [], plain: [] };
  return {
    calls,
    fetchPagedFn: async (filter, options) => {
      calls.paged.push({ filter, options });
      return { events: new Set(main), complete: mainComplete };
    },
    fetchFn: async (filter, options) => {
      calls.plain.push({ filter, options });
      if (publicsFail) throw new Error('relay down');
      return new Set(publics);
    },
  };
}

describe('fetchAllEventsSince', () => {
  test('pages the project relay to its end, and queries the public relays once', async () => {
    const f = fakeFetchers({ main: [fakeEvent('a')], publics: [fakeEvent('b')] });
    const filter = { kinds: [verificationKind], since: 1 };
    const result = await fetchAllEventsSince(filter, f);

    assert.equal(f.calls.paged.length, 1);
    assert.deepEqual(f.calls.paged[0].options.relayUrls, [mainRelayUrl]);
    assert.equal(f.calls.paged[0].options.continueCutPages, true);
    assert.equal(f.calls.paged[0].options.relayPageLimits[mainRelayUrl], 2000);
    assert.deepEqual(f.calls.plain[0].options.relayUrls, eventRelayUrls.filter(url => url !== mainRelayUrl));
    assert.deepEqual(f.calls.paged[0].filter, filter);
    assert.deepEqual(result.events.map(e => e.id).sort(), ['a', 'b']);
    assert.equal(result.complete, true);
  });

  test('merges an event both sides return once', async () => {
    const f = fakeFetchers({ main: [fakeEvent('a')], publics: [fakeEvent('a')] });
    const result = await fetchAllEventsSince({ kinds: [verificationKind] }, f);
    assert.equal(result.events.length, 1);
  });

  test('is incomplete when the project relay answer is', async () => {
    const f = fakeFetchers({ main: [fakeEvent('a')], mainComplete: false, publics: [fakeEvent('b')] });
    assert.equal((await fetchAllEventsSince({ kinds: [verificationKind] }, f)).complete, false);
  });

  test('stays complete when only the public relays fail', async () => {
    const f = fakeFetchers({ main: [fakeEvent('a')], publicsFail: true });
    const result = await fetchAllEventsSince({ kinds: [verificationKind] }, f);
    assert.equal(result.complete, true);
    assert.deepEqual(result.events.map(e => e.id), ['a']);
  });
});

describe('getAllVerifications', () => {
  test('groups trusted WalletScrutiny verifications by sha256 and passes completeness on', async () => {
    const other = 'c'.repeat(64);
    const f = fakeFetchers({
      main: [fakeEvent('a'), fakeEvent('b', { x: other }), fakeEvent('c', { client: 'other' })],
      mainComplete: false,
    });
    const { verifications, complete } = await getAllVerifications([WS_BOT_NOSTR_PUBKEY_HEX], f);
    assert.equal(complete, false);
    assert.deepEqual([...verifications.keys()].sort(), [HASH, other].sort());
    assert.equal(verifications.get(HASH).length, 1);
    assert.deepEqual(f.calls.paged[0].filter.authors, [WS_BOT_NOSTR_PUBKEY_HEX]);
  });
});

describe('getAllAssetsForTheseAppIds', () => {
  test('asks nothing for no app ids', async () => {
    const f = fakeFetchers();
    assert.deepEqual(await getAllAssetsForTheseAppIds([], f), { assets: [], complete: true });
    assert.equal(f.calls.paged.length, 0);
  });

  test('keeps WalletScrutiny assets and passes completeness on', async () => {
    const f = fakeFetchers({ main: [fakeEvent('a'), fakeEvent('b', { client: 'other' })], mainComplete: false });
    const { assets, complete } = await getAllAssetsForTheseAppIds(['app.zeusln.zeus'], f);
    assert.deepEqual(assets.map(e => e.id), ['a']);
    assert.equal(complete, false);
    assert.deepEqual(f.calls.paged[0].filter['#i'], ['app.zeusln.zeus']);
  });
});
