import { test, expect } from './relay-fixture.mjs';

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

test.describe('Verification cache', () => {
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
});
