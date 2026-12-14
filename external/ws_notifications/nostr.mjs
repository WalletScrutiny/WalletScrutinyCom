import { SimplePool } from 'nostr-tools/pool';
import { finalizeEvent } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import * as nip19 from 'nostr-tools/nip19';
import { eventRelayUrls, verificationKind } from './nostr-constants.mjs';
import { appLog } from './logger.mjs';
import {
  buildVerificationUrl,
  formatNotificationMessage,
  getFirstTagValue,
  parseVerificationEvent,
} from './utils.mjs';

const FETCH_LIMIT = 500;
const FETCH_TIMEOUT_MS = Number(process.env.WS_NOTIFICATIONS_FETCH_TIMEOUT_MS ?? 120_000);
const WS_CLIENT_TAG = 'WalletScrutiny.com';

let pool = null;
let secretKey = null;
let relayUrls = eventRelayUrls;

function toSecretKey(privateKey) {
  if (privateKey.startsWith('nsec')) {
    const decoded = nip19.decode(privateKey);
    if (decoded.type !== 'nsec') {
      throw new Error('Invalid nsec key');
    }
    return decoded.data;
  }
  return hexToBytes(privateKey);
}

async function fetchEvents(filter) {
  const events = await pool.querySync(relayUrls, filter, { maxWait: 3000 });
  const eventMap = new Map(events.map((event) => [event.id, event]));
  return new Set(eventMap.values());
}

async function fetchEventsWithTimeout(filter) {
  const fetchPromise = fetchEvents(filter);
  if (!Number.isFinite(FETCH_TIMEOUT_MS) || FETCH_TIMEOUT_MS <= 0) {
    return fetchPromise;
  }
  return Promise.race([
    fetchPromise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`fetch timeout after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS);
    }),
  ]);
}

/**
 * @param {string} [nostrPrivateKey]
 * @param {{ relays?: string[] }} [options] relays to read from and publish to; tests pass local ones
 */
export async function connectToNostr(nostrPrivateKey, { relays = eventRelayUrls } = {}) {
  appLog.info('Connecting to Nostr relays...');
  relayUrls = relays;

  if (nostrPrivateKey) {
    secretKey = toSecretKey(nostrPrivateKey);
  } else {
    appLog.info('No Nostr private key provided; connected in read-only mode');
  }

  pool = new SimplePool();
  await Promise.allSettled(relayUrls.map(async (url) => {
    try {
      await pool.ensureRelay(url, { connectionTimeout: 2000 });
      appLog.info(`Connected to relay: ${url}`);
    } catch (error) {
      appLog.error(`Relay error (${url}):`, error);
    }
  }));

  appLog.info('Successfully connected to Nostr');
}

export async function disconnectFromNostr() {
  if (pool) {
    pool.destroy();
    pool = null;
  }
}

/**
 * Whether any relay took the event, from the settled `pool.publish` promises.
 * nostr-tools before 2.25 resolves, not rejects, the publish to a relay it
 * cannot connect to ("connection failure: …"), so a fulfilled publish alone
 * is no proof the note went out (#1052); 2.25.1 rejects it. Same as external/source_analysis/relayAccepted.mjs;
 * a copy because this folder is deployed alone and may not import from outside.
 */
export function relayAccepted(results) {
  return results.some((r) => r.status === 'fulfilled' && !String(r.value).startsWith('connection failure'));
}

/** Thrown by publishNotification when no relay took the note; the run tries it again next time. */
export class NoRelayAcceptedError extends Error {}

function isWalletScrutinyVerification(event) {
  return getFirstTagValue(event, 'client') === WS_CLIENT_TAG;
}

export async function fetchNewVerifications(since) {
  if (!pool) {
    throw new Error('Nostr pool is not initialized. Call connectToNostr() first.');
  }

  const filter = {
    kinds: [verificationKind],
    since,
    limit: FETCH_LIMIT,
  };

  const allEvents = new Set();
  let hasMoreEvents = true;
  let pageCount = 0;

  appLog.info(`Fetching verification events since ${since}...`);

  while (hasMoreEvents) {
    pageCount++;
    const pageEvents = await fetchEventsWithTimeout(filter);

    if (pageEvents.size === 0) {
      hasMoreEvents = false;
      break;
    }

    let oldestCreatedAt = Infinity;
    pageEvents.forEach((event) => {
      if (isWalletScrutinyVerification(event)) {
        allEvents.add(event);
      }
      if (event.created_at < oldestCreatedAt) {
        oldestCreatedAt = event.created_at;
      }
    });

    filter.until = oldestCreatedAt - 1;
    appLog.debug(`Fetched page ${pageCount}: ${pageEvents.size} events, oldest created_at: ${oldestCreatedAt}`);
  }

  const sorted = [...allEvents].sort((a, b) => a.created_at - b.created_at);
  appLog.info(`Fetched ${sorted.length} verification event(s) since ${since} (${pageCount} page(s))`);
  return sorted;
}

export function buildNotificationForVerification(verificationEvent) {
  const metadata = parseVerificationEvent(verificationEvent);
  if (!metadata) {
    throw new Error(`Verification event ${verificationEvent.id} is missing required tags`);
  }

  const url = buildVerificationUrl({
    platform: metadata.platform,
    appId: metadata.appId,
    eventId: verificationEvent.id,
  });

  const content = formatNotificationMessage({ ...metadata, url });

  return {
    content,
    tags: [
      ['e', verificationEvent.id, '', verificationEvent.pubkey],
    ],
    metadata,
  };
}

export async function publishNotification(verificationEvent) {
  if (!pool) {
    throw new Error('Nostr pool is not initialized. Call connectToNostr() first.');
  }

  const { content, tags } = buildNotificationForVerification(verificationEvent);

  if (!secretKey) {
    throw new Error('No Nostr private key; cannot sign the notification');
  }
  const signed = finalizeEvent({
    kind: 1,
    content,
    tags,
    created_at: Math.floor(Date.now() / 1000),
  }, secretKey);
  const results = await Promise.allSettled(pool.publish(relayUrls, signed));
  if (!relayAccepted(results)) {
    const reasons = results.map((r, i) => `${relayUrls[i]}: ${r.status === 'fulfilled' ? r.value : (r.reason?.message || r.reason)}`);
    throw new NoRelayAcceptedError(`No relay accepted the notification for verification ${verificationEvent.id} (${reasons.join('; ')})`);
  }
  appLog.info(`Published kind=1 notification for verification ${verificationEvent.id}`);
  return signed.id;
}
