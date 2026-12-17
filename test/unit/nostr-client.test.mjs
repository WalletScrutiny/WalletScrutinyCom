import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import {
  getTagValue,
  getMatchingTags,
  createEventDraft,
  setPrivateKey,
  signEvent,
  summarizePublishResults,
  assertRequiredRelaysAccepted,
  assertAnyRelayAccepted,
  connectNostr,
  disconnectNostr,
  fetchEvents,
  fetchEventsWithPaginationStatus,
} from '../../src/nostr-client.mjs';
import { makeEvent } from './fixtures.mjs';

describe('getTagValue', () => {
  test('returns first tag value or empty string', () => {
    const event = makeEvent({ tags: [['d', 'key'], ['status', 'reproducible']] });
    assert.equal(getTagValue(event, 'status'), 'reproducible');
    assert.equal(getTagValue(event, 'missing'), '');
  });
});

describe('getMatchingTags', () => {
  test('returns all tags with the given name', () => {
    const event = makeEvent({ tags: [['x', 'a'], ['i', 'app'], ['x', 'b']] });
    assert.deepEqual(getMatchingTags(event, 'x'), [['x', 'a'], ['x', 'b']]);
    assert.deepEqual(getMatchingTags(event, 'missing'), []);
  });

  test('returns empty array when event has no tags', () => {
    assert.deepEqual(getMatchingTags({}, 'x'), []);
  });
});

describe('createEventDraft', () => {
  test('uses current timestamp when created_at is invalid', () => {
    const draft = createEventDraft({ kind: 1, content: 'hello', tags: [], created_at: null });
    assert.ok(Number.isFinite(draft.created_at));
    assert.ok(draft.created_at > 0);
  });

  test('preserves explicit created_at and pubkey', () => {
    const pubkey = 'a'.repeat(64);
    const draft = createEventDraft({
      kind: 30301,
      content: '{}',
      tags: [['d', 'key']],
      created_at: 1_700_000_000,
      pubkey,
    });
    assert.equal(draft.created_at, 1_700_000_000);
    assert.equal(draft.pubkey, pubkey);
  });
});

describe('signEvent', () => {
  test('signs with configured private key in Node', async () => {
    const secretKey = generateSecretKey();
    setPrivateKey(secretKey);
    const template = createEventDraft({ kind: 1, content: 'signed in test' });
    const signed = await signEvent(template);
    assert.equal(signed.pubkey, getPublicKey(secretKey));
    assert.equal(typeof signed.sig, 'string');
    assert.equal(signed.sig.length, 128);
  });
});

describe('summarizePublishResults', () => {
  const urls = ['wss://project.example/', 'wss://public-a.example/', 'wss://public-b.example/'];
  const ok = { status: 'fulfilled', value: 'ok' };
  const rejected = (message) => ({ status: 'rejected', reason: new Error(message) });

  test('counts accepted relays and lists failures with the relay reason', () => {
    const summary = summarizePublishResults(urls, [ok, rejected('rate-limited: slow down'), ok]);
    assert.equal(summary.successful, 2);
    assert.equal(summary.total, 3);
    assert.deepEqual(summary.failures, [{ url: 'wss://public-a.example/', error: 'rate-limited: slow down' }]);
    assert.deepEqual(summary.rejectedRequired, []);
  });

  test('flags a required relay that rejected the event even when others accepted it', () => {
    const summary = summarizePublishResults(urls, [rejected('blocked: kind not allowed'), ok, ok], [urls[0]]);
    assert.equal(summary.successful, 2);
    assert.deepEqual(summary.rejectedRequired, [{ url: urls[0], error: 'blocked: kind not allowed' }]);
  });

  test('flags a required relay missing from the publish set', () => {
    const summary = summarizePublishResults(urls.slice(1), [ok, ok], [urls[0]]);
    assert.equal(summary.successful, 2);
    assert.deepEqual(summary.rejectedRequired, [{ url: urls[0], error: 'relay is not in the publish set' }]);
  });

  test('treats a resolved "connection failure" value as a failure', () => {
    // SimplePool.publish resolves with this string for an unreachable relay.
    const summary = summarizePublishResults(urls, [{ status: 'fulfilled', value: 'connection failure: Error: connection timed out' }, ok, ok], [urls[0]]);
    assert.equal(summary.successful, 2);
    assert.deepEqual(summary.rejectedRequired, [{ url: urls[0], error: 'connection failure: Error: connection timed out' }]);
  });

  test('stringifies non-Error rejection reasons', () => {
    const summary = summarizePublishResults([urls[0]], [{ status: 'rejected', reason: 'publish timed out' }], [urls[0]]);
    assert.deepEqual(summary.rejectedRequired, [{ url: urls[0], error: 'publish timed out' }]);
  });
});

describe('assertRequiredRelaysAccepted', () => {
  const projectRelay = 'wss://project.example/';

  test('returns when every required relay accepted', () => {
    assert.doesNotThrow(() => assertRequiredRelaysAccepted({ successful: 1, rejectedRequired: [] }, 'verification'));
  });

  test('throws with the relay reason and notes other relays that accepted', () => {
    const summary = { successful: 2, rejectedRequired: [{ url: projectRelay, error: 'invalid: event too large' }] };
    assert.throws(() => assertRequiredRelaysAccepted(summary, 'verification'), (error) => {
      assert.match(error.message, /Failed to publish verification/);
      assert.match(error.message, /wss:\/\/project\.example\/ \(invalid: event too large\)/);
      assert.match(error.message, /reached 2 other relay\(s\)/);
      return true;
    });
  });

  test('does not claim other relays accepted when none did', () => {
    const summary = { successful: 0, rejectedRequired: [{ url: projectRelay, error: 'publish timed out' }] };
    assert.throws(() => assertRequiredRelaysAccepted(summary, 'comment'), (error) => {
      assert.doesNotMatch(error.message, /other relay/);
      return true;
    });
  });
});

describe('assertAnyRelayAccepted', () => {
  const urls = ['wss://project.example/', 'wss://public-a.example/'];
  const ok = { status: 'fulfilled', value: 'ok' };
  const rejected = (message) => ({ status: 'rejected', reason: new Error(message) });

  test('returns when the project relay refused the event but another relay accepted it', () => {
    // A shared note (kind 1): the project relay does not store it, the public relays do.
    const summary = summarizePublishResults(urls, [rejected('blocked: not accepted by this relay'), ok]);
    assert.doesNotThrow(() => assertRequiredRelaysAccepted(summary, 'note'));
    assert.doesNotThrow(() => assertAnyRelayAccepted(summary, 'note'));
  });

  test('throws with every relay reason when no relay accepted', () => {
    const summary = summarizePublishResults(urls, [rejected('blocked: not accepted by this relay'), rejected('rate-limited: slow down')]);
    assert.throws(() => assertAnyRelayAccepted(summary, 'note'), (error) => {
      assert.match(error.message, /Failed to publish note: no relay accepted it/);
      assert.match(error.message, /wss:\/\/project\.example\/ \(blocked: not accepted by this relay\)/);
      assert.match(error.message, /wss:\/\/public-a\.example\/ \(rate-limited: slow down\)/);
      return true;
    });
  });
});

const relayUrl = 'wss://project.example/';
const stored = [30, 20, 10].map(created_at => makeEvent({
  id: String(created_at).padStart(64, '0'),
  pubkey: 'a'.repeat(64),
  kind: 30301,
  created_at,
}));

/** A WebSocket class whose relay answers each REQ through `onReq(socket, subId, filter)`. */
function fakeRelay(onReq, { reachable = true } = {}) {
  return class FakeSocket {
    static OPEN = 1;
    readyState = 0;

    constructor() {
      queueMicrotask(() => {
        if (!reachable) {
          this.onerror?.();
          return;
        }
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(raw) {
      const [type, subId, filter] = JSON.parse(raw);
      if (type === 'REQ') {
        onReq(this, subId, filter);
      }
    }

    /** Newest first, capped by the filter's limit, like a relay. */
    answer(subId, filter, { eose = true } = {}) {
      stored
        .filter(event => filter.until === undefined || event.created_at <= filter.until)
        .slice(0, filter.limit)
        .forEach(event => this.onmessage?.({ data: JSON.stringify(['EVENT', subId, event]) }));
      if (eose) {
        this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) });
      }
    }

    close() {
      this.readyState = 3;
      this.onclose?.({});
    }
  };
}

describe('fetchEventsWithPaginationStatus', () => {
  async function paginate(websocketImplementation, options = {}) {
    await disconnectNostr();
    await connectNostr({
      relayUrls: [relayUrl],
      // nostr-tools 2.25.1 restarts a dropped relay's idle timer after the pool
      // has let go of it, so destroy() cannot clear it. With the 20 s default,
      // that timer kept the test run alive for 20 s.
      poolOptions: { websocketImplementation, verifyEvent: () => true, idleTimeout: 50 },
    });
    try {
      return await fetchEventsWithPaginationStatus(
        { kinds: [30301], since: 0 },
        { relayUrls: [relayUrl], pageLimit: 2, maxEmptyRetries: 0, maxWait: 300, ...options },
      );
    } finally {
      await disconnectNostr();
    }
  }

  test('is complete when the relay ends every page with EOSE', async () => {
    const { events, complete } = await paginate(fakeRelay((socket, subId, filter) => socket.answer(subId, filter)));
    assert.equal(events.size, 3);
    assert.equal(complete, true);
  });

  test('is incomplete when the relay cannot be reached', async () => {
    const { events, complete } = await paginate(fakeRelay(() => {}, { reachable: false }));
    assert.equal(events.size, 0);
    assert.equal(complete, false);
  });

  test('is incomplete when a page runs into maxWait without EOSE', async () => {
    const { events, complete } = await paginate(
      fakeRelay((socket, subId, filter) => socket.answer(subId, filter, { eose: false })),
      { pageLimit: 5, maxWait: 200 },
    );
    assert.equal(events.size, 3);
    assert.equal(complete, false);
  });

  test('with continueCutPages asks for the rest of a page that was cut off', async () => {
    let requests = 0;
    const cutFirstAnswer = fakeRelay((socket, subId, filter) => {
      requests += 1;
      socket.answer(subId, { ...filter, limit: requests === 1 ? 2 : filter.limit }, { eose: requests > 1 });
    });
    const { events, complete } = await paginate(cutFirstAnswer, { pageLimit: 5, maxWait: 200, continueCutPages: true });
    assert.equal(events.size, 3);
    assert.equal(complete, true);
  });

  test('is incomplete when the connection drops before the last page', async () => {
    let requests = 0;
    const { events, complete } = await paginate(fakeRelay((socket, subId, filter) => {
      requests += 1;
      if (requests === 1) {
        socket.answer(subId, filter);
      } else {
        socket.close();
      }
    }));
    assert.equal(events.size, 2);
    assert.equal(complete, false);
  });
});

describe('fetchEvents', () => {
  test('asks for every filter at once and merges the answers by id', async () => {
    // This relay answers only once both requests are in: asked one after the
    // other, the first would run into maxWait with nothing.
    const waiting = [];
    const answersWhenBothAsked = fakeRelay((socket, subId, filter) => {
      waiting.push({ subId, filter });
      if (waiting.length === 2) {
        waiting.forEach(request => socket.answer(request.subId, request.filter));
      }
    });
    await disconnectNostr();
    await connectNostr({
      relayUrls: [relayUrl],
      poolOptions: { websocketImplementation: answersWhenBothAsked, verifyEvent: () => true },
    });
    try {
      const events = await fetchEvents(
        [{ kinds: [30301], until: 20 }, { kinds: [30301], limit: 2 }],
        { relayUrls: [relayUrl], maxWait: 300 },
      );
      assert.deepEqual([...events].map(event => event.created_at).sort(), [10, 20, 30]);
    } finally {
      await disconnectNostr();
    }
  });
});
