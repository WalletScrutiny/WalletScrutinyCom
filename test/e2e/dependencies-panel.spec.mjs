import { test, expect } from './relay-fixture.mjs';

import { injectNip07Signer, waitForVerificationsUi } from './helpers.mjs';

// The source analysis export is not part of the e2e build: these routes stand
// in for /api/source-analysis/. Every other file under it is a 404.
const APP = {
  schema: 1,
  appId: 'app.zeusln.zeus',
  aliases: [{ appId: 'app.zeusln.zeus', platform: 'android' }],
  releases: [{
    kind: 'release', ref: 'v0.0.1-e2e', commit: 'a1b2c3d4', analysedAt: '2026-10-01 00:00:00', status: 'ok',
    lockfiles: ['package-lock.json'],
    osv: { checked: 2, skipped: {} },
    dependencies: { total: 2, direct: 1, dev: 0, devUnknown: 0, byScope: { app: 2, build: 0, tests: 0, unknown: 0 }, byEcosystem: { npm: 2 }, tiers: {}, lockfiles: ['package-lock.json'] },
    vulnerabilities: { total: 1, bySeverity: { malicious: 0, critical: 0, high: 1, moderate: 0, low: 0, unknown: 0 }, packages: 1, byScope: { app: 1, build: 0, tests: 0, unknown: 0 } },
    advisories: [{ id: 'GHSA-e2e', severity: 'high', aliases: [], fixed: [], summary: '', ecosystem: 'npm', package: 'pkg', version: '1.0.0', direct: true, dev: false }],
  }],
  defaultBranch: null,
  // as the exporter writes it: no upstream hints or APK check to ask for, and the advisories' signals
  extra: {},
  signals: { date: '2026-10-16', epss: {}, kev: {}, published: { 'GHSA-e2e': '2026-10-01' } },
};

async function serveExport(page, index, app = APP) {
  const asked = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/dist\/dependencies-panel\.|\/assets\/css\/dependencies-steps\.css|\/api\/source-analysis\//.test(path)) asked.push(path);
  });
  await page.route('**/api/source-analysis/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/index.json')) return route.fulfill({ json: index });
    if (path.endsWith('/apps/app.zeusln.zeus.json')) return route.fulfill({ json: app });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  return asked;
}

test.describe('Dependencies panel', () => {
  test('a listing the export names fetches the panel and its styles and paints it', async ({ page }) => {
    const asked = await serveExport(page, { schema: 1, complete: true, apps: [{ appId: 'app.zeusln.zeus', aliases: [] }] });
    await page.goto('/mobile/app.zeusln.zeus/');

    const panel = page.locator('#dependencies-android');
    await expect(panel).toBeVisible({ timeout: 60_000 });
    // The panel has its own version row, of the releases the export checked,
    // and opens on the newest; "Every version" above does not list it.
    await expect(panel.locator('.bv-versions .bv-stone[aria-pressed="true"]')).toHaveText('0.0.1-e2e');
    await expect(panel).toContainText('Checked release v0.0.1-e2e');
    await expect(page.locator('#buildVerifications-android .bv-stone[data-version-key="0.0.1-e2e"]')).toHaveCount(0);
    await expect(page.locator('#dependencies-iphone')).toBeHidden();
    expect(asked.filter(path => path.includes('/dist/dependencies-panel.'))).toHaveLength(1);
    // styled by the stylesheet linked with the chunk
    expect(asked.filter(path => path.endsWith('/dependencies-steps.css'))).toHaveLength(1);
    // one card: the version row inside it has no box of its own
    await expect(panel).toHaveCSS('border-radius', '14px');
    await expect(panel.locator('.bv-versions')).toHaveCSS('border-top-width', '0px');
    // both steps read one copy of the app file, which brings its signals and names no other file
    // the severity lines are in each row twice: under the advisory link (desktop) and in the phone card's own cell
    await expect(panel.locator('.dp-td-advisory .dp-published')).toHaveText('public since 2026-10-01');
    expect(asked.filter(path => path.startsWith('/api/source-analysis/'))).toEqual(['/api/source-analysis/index.json', '/api/source-analysis/apps/app.zeusln.zeus.json']);
  });

  test('the version row opens scrolled to the newest release', async ({ page }) => {
    const releases = Array.from({ length: 20 }, (_, i) => ({ ...APP.releases[0], ref: `v1.${19 - i}.0` }));
    await serveExport(page, { schema: 1, complete: true, apps: [{ appId: 'app.zeusln.zeus', aliases: [] }] }, { ...APP, releases });
    await page.goto('/mobile/app.zeusln.zeus/');

    const river = page.locator('#dependencies-android .bv-river');
    await expect(river.locator('.bv-stone[aria-pressed="true"]')).toHaveText('1.19.0', { timeout: 60_000 });
    await expect.poll(() => river.evaluate(r => r.scrollWidth - r.clientWidth - r.scrollLeft)).toBeLessThan(2);
    expect(await river.evaluate(r => r.scrollWidth > r.clientWidth)).toBe(true);
  });

  test('a listing the export does not name fetches no panel, styles or app file', async ({ page }) => {
    const asked = await serveExport(page, { schema: 1, complete: true, apps: [] });
    await page.goto('/mobile/app.zeusln.zeus/');
    await waitForVerificationsUi(page);

    const painted = await page.evaluate(() => window.renderDependenciesPanel({
      host: document.getElementById('dependencies-android'), appId: 'app.zeusln.zeus', platform: 'android',
    }));
    expect(painted).toBeNull();
    await expect(page.locator('.dependencies-step').first()).toBeHidden();
    expect(asked).toEqual(['/api/source-analysis/index.json']);
  });

  test('the statement dialog offers "every wallet" only for a library in this wallet', async ({ page }) => {
    await injectNip07Signer(page);
    const release = APP.releases[0];
    const advisory = { ...release.advisories[0], dependants: ['lib'] };
    await serveExport(page, { schema: 1, complete: true, apps: [{ appId: 'app.zeusln.zeus', aliases: [] }] }, { ...APP, releases: [{ ...release, advisories: [advisory] }] });
    await page.goto('/mobile/app.zeusln.zeus/');

    const panel = page.locator('#dependencies-android');
    await expect(panel).toBeVisible({ timeout: 60_000 });
    const judge = panel.locator('.dp-judge');
    await expect(judge).toBeAttached();
    if (!(await judge.isVisible())) await panel.locator('.dp-details-link').click();
    await judge.click();

    const dialog = page.locator('.dp-dialog');
    const everywhere = dialog.locator('.dp-form__everywhere');
    // opens on the wallet's own use of the package: the form hides the box,
    // and the dialog's label styles must not bring it back
    await expect(dialog.locator('input[name="subject"][value="app:app.zeusln.zeus"]')).toBeChecked();
    await expect(everywhere).toBeHidden();
    await dialog.locator('input[name="subject"][value="via:npm:lib"]').check();
    await expect(everywhere).toBeVisible();
    await expect(everywhere).toContainText('I maintain lib');
    await dialog.locator('input[name="subject"][value="package"]').check();
    await expect(everywhere).toBeHidden();
    await expect(dialog.locator('.dp-form [hidden]:visible')).toHaveCount(0);
  });
});
