/**
 * The browser cache of Nostr data: one IndexedDB database with an events store
 * (verifications, asset registrations, reports, ...) and a profiles store.
 * Every module opens it here, so the schema lives in one place.
 */

const DB_NAME = 'WalletScrutinyDB';
const DB_VERSION = 5;
export const EVENTS_STORE = 'events';
export const PROFILES_STORE = 'profiles';

/*
 * When the site-wide load last fetched the whole history (unix seconds, taken
 * before the fetch started). The cache cannot tell by itself: wallet, verifier
 * and hash pages store their own events in it, so its oldest and newest event
 * say nothing about the other apps in between. Without the marker the
 * site-wide load asks for everything. Creating the events store clears it: when
 * the site-wide load has to fetch more than before, drop the store in a
 * DB_VERSION upgrade.
 */
const FULL_SYNC_KEY = 'walletScrutinyFullSyncAt';

export function readFullSyncAt() {
  try {
    const at = Number(localStorage.getItem(FULL_SYNC_KEY));
    return at > 0 ? at : null;
  } catch {
    return null;
  }
}

export function writeFullSyncAt(at) {
  try {
    localStorage.setItem(FULL_SYNC_KEY, String(at));
  } catch {
    // No localStorage: the next site-wide load fetches everything again.
  }
}

function clearFullSyncAt() {
  try {
    localStorage.removeItem(FULL_SYNC_KEY);
  } catch {
    // Nothing to clear.
  }
}

function upgrade(db, oldVersion) {
  // v5 added the appId index. It reads the appId field that saveEventsToIDB
  // writes, so events cached before are dropped and fetched again. Profiles are kept.
  if (oldVersion < 5 && db.objectStoreNames.contains(EVENTS_STORE)) {
    db.deleteObjectStore(EVENTS_STORE);
  }

  if (!db.objectStoreNames.contains(EVENTS_STORE)) {
    const events = db.createObjectStore(EVENTS_STORE, { keyPath: 'id' });
    events.createIndex('kind_createdAt', ['kind', 'created_at']);
    events.createIndex('appId', 'appId');
    events.createIndex('pubkey', 'pubkey');
    clearFullSyncAt();
  }

  if (!db.objectStoreNames.contains(PROFILES_STORE)) {
    const profiles = db.createObjectStore(PROFILES_STORE, { keyPath: 'pubkey' });
    profiles.createIndex('cached_at', 'cached_at');
  }
}

let dbOpenPromise = null;

/** The open database. Rejects when there is none to use; callers then work without a cache. */
export function openDb() {
  dbOpenPromise ??= new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion);
    request.onerror = () => {
      dbOpenPromise = null;
      reject(request.error);
    };
    // A tab from before the upgrade keeps the database open. The request waits
    // for that tab, and a second request would wait behind it, so this page
    // goes without a cache until the open succeeds.
    request.onblocked = () => reject(new Error('IndexedDB upgrade is blocked by another tab'));
    request.onsuccess = () => {
      const db = request.result;
      // A tab with a newer schema wants to upgrade: let it, and reopen on the next use.
      db.onversionchange = () => {
        db.close();
        dbOpenPromise = null;
      };
      dbOpenPromise = Promise.resolve(db);
      resolve(db);
    };
  });
  return dbOpenPromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** The first `i` tag of an event: the app it is about. */
function appIdOf(event) {
  return event.tags?.find(tag => tag[0] === 'i')?.[1];
}

/** Events are stored as they are, plus the appId field the appId index reads. */
function toRecord(event) {
  const appId = appIdOf(event);
  return appId ? { ...event, appId } : event;
}

function toEvent(record) {
  delete record.appId;
  return record;
}

/**
 * Saves events to the cache, replacing those with the same id.
 * @param {Array|Set} events
 * @returns {Promise<number>} how many were saved (0: there is no cache)
 */
export const saveEventsToIDB = async (events) => {
  const db = await openDb().catch(() => null);
  if (!db) return 0;

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE], 'readwrite');
    const objectStore = transaction.objectStore(EVENTS_STORE);

    let savedCount = 0;
    for (const event of events) {
      objectStore.put(toRecord(event)).onsuccess = () => savedCount++;
    }

    transaction.oncomplete = () => {
      console.debug(`Saved ${savedCount} events to IDB`);
      resolve(savedCount);
    };
    transaction.onerror = () => reject('Error saving events to IDB');
    // A transaction can also end without an error event, for example when the disk is full.
    transaction.onabort = () => reject('Saving events to IDB was aborted');
  });
};

/**
 * Removes one event from the cache. Used after publishing a deletion (kind 5)
 * so a reload does not show the event again.
 */
export const deleteCachedEventById = async (eventId) => {
  if (!eventId) {
    return;
  }
  const db = await openDb().catch(() => null);
  if (!db) {
    return;
  }

  return new Promise((resolve) => {
    const transaction = db.transaction([EVENTS_STORE], 'readwrite');
    const request = transaction.objectStore(EVENTS_STORE).delete(eventId);
    request.onerror = () => {
      console.warn('Failed to remove event from IDB cache:', eventId, request.error);
    };
    transaction.oncomplete = () => {
      console.debug(`Removed event ${eventId} from IDB cache`);
      resolve();
    };
    transaction.onerror = () => {
      console.warn('IDB transaction error removing cached event:', eventId);
      resolve();
    };
  });
};

/**
 * Cached events of `kinds` created at or after `since`, newest first. With
 * `appId` (one id or a list) or `pubkey` only that app's or author's events are
 * read, through their index, instead of every event of those kinds.
 */
export const getEventsFromIDB = async ({ kinds, since = 0, appId = null, pubkey = null }) => {
  const db = await openDb().catch(() => null);
  if (!db) return [];

  const objectStore = db.transaction([EVENTS_STORE], 'readonly').objectStore(EVENTS_STORE);
  const wanted = (record) => kinds.includes(record.kind) && record.created_at >= since
    && (!pubkey || record.pubkey === pubkey);

  let reads;
  if (appId) {
    const index = objectStore.index('appId');
    const appIds = [...new Set([].concat(appId))].filter(id => typeof id === 'string');
    reads = appIds.map(id => requestResult(index.getAll(IDBKeyRange.only(id))));
  } else if (pubkey) {
    reads = [requestResult(objectStore.index('pubkey').getAll(IDBKeyRange.only(pubkey)))];
  } else {
    const index = objectStore.index('kind_createdAt');
    reads = kinds.map(kind => requestResult(
      index.getAll(IDBKeyRange.bound([kind, since], [kind, Number.MAX_SAFE_INTEGER]))
    ));
  }

  const records = (await Promise.all(reads)).flat().filter(wanted);
  return records.map(toEvent).sort((a, b) => b.created_at - a.created_at);
};

/** Reads a single cached event by id, or null. */
export const getEventFromIDB = async (eventId) => {
  const db = await openDb().catch(() => null);
  if (!db || !eventId) return null;
  const objectStore = db.transaction([EVENTS_STORE], 'readonly').objectStore(EVENTS_STORE);
  const record = await requestResult(objectStore.get(eventId)).catch(() => null);
  return record ? toEvent(record) : null;
};

/**
 * created_at of the oldest and the newest cached event of `kinds`, null when
 * the cache has none.
 */
export const getIDBEventRange = async (kinds) => {
  const db = await openDb().catch(() => null);
  if (!db) return { oldest: null, newest: null };

  const index = db.transaction([EVENTS_STORE], 'readonly').objectStore(EVENTS_STORE).index('kind_createdAt');

  // created_at of the first event of each kind from that end, without the kinds that have none.
  const edges = async (direction) => (await Promise.all(kinds.map(kind => requestResult(
    index.openKeyCursor(IDBKeyRange.bound([kind, 0], [kind, Number.MAX_SAFE_INTEGER]), direction)
  ).then(cursor => (cursor ? cursor.key[1] : null))))).filter(createdAt => createdAt !== null);

  const [oldest, newest] = await Promise.all([edges('next'), edges('prev')]);
  return {
    oldest: oldest.length ? Math.min(...oldest) : null,
    newest: newest.length ? Math.max(...newest) : null,
  };
};
