import { test, expect } from './relay-fixture.mjs';

import {
  attachConsoleGuards,
  waitForNostrAssetInformation,
  waitForHomepageQueryApplied,
  measureHomepageSearchAfterDebounce,
  measureHomepagePagination,
  NOSTR_DATA_TIMEOUT_MS,
  HOMEPAGE_COMMON_SEARCH_MAX_MS,
  HOMEPAGE_PAGINATION_MAX_MS,
  assertNoLoadingSpinnerVisible,
} from './helpers.mjs';

test.describe('Homepage', () => {
  test('loads wallet grid with Nostr verification data', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/');

    await expect(page).toHaveTitle(/WalletScrutiny/i);
    await expect(page.locator('h1, .page__title').first()).toContainText(/wallet/i);

    await expect(page.locator('.AppDisplayCard').first()).toBeVisible({ timeout: 30_000 });

    await waitForNostrAssetInformation(page, NOSTR_DATA_TIMEOUT_MS);

    const verificationIndicators = page.locator('.AppDisplayCard .score').filter({
      hasText: /Reproducible|Not reproducible|Not verified|Failed to build|Source not found/i,
    });
    await expect(verificationIndicators.first()).toBeVisible({ timeout: NOSTR_DATA_TIMEOUT_MS });

    await assertNoLoadingSpinnerVisible(page);
    assertNoConsoleErrors();
  });

  test('filters wallets via the homepage search input', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/');
    await expect(page.locator('.AppDisplayCard').first()).toBeVisible({ timeout: 30_000 });
    await waitForNostrAssetInformation(page);

    const searchInput = page.locator('#homepageSearch .query-string');
    await searchInput.fill('mycelium');
    await page.waitForTimeout(600);

    await expect(page.locator('.AppDisplayCard').filter({ hasText: /mycelium/i }).first()).toBeVisible({
      timeout: 15_000,
    });

    const visibleCards = page.locator('.AppDisplayCard');
    const count = await visibleCards.count();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(12);

    assertNoConsoleErrors();
  });

  test('the search link at the top leads to the one search field', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/');
    await expect(page.locator('.AppDisplayCard').first()).toBeVisible({ timeout: 30_000 });
    await waitForNostrAssetInformation(page);

    // the wallet directory's field is the only one in the page body
    await expect(page.locator('#main input:visible')).toHaveCount(1);

    await page.locator('#homeIntroSearch').click();
    const directoryInput = page.locator('#homepageSearch .query-string');
    await expect(directoryInput).toBeFocused();
    await expect(page.locator('#wallet-directory .home-section__title')).toBeInViewport();

    await page.keyboard.type('mycelium');
    await waitForHomepageQueryApplied(page, 'mycelium');
    await expect(page.locator('.AppDisplayCard').filter({ hasText: /mycelium/i }).first()).toBeVisible({
      timeout: 15_000,
    });

    assertNoConsoleErrors();
  });

  test('the top of the page links the new features', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/');
    const links = page.locator('.home-features .home-feature');
    await expect(links).toHaveCount(3);

    // a card with two links is a box whose --card link covers it
    const hrefs = await links.evaluateAll((cards) => cards.map((card) => (card.matches('a') ? card : card.querySelector('.home-feature__link--card')).getAttribute('href')));
    expect(hrefs).toEqual(['/reproduced/', '/news/', '/androidApp/']);
    await expect(links.first().locator('a[href="/dependencies/#dependencies"]')).toHaveCount(1);
    hrefs.push('/dependencies/');
    for (const href of hrefs) {
      const response = await page.request.get(href);
      expect(response.status(), href).toBe(200);
    }

    assertNoConsoleErrors();
  });

  test('filters a common term within a performance budget', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/');
    await expect(page.locator('.AppDisplayCard').first()).toBeVisible({ timeout: 30_000 });
    await waitForNostrAssetInformation(page);
    await page.waitForFunction(() => window.allWalletsLoaded === true, null, { timeout: 30_000 });

    const searchInput = page.locator('#homepageSearch .query-string');
    await searchInput.fill('bit');
    const searchWorkMs = await measureHomepageSearchAfterDebounce(page, 'bit');

    expect(
      searchWorkMs,
      `homepage filter+render for "bit" after debounce took ${searchWorkMs}ms`,
    ).toBeLessThan(HOMEPAGE_COMMON_SEARCH_MAX_MS);

    await waitForHomepageQueryApplied(page, 'bit');

    const visibleCards = page.locator('.AppDisplayCard');
    expect(await visibleCards.count()).toBeGreaterThan(0);
    expect(await visibleCards.count()).toBeLessThanOrEqual(12);

    assertNoConsoleErrors();
  });

  test('paginates within a performance budget', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.goto('/?platform=allPlatforms&page=1');
    await expect(page.locator('.AppDisplayCard').first()).toBeVisible({ timeout: 30_000 });
    await waitForNostrAssetInformation(page);
    await page.waitForFunction(() => window.allWalletsLoaded === true, null, { timeout: 30_000 });

    await expect(page.locator('.pagination .click-target[data-index="1"]')).toBeVisible();

    const paginationMs = await measureHomepagePagination(page, 2);

    expect(
      paginationMs,
      `homepage pagination to page 2 with warm cache took ${paginationMs}ms`,
    ).toBeLessThan(HOMEPAGE_PAGINATION_MAX_MS);

    await expect(page).toHaveURL(/[?&]page=2(?:&|$)/);

    const visibleCards = page.locator('.AppDisplayCard');
    expect(await visibleCards.count()).toBeGreaterThan(0);
    expect(await visibleCards.count()).toBeLessThanOrEqual(12);

    assertNoConsoleErrors();
  });

  test('shows at most 6 wallet cards on mobile viewport', async ({ page }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await expect(page.locator('.AppDisplayCard').first()).toBeVisible({ timeout: 30_000 });
    await waitForNostrAssetInformation(page);
    await page.waitForFunction(() => window.allWalletsLoaded === true, null, { timeout: 30_000 });

    const visibleCards = page.locator('.AppDisplayCard');
    const count = await visibleCards.count();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(6);

    assertNoConsoleErrors();
  });
});
