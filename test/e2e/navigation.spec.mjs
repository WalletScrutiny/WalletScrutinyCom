import { test, expect } from './relay-fixture.mjs';

import {
  attachConsoleGuards,
  waitForNostrAssetInformation,
  waitForVerificationsUi,
  assertNoLoadingSpinnerVisible,
} from './helpers.mjs';

test.describe('Navigation and read-only pages', () => {
  test('wallet review page shows analysis content and build verifications', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/mobile/app.zeusln.zeus/');

    await expect(page.locator('h1.page__title')).toContainText(/zeus/i);
    await expect(page.locator('.app-review, .page__content').first()).toBeVisible();

    await waitForVerificationsUi(page);
    await waitForNostrAssetInformation(page);

    const buildVerifications = page.locator('#buildVerifications-android');
    await expect(buildVerifications.locator('.bv-versions .bv-stone').first()).toBeVisible({ timeout: 60_000 });
    await expect(buildVerifications.locator('.bv-stone[aria-pressed="true"]')).toHaveCount(1);

    const selectedVersion = buildVerifications.locator('.bv-who');
    await expect(selectedVersion.locator('.bv-caption')).toContainText(/verifications for zeus/i);
    await expect(selectedVersion.locator('.bv-row').first()).toBeVisible();

    // Zeus ships alphas, betas and rcs, all older than its newest release, so none gets a stone.
    await expect(buildVerifications.locator('.bv-stone--small')).toHaveCount(0);

    await assertNoLoadingSpinnerVisible(page);
    assertNoConsoleErrors();
  });

  test('menu links hide in a narrow window and return in a wide one', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);
    const visibleLinks = page.locator('#site-nav .visible-links > *');
    const toggle = page.locator('#site-nav .greedy-nav__toggle');

    await page.goto('/about/');
    const linksAtFullWidth = await visibleLinks.count();
    expect(linksAtFullWidth).toBeGreaterThan(0);

    for (const width of [390, 240]) {
      await page.setViewportSize({ width, height: 720 });
      await expect(visibleLinks).toHaveCount(0);
      await expect(toggle).toBeVisible();

      await page.setViewportSize({ width: 1280, height: 720 });
      await expect(visibleLinks).toHaveCount(linksAtFullWidth);
      await expect(toggle).toBeHidden();
    }

    assertNoConsoleErrors();
  });

  test('methodology page loads static documentation', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/methodology/');

    await expect(page.locator('h1.page__title')).toContainText(/methodology/i);
    await expect(page.locator('.tabulation .tab').first()).toBeVisible();
    await expect(page.locator('.tab-payloads .tab-container').first()).not.toBeEmpty();

    assertNoConsoleErrors();
  });

  test('about page loads team information', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/about/');

    await expect(page.locator('h1').first()).toContainText(/transparency/i);
    await expect(page.getByRole('heading', { name: /meet our core team/i })).toBeVisible();

    assertNoConsoleErrors();
  });

  test('android app page links the stores and the footer reaches it', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/androidApp/');

    await expect(page.locator('h1.page__title')).toContainText(/android app/i);

    await expect(page.getByRole('link', { name: /zapstore/i })).toHaveAttribute('href', 'https://zapstore.dev/apps/com.walletscrutiny.ng_app');
    await expect(page.getByRole('link', { name: /download from gitlab/i })).toHaveAttribute('href', 'https://gitlab.com/walletscrutiny/walletscrutinyandroid/-/releases/permalink/latest');

    const footerLink = page.locator('.site-footer__social a[href$="/androidApp/"]');
    await expect(footerLink).toHaveAttribute('aria-label', 'Android app');
    await expect(footerLink.locator('svg.ws-icon-android use')).toHaveAttribute('href', /#android$/);

    assertNoConsoleErrors();
  });

  test('source-available wallet review links the android app', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/mobile/com.mycelium.wallet/');

    const appLink = page.locator('.distribution-store-links a[href$="/androidApp/"]');
    await expect(appLink).toHaveText(/check your version/i);
    await expect(appLink.locator('svg.ws-icon-android')).toBeVisible();

    const storeLinks = page.locator('.distribution-store-links:has(a[href$="/androidApp/"]) a');
    const linkCount = await storeLinks.count();
    expect(linkCount).toBeGreaterThan(1);
    await expect(storeLinks.nth(linkCount - 1)).toHaveAttribute('href', /\/androidApp\/$/);

    assertNoConsoleErrors();
  });
});
