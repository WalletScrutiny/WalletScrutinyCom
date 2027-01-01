import { verifyEvent } from 'nostr-tools/pure';

import { test, expect, relayIsReplayed } from './relay-fixture.mjs';

import {
  attachConsoleGuards,
  injectNip07Signer,
  waitForVerificationsUi,
  assertQrCodeCanvasRendered,
} from './helpers.mjs';

/** Hex pubkey for Danny (approved build verifier with Lightning address). */
const VERIFIER_PUBKEY_HEX = '1f9e547c2f31942623b8ad1d07713282e8640fd8cf474e9f79f18ace8af216ed';
const VERIFIER_PAGE_PATH = `/verifier/?pubkey=${VERIFIER_PUBKEY_HEX}`;

const ZEUS_VERIFICATION_PATH =
  '/mobile/app.zeusln.zeus/#verificationId=e0d4f6afce7bff841dd6ed6a4d158baf9c98a5a547581e0969087202e6b248c9';

const LNURL_CALLBACK = 'https://lnurl.test/callback';

/**
 * Answer the two Lightning address calls (LNURL-pay spec, invoice) in place of the
 * verifier's wallet service. Returns the URLs of the invoice requests.
 */
async function serveLightningAddress(page) {
  const invoiceRequests = [];
  const headers = { 'access-control-allow-origin': '*' };
  await page.route('**/.well-known/lnurlp/*', (route) => route.fulfill({
    headers,
    json: { tag: 'payRequest', callback: LNURL_CALLBACK, minSendable: 1000, maxSendable: 100_000_000, allowsNostr: true },
  }));
  await page.route(`${LNURL_CALLBACK}?*`, (route) => {
    invoiceRequests.push(new URL(route.request().url()));
    return route.fulfill({ headers, json: { pr: `lnbc10u1${'q'.repeat(250)}` } });
  });
  return invoiceRequests;
}

/** `relay sub-id` of every message of `type` whose REQ asked for zap receipts (kind 9735). */
function zapReceiptSubscriptions(relay, type) {
  const requested = new Set(relay.log
    .filter(({ message }) => message[0] === 'REQ' && message[2]?.kinds?.includes(9735))
    .map(({ url, message }) => `${url} ${message[1]}`));
  return relay.log
    .filter(({ message }) => message[0] === type)
    .map(({ url, message }) => `${url} ${message[1]}`)
    .filter(key => requested.has(key))
    .sort();
}

test.describe('Verification modal zap receipts', () => {
  test('closing the modal closes its zap-receipt subscription', async ({ page, relay }) => {
    test.skip(!relayIsReplayed, 'reads the requests the fake relay received');

    await page.goto(ZEUS_VERIFICATION_PATH);
    await waitForVerificationsUi(page);
    await expect(page.locator('#verificationModal')).toBeVisible({ timeout: 60_000 });

    await expect.poll(() => zapReceiptSubscriptions(relay, 'REQ').length).toBeGreaterThan(0);
    expect(zapReceiptSubscriptions(relay, 'CLOSE')).toEqual([]);

    await page.locator('#closeModal').click();
    await expect(page.locator('#verificationModal')).toBeHidden();
    await expect.poll(() => zapReceiptSubscriptions(relay, 'CLOSE')).toEqual(zapReceiptSubscriptions(relay, 'REQ'));
  });
});

test.describe('Verifier zap flow', () => {
  test('shows a QR code after selecting 1K and sending a zap', async ({ page, relay }, testInfo) => {
    const assertNoConsoleErrors = attachConsoleGuards(testInfo, page);
    await injectNip07Signer(page);
    const invoiceRequests = await serveLightningAddress(page);

    await page.goto(VERIFIER_PAGE_PATH);
    await waitForVerificationsUi(page);

    const zapButton = page.getByRole('button', { name: 'Zap this verifier' });
    await expect(zapButton).toBeVisible({ timeout: 60_000 });
    await expect(zapButton).toBeEnabled();

    await zapButton.click();

    const modal = page.locator('.zap-modal');
    await expect(modal).toBeVisible();
    await modal.locator('.zap-amounts button', { hasText: '1K' }).click();
    await modal.locator('#zapSendBtn').click();

    const qrSection = modal.locator('#zapQR.active');
    await expect(qrSection).toBeVisible({ timeout: 60_000 });

    const qrCanvas = modal.locator('#zapQRCode');
    await expect(qrCanvas).toBeVisible();
    await assertQrCodeCanvasRendered(qrCanvas);

    const zapError = modal.locator('#zapError');
    await expect(zapError).toBeEmpty();

    // Wallet services refuse a zap request whose signature does not fit its content.
    expect(invoiceRequests).toHaveLength(1);
    expect(invoiceRequests[0].searchParams.get('amount')).toBe('1000000');
    const zapRequest = JSON.parse(invoiceRequests[0].searchParams.get('nostr'));
    expect(verifyEvent(zapRequest)).toBe(true);
    expect(zapRequest.kind).toBe(9734);
    expect(zapRequest.tags.map(([name]) => name).sort()).toEqual(['amount', 'e', 'p', 'relays']);
    expect(zapRequest.tags).toContainEqual(['p', VERIFIER_PUBKEY_HEX]);

    if (relayIsReplayed) {
      // Giving up on the invoice stops waiting for its receipt.
      await expect.poll(() => zapReceiptSubscriptions(relay, 'REQ').length).toBeGreaterThan(0);
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
      await expect.poll(() => zapReceiptSubscriptions(relay, 'CLOSE')).toEqual(zapReceiptSubscriptions(relay, 'REQ'));
    }

    assertNoConsoleErrors();
  });
});
