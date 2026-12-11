import DOMPurify from 'isomorphic-dompurify';
import {
  connectNostr,
  getPool,
  fetchEvents,
  fetchEventsWithPaginationStatus,
  createEventDraft,
  signEvent,
  publishEvent,
  setPrivateKey,
} from '../../src/nostr-client.mjs';
import {
  verificationKind,
  assetRegistrationKind,
  assetBundleRegistrationKind,
  eventRelayUrls,
  verificationEventsSinceTS,
  nip89ClientTagD,
  mainRelayUrl
} from './nostr-constants.mjs';
import { BLOSSOM_SERVER_URL, WS_BOT_NOSTR_PUBKEY_HEX, isTrustedVerifierEvent } from './config/config.mjs';
import { appLog } from './logger.mjs';
import { calculateFileHash, getFirstTagValue } from './utils.mjs';
import { getVerificationReplaceableKey } from '../../src/verifications_common.mjs';
import { relayPaginationPageLimits, defaultRelayPaginationPageLimit } from '../../src/nostr-constants.mjs';

const purifyConfig = {
  ALLOWED_TAGS: [],
  ALLOWED_ATTR: [],
  SANITIZE_DOM: true,
  WHOLE_DOCUMENT: false,
  RETURN_DOM_FRAGMENT: false,
  RETURN_DOM: false,
  RETURN_TRUSTED_TYPE: false
};

function isValidJSONObject(str) {
  if (typeof str !== 'string') return false;
  try {
    const parsed = JSON.parse(str);
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

function sanitizeNostrEvent(event) {
  if (!event) return;

  const sanitizeString = (str) => {
    if (str == null || typeof str !== 'string') return str;
    return DOMPurify.sanitize(str, purifyConfig).replace(/"/g, '');
  };

  if (event.content) {
    if (isValidJSONObject(event.content)) {
      const contentObject = JSON.parse(event.content);
      Object.keys(contentObject).forEach(key => {
        if (typeof contentObject[key] === 'string') {
          contentObject[key] = sanitizeString(contentObject[key]);
        }
      });
      event.content = JSON.stringify(contentObject);
    } else {
      event.content = sanitizeString(event.content);
    }
  }

  if (event.tags && Array.isArray(event.tags)) {
    event.tags.forEach(tag => {
      for (let i = 1; i < tag.length; i++) {
        if (typeof tag[i] === 'string') {
          tag[i] = sanitizeString(tag[i]);
        }
      }
    });
  }
}

export function requireNostrPool() {
  const pool = getPool();
  if (!pool) {
    throw new Error('Nostr pool is not initialized. Call connectToNostr() first.');
  }
  return pool;
}

// Long-running process with a live subscription (asset-watch.mjs): pings detect
// dead sockets. No enableReconnect: asset-watch.mjs re-opens its subscriptions
// itself, and the library's reconnect ended the process once
// (closed-connection-guard.mjs). test/asset-watch.test.mjs runs a relay drop
// with these options.
export const NOSTR_POOL_OPTIONS = { enablePing: true };

export async function connectToNostr(nostrPrivateKey) {
  appLog.info('Connecting to Nostr relays...');

  setPrivateKey(nostrPrivateKey);

  await connectNostr({
    relayUrls: eventRelayUrls,
    connectTimeoutMs: 2000,
    privateKey: nostrPrivateKey,
    poolOptions: NOSTR_POOL_OPTIONS,
    onRelayConnect: (relay) => {
      appLog.info(`Connected to relay: ${relay.url}`);
    },
    onRelayError: (relay, error) => {
      appLog.error(`Relay error (${relay.url}):`, error);
    },
  });

  appLog.info('Successfully connected to Nostr');
}

async function createAuthorizationEvent(verb, content, xTags = [], serverUrl = '', tags = []) {
  const event = createEventDraft({
    kind: 24242,
    content,
    tags: [
      ['t', verb],
      ['expiration', (Math.floor(Date.now() / 1000) + 3600).toString()],
    ],
  });

  tags.forEach(tag => {
    const [key, value] = tag;
    event.tags.push([key, value]);
  });

  xTags.forEach(x => {
    event.tags.push(['x', x]);
  });

  if (serverUrl) {
    event.tags.push(['server', serverUrl]);
  }

  return signEvent(event);
}

async function createAuthorizationHeader(verb, content, xTags = [], serverUrl = '', tags = []) {
  const signedEvent = await createAuthorizationEvent(verb, content, xTags, serverUrl, tags);
  const eventJson = JSON.stringify(signedEvent);
  const eventBase64 = btoa(eventJson);
  return 'Nostr ' + eventBase64;
}

export async function uploadBlobToBlossomServer(file) {
  requireNostrPool();

  const hash = await calculateFileHash(file);
  appLog.info(`Uploading ${file.name} to Blossom: ${hash}`);

  const tags = [
    ['name', file.name],
    ['size', file.size.toString()],
  ];

  const authHeader = await createAuthorizationHeader('upload', `Upload blob ${hash}`, [hash], BLOSSOM_SERVER_URL, tags);

  const headers = {
    'Content-Type': file.type || 'application/octet-stream',
    'Authorization': authHeader,
  };

  try {
    const response = await fetch(`${BLOSSOM_SERVER_URL}/upload`, {
      method: 'PUT',
      headers: headers,
      body: file
    });

    if (!response.ok) {
      const errorText = await response.text();
      appLog.error('**** error response body:', errorText);
      throw new Error(errorText);
    }

    appLog.info(`Cast file uploaded to Blossom successfully: ${hash}`);
    return hash;

  } catch (error) {
    if (error.message.includes('HTTP Error')) {
      throw error;
    }
    throw new Error('Network error: ' + error.message);
  }
}

/**
 * Every event for `filter` since its `since` (GitLab #1037). The project relay
 * holds the whole history but caps one answer (2,000 events), so it is paged
 * to its end, continuing pages a slow connection cut off. The public relays
 * keep their single query: they hold the same events and cap far lower, and
 * they only add what the project relay may lack.
 * `complete` is the project relay's: false when it failed, timed out or
 * stopped early, and then the events are only a part of the history.
 */
export async function fetchAllEventsSince(filter, {
  fetchPagedFn = fetchEventsWithPaginationStatus,
  fetchFn = fetchEvents,
} = {}) {
  const publicRelayUrls = eventRelayUrls.filter(url => url !== mainRelayUrl);
  const [main, others] = await Promise.all([
    fetchPagedFn(filter, {
      relayUrls: [mainRelayUrl],
      relayPageLimits: relayPaginationPageLimits,
      pageLimit: defaultRelayPaginationPageLimit,
      continueCutPages: true,
    }),
    publicRelayUrls.length > 0
      ? fetchFn(filter, { relayUrls: publicRelayUrls }).catch(error => {
        appLog.warn(`Public relays did not answer (${error.message}); using the project relay only.`);
        return new Set();
      })
      : new Set(),
  ]);

  const byId = new Map();
  for (const event of [...main.events, ...others]) {
    byId.set(event.id, event);
  }
  return { events: [...byId.values()], complete: main.complete, fromMainRelay: main.events.size };
}

/**
 * Trusted verifications by sha256. `complete` is false when the project relay's
 * answer was incomplete: a scan must then not treat a missing verification as
 * "never verified" (it would rebuild or alert on releases that have a verdict).
 */
export async function getAllVerifications(authorPubkeys = [], fetchOptions = {}) {
  appLog.info('Getting wallet information from Nostr...');

  const { events, complete, fromMainRelay } = await fetchAllEventsSince({
    kinds: [verificationKind],
    since: verificationEventsSinceTS,
    authors: authorPubkeys,
  }, fetchOptions);
  appLog.info(`   ${events.length} verification events (${fromMainRelay} from ${mainRelayUrl}${complete ? '' : ', INCOMPLETE'})`);

  const verifications = events.filter(event =>
    getFirstTagValue(event, 'client') === 'WalletScrutiny.com' &&
    isTrustedVerifierEvent(event)
  );

  verifications.forEach(verification => sanitizeNostrEvent(verification));

  const verificationsMap = new Map();

  verifications.forEach(verification => {
    const sha256FromEventTag = getFirstTagValue(verification, 'x', null);
    if (sha256FromEventTag) {
      if (!verificationsMap.has(sha256FromEventTag)) {
        verificationsMap.set(sha256FromEventTag, []);
      }
      verificationsMap.get(sha256FromEventTag).push(verification);
    }
  });

  appLog.info('Information retrieved successfully');

  return { verifications: verificationsMap, complete };
}

/** Asset registrations of these apps; `complete` as in getAllVerifications. */
export async function getAllAssetsForTheseAppIds(appIds, fetchOptions = {}) {
  if (!appIds || appIds.length === 0) {
    return { assets: [], complete: true };
  }
  appLog.info(`Getting assets for ${appIds.length} app ids...`);

  const { events, complete, fromMainRelay } = await fetchAllEventsSince({
    kinds: [assetRegistrationKind, assetBundleRegistrationKind],
    since: verificationEventsSinceTS,
    '#i': appIds,
  }, fetchOptions);

  const assets = events.filter(event =>
    getFirstTagValue(event, 'client') === 'WalletScrutiny.com'
  );
  assets.forEach(asset => sanitizeNostrEvent(asset));
  appLog.info(`   Found ${assets.length} assets (${fromMainRelay} events from ${mainRelayUrl}${complete ? '' : ', INCOMPLETE'})`);

  return { assets, complete };
}

export async function getEventsFromEventIds(eventIds) {
  const MAX_BATCH_SIZE = 50;
  if (!eventIds || eventIds.length === 0) {
    return [];
  }

  const events = [];
  for (let i = 0; i < eventIds.length; i += MAX_BATCH_SIZE) {
    const batch = eventIds.slice(i, i + MAX_BATCH_SIZE);
    const batchEvents = await fetchEvents({ ids: batch });
    const batchArray = Array.from(batchEvents);
    batchArray.forEach(event => sanitizeNostrEvent(event));
    events.push(...batchArray);
  }
  return events;
}

/**
 * Replaceable key for a build server verification. Without hashes the shared
 * key is only appId:version:platform, so the combinations of one release
 * build would replace each other; the arch and type keep them apart.
 */
export function getBuildServerVerificationKey(appId, version, platform, hashes = [], architecture = null, type = null) {
  const key = getVerificationReplaceableKey(appId, version, platform, hashes);
  if (hashes?.length) {
    return key;
  }
  const combination = [architecture, type].filter(Boolean).join(':');
  return combination ? `${key}:${combination}` : key;
}

export async function createVerification({
  hashes,
  description,
  content,
  status,
  appId,
  version,
  platform,
  createdAt,
  reusedFileIds = [],
  outputFiles = [],
  basedOn = null,
  architecture = null,
  type = null
}, { signEventFn, publishEventFn } = {}) {
  const fullContent = JSON.stringify({
    description: description || '',
    content: content,
  });

  const tags = [
    ["status", status],
    ["d", getBuildServerVerificationKey(appId, version, platform, hashes, architecture, type)],
    ["i", appId],
    ["version", version],
    ["platform", platform],
    ["client", "WalletScrutiny.com", `31990:${WS_BOT_NOSTR_PUBKEY_HEX}:${nip89ClientTagD}`, mainRelayUrl],
    ["c", "walletscrutiny"]
  ];

  hashes.forEach(hash => {
    tags.push(["x", hash]);
  });

  if (reusedFileIds.length > 0) {
    reusedFileIds.forEach(fileEventId => {
      tags.push(["file-attachment", fileEventId]);
    });
  }

  if (outputFiles.length > 0) {
    outputFiles.forEach(file => {
      tags.push(["output-file", file.name, file.hash]);
    });
  }

  if (basedOn) {
    tags.push(["based-on", basedOn]);
  }

  const draftOptions = {
    kind: verificationKind,
    content: fullContent,
    tags,
  };
  if (createdAt) {
    draftOptions.created_at = Math.floor(new Date(createdAt).getTime() / 1000);
  }
  const event = createEventDraft(draftOptions);

  appLog.info(`Sending verification to Nostr... ${JSON.stringify(event)}`);
  return await publishSignedEvent(event, signEventFn, publishEventFn);
}

async function publishSignedEvent(event, signEventFn, publishEventFn) {
  const sign = signEventFn ?? signEvent;
  const publish = publishEventFn ?? publishEvent;
  try {
    const signed = await sign(event);
    const { successful, total, results } = await publish(signed);
    appLog.info(`Published verification (id: ${signed.id}) to ${successful}/${total} relays`);
    if (successful === 0) {
      const errors = results
        .filter(result => result.status === 'rejected')
        .map(result => result.reason?.message ?? String(result.reason));
      throw new Error(`Failed to publish to any relay. Errors: ${errors.join('; ') || 'no relays connected'}`);
    }
    return signed.id;
  } catch (error) {
    appLog.error(`Error publishing verification to relays`, error);
    throw error;
  }
}
