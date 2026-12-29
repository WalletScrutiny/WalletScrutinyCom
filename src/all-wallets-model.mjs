// The Wallets tab of /dependencies/: every reviewed product, one row each, in the homepage's verdict
// group (the `group` precompute-wallet-data.mjs gives it), with the verdict verifiers gave its newest
// verified version, from the published verifications (kind 30301). Found by name, narrowed to one
// platform, one group and, within a group, one verification verdict, and sorted.

import { getFirstTagValue } from './verifications_common.mjs';
import { normalizeVersionName, compareVersionNames } from './build-verifications-model.mjs';
import { walletIndex } from './reproduced-wallets-model.mjs';
import { oldestResultFirst } from './version-order.mjs';

// A version's verdict, best first: one reproduction outranks a failure elsewhere, the way the
// Asset Registry counts a file (assets-table-filters.mjs)
export const VERIFICATION_VERDICTS = ['reproducible', 'not_reproducible', 'ftbfs'];
// A product no verifier has published a verdict on
export const NOT_VERIFIED = 'none';
// A product whose verdict is in no homepage group
export const NO_GROUP = 'other';

export const WALLET_SORTS = {
  name: (a, b) => a.title.localeCompare(b.title),
  newest: (a, b) => (b.verification?.date ?? 0) - (a.verification?.date ?? 0) || WALLET_SORTS.name(a, b),
};

/**
 * [verifications]: kind-30301 events. Wallet (from [wallets], by any of its app IDs) → its newest
 * version with a verdict: { version, verdict, verifiers, against, date }, the verdict the best one
 * given, [verifiers] how many gave it, [against] how many gave another, [date] the last one.
 */
export function newestVerifications(verifications, wallets) {
  const index = walletIndex(wallets);
  const byVersion = new Map();
  for (const event of verifications) {
    const status = getFirstTagValue(event, 'status');
    const wallet = index.get(getFirstTagValue(event, 'i'));
    const version = normalizeVersionName(getFirstTagValue(event, 'version'));
    if (!VERIFICATION_VERDICTS.includes(status) || !wallet || !version) {
      continue;
    }
    let versions = byVersion.get(wallet);
    if (!versions) {
      versions = new Map();
      byVersion.set(wallet, versions);
    }
    let entry = versions.get(version);
    if (!entry) {
      entry = { version, by: Object.fromEntries(VERIFICATION_VERDICTS.map(v => [v, new Set()])), date: 0 };
      versions.set(version, entry);
    }
    entry.by[status].add(event.pubkey);
    entry.date = Math.max(entry.date, event.created_at);
  }
  const newest = new Map();
  for (const [wallet, versions] of byVersion) {
    const order = entry => ({ version: entry.version, resultAt: entry.date });
    const entry = [...versions.values()]
      .sort((a, b) => oldestResultFirst(order(b), order(a)) || compareVersionNames(b.version, a.version))[0];
    const verdict = VERIFICATION_VERDICTS.find(v => entry.by[v].size);
    const all = new Set(VERIFICATION_VERDICTS.flatMap(v => [...entry.by[v]]));
    newest.set(wallet, {
      version: entry.version,
      verdict,
      verifiers: entry.by[verdict].size,
      verifierPubkeys: [...entry.by[verdict]],
      against: [...all].filter(pubkey => !entry.by[verdict].has(pubkey)).length,
      date: entry.date,
    });
  }
  return newest;
}

/** One row per reviewed product (archived ones left out), with its group and its newest verification, if any. */
export function walletRows(wallets, verifications) {
  const newest = newestVerifications(verifications, wallets);
  return (wallets || []).filter(wallet => !wallet.archived).map(wallet => ({
    wallet,
    title: wallet.title || wallet.appId,
    appId: wallet.appId,
    url: wallet.url || null,
    platform: wallet.folder || '',
    verdict: wallet.verdict || '',
    group: wallet.group || NO_GROUP,
    verification: newest.get(wallet) || null,
  }));
}

/** The row's verification verdict, NOT_VERIFIED when there is none. */
export function verificationOf(row) {
  return row.verification?.verdict ?? NOT_VERIFIED;
}

/** Does the row's name, app ID or verified version contain every word of the search? */
function matches(row, words) {
  const text = `${row.title} ${row.appId} ${row.verification?.version ?? ''}`.toLowerCase();
  return words.every(word => text.includes(word));
}

/**
 * The rows for the tab's search ([query]), platform ([ecosystem], '' for all), group ([verdict],
 * '' for all), verification verdict ([sub], '' for all) and [sort], plus the products per platform
 * among the search's matches, per group among those of the platform ([counts]), and per verification
 * verdict among those of the group ([subCounts]).
 */
export function filterWallets(rows, { query = '', ecosystem = '', verdict = '', sub = '', sort = 'name' } = {}) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const searched = words.length ? rows.filter(row => matches(row, words)) : rows;
  const ecosystems = {};
  for (const row of searched) {
    ecosystems[row.platform] = (ecosystems[row.platform] ?? 0) + 1;
  }
  const found = ecosystem ? searched.filter(row => row.platform === ecosystem) : searched;
  const counts = {};
  for (const row of found) {
    counts[row.group] = (counts[row.group] ?? 0) + 1;
  }
  const grouped = verdict ? found.filter(row => row.group === verdict) : found;
  const subCounts = {};
  for (const row of grouped) {
    subCounts[verificationOf(row)] = (subCounts[verificationOf(row)] ?? 0) + 1;
  }
  const shown = sub ? grouped.filter(row => verificationOf(row) === sub) : [...grouped];
  shown.sort(WALLET_SORTS[sort] ?? WALLET_SORTS.name);
  return { rows: shown, counts, subCounts, ecosystems, matched: found.length, grouped: grouped.length };
}
