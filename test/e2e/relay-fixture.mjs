/**
 * Playwright `test` with a fake Nostr relay behind every page WebSocket.
 *
 * The site still runs its real code (nostr-tools, subscriptions, signature
 * checks, rendering). Only the socket is answered from a checked-in event set
 * instead of the live relays, so tests no longer wait on relay latency.
 *
 *   (default)         replay fixtures/relay-events.json
 *   E2E_RELAY=live    pass every socket through to the real relay
 *   E2E_RELAY=record  pass through and append every received event to
 *                     test-results/relay-record/ (merge: scripts/record-e2e-relay.mjs)
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { test as base, expect } from '@playwright/test';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/relay-events.json', import.meta.url));
const RECORD_DIR = join(process.cwd(), 'test-results', 'relay-record');

const mode = process.env.E2E_RELAY || 'replay';
/** Answer delay of the fake relay; 0 answers as fast as the page can ask. */
const REPLAY_DELAY_MS = Number(process.env.E2E_RELAY_DELAY_MS ?? 0);

let eventStore;
function loadEvents() {
  eventStore ??= JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  return eventStore;
}

/** NIP-01 filter match for the filter fields the site uses (ids, authors, kinds, since, until, #x tags). */
export function matchesFilter(event, filter) {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (key[0] !== '#') continue;
    const name = key.slice(1);
    if (!event.tags.some((tag) => tag[0] === name && values.includes(tag[1]))) return false;
  }
  return true;
}

/** Events answering a REQ: union over the filters, each filter newest-first and capped by its limit. */
export function queryEvents(events, filters) {
  const seen = new Set();
  const out = [];
  for (const filter of filters) {
    const hits = events.filter((event) => matchesFilter(event, filter));
    const capped = filter.limit === undefined ? hits : hits.slice(0, filter.limit);
    for (const event of capped) {
      if (!seen.has(event.id)) {
        seen.add(event.id);
        out.push(event);
      }
    }
  }
  return out;
}

/**
 * The project relay stores only WalletScrutiny kinds (external/configs/strfry/kind-policy.py)
 * and answers anything else with one generic message. The fake one mirrors that for plain
 * notes (kind 1), the kind "Share on Nostr" publishes; the public relays accept everything.
 */
const PROJECT_RELAY_HOST = 'relay.nostr.info';
const PROJECT_RELAY_REFUSED_KINDS = new Set([1]);

function publishAnswer(relayUrl, event) {
  if (new URL(relayUrl).hostname === PROJECT_RELAY_HOST && PROJECT_RELAY_REFUSED_KINDS.has(event?.kind)) {
    return ['OK', event.id, false, 'blocked: not accepted by this relay'];
  }
  return ['OK', event?.id, true, ''];
}

/** What the fake relay holds right now: the test's own events first, they are the newest. */
function relayEvents(relay) {
  return [...relay.add, ...loadEvents()].filter((event) => !relay.gone.has(event.id));
}

function replay(ws, relay) {
  ws.onMessage(async (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    relay.log.push({ url: ws.url(), message });
    const [type, ...rest] = message;
    if (REPLAY_DELAY_MS > 0 && type !== 'CLOSE') {
      await new Promise((resolve) => setTimeout(resolve, REPLAY_DELAY_MS));
    }
    if (type === 'REQ') {
      const [subId, ...filters] = rest;
      if (relay.drop?.(filters)) {
        ws.close();
        return;
      }
      for (const event of queryEvents(relayEvents(relay), filters)) {
        ws.send(JSON.stringify(['EVENT', subId, event]));
      }
      ws.send(JSON.stringify(['EOSE', subId]));
    } else if (type === 'COUNT') {
      const [subId, ...filters] = rest;
      ws.send(JSON.stringify(['COUNT', subId, { count: queryEvents(relayEvents(relay), filters).length }]));
    } else if (type === 'EVENT') {
      // Publishes are answered and dropped: nothing leaves the test.
      ws.send(JSON.stringify(publishAnswer(ws.url(), rest[0])));
    } else if (type === 'NEG-OPEN') {
      ws.send(JSON.stringify(['NEG-ERR', rest[0], 'unsupported: negentropy']));
    }
    // CLOSE needs no answer.
  });
}

function record(ws) {
  const server = ws.connectToServer();
  mkdirSync(RECORD_DIR, { recursive: true });
  const file = join(RECORD_DIR, `${process.pid}.jsonl`);
  ws.onMessage((message) => server.send(message));
  server.onMessage((raw) => {
    ws.send(raw);
    try {
      const message = JSON.parse(String(raw));
      if (message[0] === 'EVENT' && message[2]?.id) {
        appendFileSync(file, `${JSON.stringify(message[2])}\n`);
      }
    } catch {
      // not JSON: nothing to record
    }
  });
}

export const test = base.extend({
  /**
   * The fake relay, for tests that look at the traffic (only when relayIsReplayed).
   *   log   every message the pages sent, in order: { url, message }
   *   drop  set to `(filters) => boolean`: the relay closes the connection instead
   *         of answering a REQ it returns true for
   *   add   events the relay holds on top of the checked-in ones
   *   gone  ids of events the relay no longer holds
   */
  relay: async ({}, use) => {
    await use({ log: [], drop: null, add: [], gone: new Set() });
  },
  context: async ({ context, relay }, use) => {
    if (mode !== 'live') {
      await context.routeWebSocket(
        /^wss?:\/\/(?!(127\.0\.0\.1|localhost)[:/])/,
        mode === 'record' ? record : (ws) => replay(ws, relay),
      );
    }
    await use(context);
  },
});

/** False with E2E_RELAY=live or record: the `relay` fixture then sees no traffic. */
export const relayIsReplayed = mode === 'replay';

export { expect };
