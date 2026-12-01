import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';

import { test, expect, relayIsReplayed } from './relay-fixture.mjs';

import { waitForVerificationsUi } from './helpers.mjs';

// The fixture has six reproducible ZEUS verifications, all from before its newest asset events.
const ZEUS_PATH = '/mobile/app.zeusln.zeus/';
const ZEUS_VERIFICATIONS = 6;
// Two of them verify pre-releases a release has since overtaken, which get no stone.
const ZEUS_VERIFIED_STONES = 4;

/** Deletes the app's verifications from IndexedDB and keeps everything else, assets included. */
function dropCachedVerifications(page, appId) {
  return page.evaluate((appId) => new Promise((resolve, reject) => {
    const open = indexedDB.open('WalletScrutinyDB');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const transaction = open.result.transaction('events', 'readwrite');
      let deleted = 0;
      transaction.objectStore('events').openCursor().onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor) return;
        const { kind, tags } = cursor.value;
        if (kind === window.verificationKind && tags?.some(tag => tag[0] === 'i' && tag[1] === appId)) {
          cursor.delete();
          deleted += 1;
        }
        cursor.continue();
      };
      transaction.oncomplete = () => resolve(deleted);
      transaction.onerror = () => reject(transaction.error);
    };
  }), appId);
}

/** Distinct verifications and apps in the site-wide data (search, homepage grid, top verifiers). */
function siteWideCounts(page) {
  return page.evaluate(() => {
    const verifications = new Set();
    const apps = new Set();
    for (const group of window.allAssetInformation?.verifications?.values() ?? []) {
      for (const verification of group) {
        verifications.add(verification.id);
        apps.add(verification.tags.find(tag => tag[0] === 'i')?.[1]);
      }
    }
    return { verifications: verifications.size, apps: apps.size };
  });
}

/** Whether the site-wide data lists the verification; null while the page has no data yet. */
function siteWideHas(page, verificationId) {
  return page.evaluate((verificationId) => {
    const groups = window.allAssetInformation?.verifications;
    if (!groups) return null;
    return [...groups.values()].some(group => group.some(verification => verification.id === verificationId));
  }, verificationId);
}

/** Whether the cache holds the event. */
function isCached(page, eventId) {
  return page.evaluate((eventId) => new Promise((resolve, reject) => {
    const open = indexedDB.open('WalletScrutinyDB');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction('events', 'readonly').objectStore('events').get(eventId);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        db.close();
        resolve(Boolean(request.result));
      };
    };
  }), eventId);
}

function fullSyncAt(page) {
  return page.evaluate(() => Number(localStorage.getItem('walletScrutinyFullSyncAt')));
}

// A site admin reported this Bitkey verification as incorrect; both events are in the fixture.
const REPORTED_VERIFICATION = '6457c1196999b457aabd9899400dbd499a8e7f8bfd3525e8ddf42269fcc07b7a';
const CACHE_NAME = 'WalletScrutinyDB';
const OLD_EVENT_ID = 'f'.repeat(64);
const OLD_PROFILE_PUBKEY = 'a'.repeat(64);

/** A page of the site's origin without its scripts, to prepare the browser's storage on. */
async function gotoBlankPage(page) {
  await page.route('**/blank.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' }));
  await page.goto('/blank.html');
}

/**
 * The cache as an older site left it: version 4 (before the appId index) or
 * version 5, here with one event and one profile, and a marker that says the
 * whole history was fetched a minute ago. `keepOpen` holds the connection like a
 * tab that still runs the older site.
 */
function createOlderCache(page, version, { keepOpen = false } = {}) {
  return page.evaluate(({ name, version, eventId, pubkey, keepOpen }) => new Promise((resolve, reject) => {
    localStorage.setItem('walletScrutinyFullSyncAt', String(Math.floor(Date.now() / 1000) - 60));
    const open = indexedDB.open(name, version);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => {
      const events = open.result.createObjectStore('events', { keyPath: 'id' });
      events.createIndex('kind_createdAt', ['kind', 'created_at']);
      events.createIndex('pubkey', 'pubkey');
      if (version === 4) {
        events.createIndex('created_at', 'created_at');
        events.createIndex('kind', 'kind');
      } else {
        events.createIndex('appId', 'appId');
      }
      open.result.createObjectStore('profiles', { keyPath: 'pubkey' }).createIndex('cached_at', 'cached_at');
    };
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction(['events', 'profiles'], 'readwrite');
      transaction.objectStore('events').put({
        id: eventId, kind: 30301, pubkey, created_at: 1750000000, sig: '', appId: 'old.cache',
        tags: [['i', 'old.cache'], ['x', 'e'.repeat(64)], ['status', 'reproducible']],
        content: '{"description":"","content":""}',
      });
      transaction.objectStore('profiles').put({ pubkey, profile: { name: 'kept' }, cached_at: 1, cache_version: 0 });
      transaction.onerror = () => reject(transaction.error);
      transaction.oncomplete = () => {
        if (keepOpen) {
          window.olderSiteCache = db;
        } else {
          db.close();
        }
        resolve();
      };
    };
  }), { name: CACHE_NAME, version, eventId: OLD_EVENT_ID, pubkey: OLD_PROFILE_PUBKEY, keepOpen });
}

/** Version and content of the cache: the events store's indexes, and whether the old event and profile are there. */
function inspectCache(page) {
  return page.evaluate(({ name, eventId, pubkey }) => new Promise((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction(['events', 'profiles'], 'readonly');
      const events = transaction.objectStore('events');
      const oldEvent = events.get(eventId);
      const oldProfile = transaction.objectStore('profiles').get(pubkey);
      transaction.oncomplete = () => {
        const result = {
          version: db.version,
          indexes: [...events.indexNames],
          hasOldEvent: Boolean(oldEvent.result),
          hasOldProfile: Boolean(oldProfile.result),
        };
        db.close();
        resolve(result);
      };
    };
  }), { name: CACHE_NAME, eventId: OLD_EVENT_ID, pubkey: OLD_PROFILE_PUBKEY });
}

/** The `since` of each site-wide verification REQ (one kind, no app, hash or author) in the log. */
function siteWideVerificationSinces(relay, verificationKind) {
  return relay.log
    .filter(({ message }) => message[0] === 'REQ')
    .map(({ message }) => message[2])
    .filter(filter => filter.kinds?.length === 1 && filter.kinds[0] === verificationKind
      && !filter['#i'] && !filter['#x'] && !filter.authors && !filter.ids)
    .map(filter => filter.since);
}

test.describe('Verification cache', () => {
  test('the site-wide load has every app after a first visit on an app page', async ({ page, context }) => {
    await page.goto('/');
    // A new browser has no cache to paint from, so the first value is the whole history.
    await page.waitForFunction(() => window.allAssetInformation);
    const everything = await siteWideCounts(page);
    expect(everything.apps).toBeGreaterThan(50);

    const cdp = await context.newCDPSession(page);
    await cdp.send('Storage.clearDataForOrigin', { origin: new URL(page.url()).origin, storageTypes: 'all' });

    // The app page stores the app's own events in the empty cache.
    await page.goto(ZEUS_PATH);
    await waitForVerificationsUi(page);
    await expect(page.locator('#buildVerifications-android .bv-stone--crystal')).not.toHaveCount(0);

    await page.goto('/');
    await expect.poll(() => siteWideCounts(page)).toEqual(everything);
    await page.reload();
    await expect.poll(() => siteWideCounts(page)).toEqual(everything);
  });

  test('a later visit asks the relay only for the time since the last full load', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'reads the requests the fake relay received');

    await page.goto('/');
    await expect.poll(() => fullSyncAt(page)).toBeGreaterThan(0);
    const syncedAt = await fullSyncAt(page);
    const verificationKind = await page.evaluate(() => window.verificationKind);
    const firstVisit = siteWideVerificationSinces(relay, verificationKind);
    expect(firstVisit).toHaveLength(1);
    expect(firstVisit[0]).toBeLessThan(syncedAt - 365 * 86400);

    relay.log.length = 0;
    await page.reload();
    await expect.poll(() => siteWideVerificationSinces(relay, verificationKind)).toEqual([syncedAt - 14 * 86400]);
  });

  test('a load the relay did not finish is not taken for a full one', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'makes the fake relay drop a request');

    // The site-wide asset request is the one that names many apps.
    relay.drop = (filters) => filters.some(filter => filter['#i']?.length > 1);
    await page.goto('/');
    await page.waitForFunction(() => window.allAssetInformation);
    expect(await fullSyncAt(page)).toBe(0);

    relay.drop = null;
    relay.log.length = 0;
    await page.reload();
    await expect.poll(() => fullSyncAt(page)).toBeGreaterThan(0);
    const verificationKind = await page.evaluate(() => window.verificationKind);
    const [since] = siteWideVerificationSinces(relay, verificationKind);
    expect(since).toBeLessThan(await fullSyncAt(page) - 365 * 86400);
  });

  test('a verification its author deleted leaves the cache and the result', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'adds events to the fake relay');

    const author = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const verification = finalizeEvent({
      kind: 30301,
      created_at: now - 120,
      tags: [
        ['d', 'e2e-deleted-verification'], ['i', 'app.zeusln.zeus'], ['version', '0.0.1'], ['platform', 'android'],
        ['x', 'd'.repeat(64)], ['status', 'reproducible'], ['client', 'WalletScrutiny.com'], ['c', 'walletscrutiny'],
      ],
      content: JSON.stringify({ description: '', content: '' }),
    }, author);
    relay.add.push(verification);

    await page.goto('/');
    await expect.poll(() => siteWideHas(page, verification.id)).toBe(true);
    expect(await isCached(page, verification.id)).toBe(true);

    // The author deletes it: the relay drops the event and keeps the request.
    relay.gone.add(verification.id);
    relay.add.unshift(finalizeEvent({
      kind: 5, created_at: now - 60, tags: [['e', verification.id], ['k', '30301']], content: '',
    }, author));

    // The page paints from the cache, which still has it. The load that follows must not.
    await page.reload();
    await expect.poll(() => siteWideHas(page, verification.id)).toBe(false);
    expect(await isCached(page, verification.id)).toBe(false);
  });

  test('a request to delete another author\'s verification changes nothing', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'adds events to the fake relay');

    const now = Math.floor(Date.now() / 1000);
    const verification = finalizeEvent({
      kind: 30301,
      created_at: now - 120,
      tags: [
        ['d', 'e2e-kept-verification'], ['i', 'app.zeusln.zeus'], ['version', '0.0.2'], ['platform', 'android'],
        ['x', 'c'.repeat(64)], ['status', 'reproducible'], ['client', 'WalletScrutiny.com'], ['c', 'walletscrutiny'],
      ],
      content: JSON.stringify({ description: '', content: '' }),
    }, generateSecretKey());
    relay.add.push(verification);

    await page.goto('/');
    await expect.poll(() => siteWideHas(page, verification.id)).toBe(true);
    const syncedAt = await fullSyncAt(page);
    // The marker counts seconds: the next load has to start in a later one to show in it.
    await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(syncedAt);

    // The relay does not send the verification again, so only the cache can still have it.
    relay.gone.add(verification.id);
    relay.add.unshift(finalizeEvent({
      kind: 5, created_at: now - 60, tags: [['e', verification.id], ['k', '30301']], content: '',
    }, generateSecretKey()));
    relay.log.length = 0;

    // The marker is written after the deletion requests were applied.
    await page.reload();
    await expect.poll(() => fullSyncAt(page)).toBeGreaterThan(syncedAt);
    expect(relay.log.filter(({ message }) => message[0] === 'REQ' && message[2].kinds?.includes(5))).toHaveLength(1);
    expect(await isCached(page, verification.id)).toBe(true);
  });

  test('a verification an admin reported is left out, with one request for the reports', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'reads what the pages asked the fake relay');

    await page.goto('/');
    await expect.poll(() => fullSyncAt(page)).toBeGreaterThan(0);
    expect(await siteWideHas(page, REPORTED_VERIFICATION)).toBe(false);

    // The way its app page asks: a second load on the same page.
    const shown = await page.evaluate(async (appId) => {
      const info = await window.getAllAssetInformation({ appId });
      return [...info.verifications.values()].flat().map(verification => verification.id);
    }, 'world.bitkey.app');
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).not.toContain(REPORTED_VERIFICATION);
    // The relay did send it: it is the report that keeps it out.
    expect(await isCached(page, REPORTED_VERIFICATION)).toBe(true);

    // Opinion decisions are the same kind; the verification reports are asked for by reason.
    const reportFilters = relay.log
      .filter(({ message }) => message[0] === 'REQ')
      .map(({ message }) => message[2])
      .filter(filter => filter.kinds?.includes(1984) && filter['#r']?.includes('incorrect'));
    expect(reportFilters).toHaveLength(1);
    expect(reportFilters[0]['#e']).toBeUndefined();
  });

  test('a link to a verification an admin reported does not leave its modal open', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'reads what the pages asked the fake relay');

    await page.goto(`/mobile/world.bitkey.app/#verificationId=${REPORTED_VERIFICATION}`);
    // The link opens the modal from a fetch by id, before the tables have their data.
    await expect.poll(() => relay.log.some(({ message }) => message[0] === 'REQ' && message[2].ids?.includes(REPORTED_VERIFICATION))).toBe(true);
    await waitForVerificationsUi(page);
    await page.waitForFunction(() => window.allAssetInformation);
    await expect(page.locator('#verificationModal')).toBeHidden();
  });

  test('an app page fetches verifications older than what other pages cached for it', async ({ page }) => {
    const verifiedStones = page.locator('#buildVerifications-android .bv-stone--crystal');

    await page.goto(ZEUS_PATH);
    await waitForVerificationsUi(page);
    await expect(verifiedStones).toHaveCount(ZEUS_VERIFIED_STONES);

    // What a browser holds after the site-wide sync stored the app's assets but not its verifications.
    expect(await dropCachedVerifications(page, 'app.zeusln.zeus')).toBe(ZEUS_VERIFICATIONS);

    await page.reload();
    await waitForVerificationsUi(page);
    await expect(verifiedStones).toHaveCount(ZEUS_VERIFIED_STONES);
  });

  test('an app page reads its events from the cache, each of them once', async ({ page }) => {
    await page.goto('/');
    await expect.poll(() => fullSyncAt(page)).toBeGreaterThan(0);

    // The cache now holds every app. Ask for one, the way its page does. A first
    // time so that the admin reports for this app are cached too, then for the comparison.
    const { cached, final } = await page.evaluate(async (appId) => {
      const idsPerHash = (map) => [...map.entries()].map(([hash, events]) => [hash, events.map(event => event.id).sort()]).sort();
      const summary = (info) => ({ assets: idsPerHash(info.assets), verifications: idsPerHash(info.verifications) });
      await window.getAllAssetInformation({ appId });
      let cached = null;
      const final = await window.getAllAssetInformation({
        appId,
        onCachedDataLoaded: (info) => {
          cached = summary(info);
        },
      });
      return { cached, final: summary(final) };
    }, 'app.zeusln.zeus');

    expect(cached.verifications.flatMap(([, ids]) => ids)).toHaveLength(ZEUS_VERIFICATIONS);
    expect(cached.assets.length).toBeGreaterThan(0);
    // The relay sends the cached events again: the result must not list them twice.
    expect(final).toEqual(cached);
    for (const [, ids] of [...final.assets, ...final.verifications]) {
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  // 4: before the appId index. 5: with what the removed background sync stored.
  for (const version of [4, 5]) {
    test(`a version ${version} cache is dropped and filled again`, async ({ page, context }) => {
      await page.goto('/');
      await page.waitForFunction(() => window.allAssetInformation);
      const everything = await siteWideCounts(page);

      const cdp = await context.newCDPSession(page);
      await cdp.send('Storage.clearDataForOrigin', { origin: new URL(page.url()).origin, storageTypes: 'all' });
      await gotoBlankPage(page);
      await createOlderCache(page, version);

      // An app page first: it puts its own events into the new cache. The old
      // marker must not make the site-wide load take that for the whole history.
      await page.goto(ZEUS_PATH);
      await waitForVerificationsUi(page);
      await expect(page.locator('#buildVerifications-android .bv-stone--crystal')).not.toHaveCount(0);

      await page.goto('/');
      await expect.poll(() => siteWideCounts(page)).toEqual(everything);
      const cache = await inspectCache(page);
      expect(cache.version).toBe(6);
      expect(cache.indexes).toContain('appId');
      expect(cache.hasOldEvent).toBe(false);
      expect(cache.hasOldProfile).toBe(true);
    });
  }

  test('a tab of the older site that holds the cache open does not stall the page', async ({ page, context }) => {
    const olderTab = await context.newPage();
    await gotoBlankPage(olderTab);
    await createOlderCache(olderTab, 4, { keepOpen: true });

    // The upgrade has to wait for the other tab, so this page works without a cache.
    await page.goto('/');
    await page.waitForFunction(() => window.allAssetInformation);
    expect((await siteWideCounts(page)).apps).toBeGreaterThan(50);

    // Once that tab is gone the cache is upgraded and filled.
    await olderTab.close();
    const reloadedAt = Math.floor(Date.now() / 1000);
    await page.reload();
    await expect.poll(() => fullSyncAt(page)).toBeGreaterThanOrEqual(reloadedAt);
    expect((await inspectCache(page)).version).toBe(6);
  });
});
