/**
 * Values from the URL, from dropped files and from Nostr events are shown as the
 * text they are, also when they contain markup.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { strToU8, zipSync } from 'fflate';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';

import { test, expect, relayIsReplayed } from './relay-fixture.mjs';
import {
  injectNip07Signer,
  waitForLoadingSpinnerHidden,
  waitForVerificationsUi,
} from './helpers.mjs';

/** Shows as text when handled right; as markup it leaves an image and sets window.markupRan. */
const markup = (name) => `<img src=x onerror=window.markupRan='${name}'>`;
const HASH = 'ab'.repeat(32);
const APP_ID = 'org.example.plain';
/** Its app label, version and package name are markup('label'), markup('version') and markup('package'). */
const MARKUP_APK = readFileSync(
  fileURLToPath(new URL('./fixtures/drop-area/markup-in-metadata.apk', import.meta.url)),
);

/**
 * The homepage writes the search from the link again when late data arrives, which undoes
 * a step that came just before. Repeats the step until its checks hold.
 */
async function untilItStays(step) {
  await expect(step).toPass({ timeout: 45_000 });
}

async function expectNoMarkup(page) {
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.markupRan)).toBeUndefined();
}

test.beforeEach(async ({ context }) => {
  // These tests need only the local site; no file may reach the upload server.
  await context.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (route) => route.abort());
});

test.describe('Values from the URL', () => {
  test('homepage search without a match', async ({ page }) => {
    const query = markup('query');
    await page.goto(`/?platform=allPlatforms&query-string=${encodeURIComponent(query)}`);

    await expect(page.locator('.wallet-placeholder > p')).toContainText(`No wallets match for "${query}" in`);
    await expectNoMarkup(page);
  });

  test('homepage search with matches and after a redirect to the last page', async ({ page }) => {
    await page.goto('/?platform=allPlatforms&query-string=zeus');
    const feedback = page.locator('.wallet-placeholder > p');
    await expect(feedback).toContainText(/Found \d+ wallets for "zeus" in/);

    const query = markup('query');
    await untilItStays(async () => {
      await page.evaluate((q) => window.generateFeedbackText([{}], 'allPlatforms', q), query);
      await expect(feedback).toContainText(`Found 1 wallets for "${query}" in`, { timeout: 1_000 });
    });
    await expectNoMarkup(page);

    await untilItStays(async () => {
      await page.evaluate((q) => window.generateFeedbackText([{}], 'allPlatforms', q, true), query);
      await expect(feedback).toContainText(`Your query for "${query}" in the`, { timeout: 1_000 });
      await expect(feedback.getByRole('link', { name: 'discord' })).toBeVisible({ timeout: 1_000 });
    });
    await expectNoMarkup(page);
  });

  test('homepage search with a percent sign or an unknown platform', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const placeholder = page.locator('.wallet-placeholder');
    const expectSearched = async (query) => {
      await expect(placeholder.locator('> p')).toContainText(new RegExp(`(for|query) "${query}" in`));
      await expect(placeholder).not.toContainText('Loading...');
      await expect(page.locator('.query-string')).toHaveValue(query);
      await expect(page.locator('.dropdown-platform > .selected')).toHaveAttribute('data', 'allPlatforms');
    };

    await page.goto('/?platform=allPlatforms&query-string=100%25');
    await expectSearched('100%');

    for (const platform of ['nosuch', 'no such >']) {
      await page.goto(`/?platform=${encodeURIComponent(platform)}&query-string=zeus`);
      await expectSearched('zeus');
    }

    await untilItStays(async () => {
      await page.locator('.query-string').fill('50%');
      await page.locator('.query-string').press('Enter');
      await expect(placeholder.locator('> p')).toContainText('"50%"', { timeout: 1_000 });
    });
    await expectSearched('50%');
    expect(new URL(page.url()).searchParams.get('query-string')).toBe('50%');
    expect(errors).toEqual([]);
  });

  test('asset page without a valid hash', async ({ page }) => {
    await page.goto(`/asset/?sha256=${encodeURIComponent('<u>no hash</u>')}`);
    await waitForVerificationsUi(page);
    await waitForLoadingSpinnerHidden(page);

    await expect(page.locator('#explanationText')).toHaveText('This link has no valid SHA256 hash.');
    await expect(page.locator('#sha256title')).toBeEmpty();
    await expect(page.locator('#registerAssetButton')).toBeHidden();

    await page.goto(`/asset/?sha256=${HASH}`);
    await expect(page.locator('#sha256title')).toHaveText(HASH);
  });

  for (const [name, appId, platform] of [
    ['app ID', markup('appId'), 'android'],
    ['platform', 'org.example', markup('platform')],
  ]) {
    test(`archived page with an unknown ${name}`, async ({ page }) => {
      await page.goto(`/archived/?appId=${encodeURIComponent(appId)}&platform=${encodeURIComponent(platform)}`);

      await expect(page.locator('#archived-wallet-container p'))
        .toHaveText(`No archived wallet found with appId="${appId}" and platform="${platform}".`);
      await expectNoMarkup(page);
    });
  }
});

test.describe('Values from Nostr events on the new verification page', () => {
  test.skip(!relayIsReplayed, 'adds events to the fake relay');

  const author = generateSecretKey();
  const sign = (kind, tags, content) => finalizeEvent({
    kind, created_at: Math.floor(Date.now() / 1000) - 100, tags, content,
  }, author);
  const verificationWith = (tags) => sign(30301, [
    ['d', 'e2e-plain-text'], ['i', APP_ID], ['platform', 'android'], ['x', HASH], ...tags,
  ], JSON.stringify({ description: 'd', content: 'c' }));
  const scriptNamed = (name) => sign(1337, [
    ['name', name], ['extension', 'sh'], ['size', '5'], ['content-type', 'text/plain'],
  ], Buffer.from('hello').toString('base64'));

  async function openForEditing(page, verification) {
    await injectNip07Signer(page);
    await page.goto(`/new_verification/?verificationEventId=${verification.id}&action=edit`);
    await waitForVerificationsUi(page);
    await expect(page.locator('#appId')).toHaveValue(APP_ID);
    await waitForLoadingSpinnerHidden(page);
  }

  test('attached file name', async ({ page, relay }) => {
    const script = scriptNamed(markup('attachment'));
    const verification = verificationWith([
      ['version', '1.0'], ['status', 'reproducible'], ['file-attachment', script.id],
    ]);
    relay.add.push(verification, script);
    await openForEditing(page, verification);

    await expect(page.locator('#fileList .file-item')).toContainText(markup('attachment'));
    await expectNoMarkup(page);
  });

  test('output file name', async ({ page, relay }) => {
    const verification = verificationWith([
      ['version', '1.0'], ['status', 'reproducible'], ['output-file', markup('output'), HASH],
    ]);
    relay.add.push(verification);
    await openForEditing(page, verification);

    await expect(page.locator('#blossomFileList .file-item')).toContainText(markup('output'));
    await expectNoMarkup(page);
  });

  test('a hash tag that is no hash is left out', async ({ page, relay }) => {
    const notAHash = markup('hash').padEnd(64);
    expect(notAHash).toHaveLength(64);
    const verification = verificationWith([
      ['version', '1.0'], ['status', 'reproducible'], ['x', notAHash],
    ]);
    relay.add.push(verification);
    await openForEditing(page, verification);

    await expect(page.locator('#hashList .hash-item-hash')).toHaveText([HASH]);
    await expectNoMarkup(page);
  });

  test('scripts offered for reuse', async ({ page, relay }) => {
    const script = scriptNamed(markup('script'));
    const verification = verificationWith([
      ['version', '1.0'], ['status', 'reproducible'], ['file-attachment', script.id],
    ]);
    relay.add.push(verification, script);
    await page.goto('/new_verification/');
    await waitForVerificationsUi(page);
    await waitForLoadingSpinnerHidden(page);
    await page.locator('#scriptUsage').selectOption('reuse');
    await page.locator('#appId').fill(APP_ID);

    const item = page.locator('#availableScriptsList .script-item');
    await expect(item).toContainText(
      `${markup('script')}.sh (0.0 KB) - (from verification for ${APP_ID} v1.0 - reproducible) - by`,
    );
    await expect(item.locator('a.pubkey-link')).toBeVisible();
    await expectNoMarkup(page);
  });
});

test.describe('Values from dropped files', () => {
  async function drop(page, path, name, buffer) {
    await page.goto(path);
    await waitForVerificationsUi(page);
    await page.locator('.fileElems').first()
      .setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
    const result = page.locator('.drop-area-textbox').first();
    await expect(result).toContainText('SHA-256:');
    return result;
  }

  for (const path of ['/', '/verifications/']) {
    test(`APK metadata and file name on ${path}`, async ({ page }) => {
      const result = await drop(page, path, `${markup('file')}.apk`, MARKUP_APK);

      await expect(result.locator('h3')).toHaveText(markup('label'));
      await expect(result).toContainText(`App ID: ${markup('package')}`);
      await expect(result).toContainText(`Version: ${markup('version')}`);
      await expect(result).toContainText(`File: ${markup('file')}.apk`);
      await expectNoMarkup(page);
    });

    test(`names of a ZIP and the APKs in it on ${path}`, async ({ page }) => {
      const zip = Buffer.from(zipSync({
        'base.apk': new Uint8Array(MARKUP_APK),
        [`${markup('entry')}.apk`]: strToU8('not an APK'),
      }));
      const result = await drop(page, path, `${markup('archive')}.zip`, zip);

      await expect(result).toContainText(`Archive: ${markup('archive')}.zip`);
      await expect(result).toContainText(`${markup('entry')}.apk (`);
      await expectNoMarkup(page);
    });

    test(`registering a file with quotes in its name on ${path}`, async ({ page }) => {
      const name = "a'-(window.markupRan='name')-'\".bin";
      const result = await drop(page, path, name, Buffer.from('test'));
      await expect(result).toContainText(`File: ${name}`);
      expect(new URL(await result.getByRole('link', { name: 'Create a verification' }).evaluate((a) => a.href))
        .searchParams.get('fileName')).toBe(name);

      // The upload server is out of reach here, so the click ends in the upload error.
      await result.getByRole('link', { name: 'Register this new asset' }).click();
      await expect(page.getByText('It was impossible to upload the file to our server.')).toBeVisible();
      await expectNoMarkup(page);
    });
  }

  test('files handed over to the new asset page', async ({ page }) => {
    await page.addInitScript((files) => {
      sessionStorage.setItem('wsPendingAssetFiles', JSON.stringify(files));
    }, [
      { sha256: markup('hash'), fileName: 'no-hash.apk' },
      { sha256: HASH, fileName: markup('file') },
    ]);
    await page.goto('/new_asset/');
    await waitForVerificationsUi(page);
    await waitForLoadingSpinnerHidden(page);

    await expect(page.locator('.file-item-hash')).toHaveText([HASH]);
    await expect(page.locator('.file-item-name-input')).toHaveValue(markup('file'));
    await expectNoMarkup(page);
  });

  for (const [label, platformTags, path] of [
    ['a host as platform', [['platform', '/a.example']], '/%2Fa.example/app.zeusln.zeus/'],
    ['an empty platform', [['platform', '']], '/mobile/app.zeusln.zeus/'],
    ['no platform', [], '/mobile/app.zeusln.zeus/'],
  ]) {
    test(`the link to the wallet page stays on this site with ${label}`, async ({ page, relay }) => {
      test.skip(!relayIsReplayed, 'adds events to the fake relay');
      const file = Buffer.from(`plain text values, ${label}`);
      relay.add.push(finalizeEvent({
        kind: 30301,
        created_at: Math.floor(Date.now() / 1000) - 100,
        tags: [
          ['d', 'e2e-plain-text-platform'], ['i', 'app.zeusln.zeus'], ['version', '1.0'],
          ...platformTags, ['status', 'reproducible'],
          ['x', createHash('sha256').update(file).digest('hex')],
        ],
        content: JSON.stringify({ description: 'd', content: 'c' }),
      }, generateSecretKey()));
      const result = await drop(page, '/', 'file.bin', file);

      await expect(result).toContainText('App ID: app.zeusln.zeus');
      const link = result.getByRole('link', { name: 'ZEUS Wallet page' });
      const { origin, pathname } = await link.evaluate((a) => ({ origin: a.origin, pathname: a.pathname }));
      expect(origin).toBe(new URL(page.url()).origin);
      expect(pathname).toBe(path);
      await expectNoMarkup(page);
    });
  }
});
