import { test, expect, relayIsReplayed } from './relay-fixture.mjs';

import { waitForVerificationsUi } from './helpers.mjs';

// The fixture has six reproducible ZEUS verifications, all from before its newest asset events.
const ZEUS_PATH = '/mobile/app.zeusln.zeus/';
const ZEUS_VERIFICATIONS = 6;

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

function fullSyncAt(page) {
  return page.evaluate(() => Number(localStorage.getItem('walletScrutinyFullSyncAt')));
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

  test('an app page fetches verifications older than what other pages cached for it', async ({ page }) => {
    const verifiedStones = page.locator('#buildVerifications-android .bv-stone--crystal');

    await page.goto(ZEUS_PATH);
    await waitForVerificationsUi(page);
    await expect(verifiedStones).toHaveCount(ZEUS_VERIFICATIONS);

    // What a browser holds after the site-wide sync stored the app's assets but not its verifications.
    expect(await dropCachedVerifications(page, 'app.zeusln.zeus')).toBe(ZEUS_VERIFICATIONS);

    await page.reload();
    await waitForVerificationsUi(page);
    await expect(verifiedStones).toHaveCount(ZEUS_VERIFICATIONS);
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
});
