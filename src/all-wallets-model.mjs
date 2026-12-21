// The Wallets tab of /dependencies/: every wallet version a verifier tried to reproduce, from the
// published verifications (kind 30301), with the verdict it got, found by name, narrowed to one
// platform and one verdict, and sorted. The Dependencies tab's counterpart (all-dependencies-model.mjs).

import { getFirstTagValue } from './verifications_common.mjs';
import { normalizeVersionName } from './build-verifications-model.mjs';
import { walletIndex } from './reproduced-wallets-model.mjs';
import { compareVersions } from './all-dependencies-model.mjs';

// The verdicts a version can have, best first: one reproduction outranks a failure elsewhere,
// the way the Asset Registry counts a file (assets-table-filters.mjs)
export const WALLET_VERDICTS = ['reproducible', 'not_reproducible', 'ftbfs'];

export const WALLET_SORTS = {
  name: (a, b) => a.title.localeCompare(b.title) || compareVersions(a.version, b.version),
  newest: (a, b) => b.date - a.date || WALLET_SORTS.name(a, b),
  verifiers: (a, b) => b.verifiers - a.verifiers || WALLET_SORTS.name(a, b),
};

/**
 * [verifications]: kind-30301 events. One row per wallet version with at least one of the
 * [WALLET_VERDICTS], newest tried first: its best verdict, how many verifiers gave it, how many
 * gave another one ([against]), and when it was last tried. Other statuses are left out.
 */
export function walletStatusRows(verifications, wallets) {
  const index = walletIndex(wallets);
  const byVersion = new Map();
  for (const event of verifications) {
    const status = getFirstTagValue(event, 'status');
    const appId = getFirstTagValue(event, 'i');
    const version = normalizeVersionName(getFirstTagValue(event, 'version'));
    if (!WALLET_VERDICTS.includes(status) || !appId || !version) {
      continue;
    }
    const key = `${appId}\n${version}`;
    let entry = byVersion.get(key);
    if (!entry) {
      entry = { appId, version, platform: getFirstTagValue(event, 'platform') || '', by: Object.fromEntries(WALLET_VERDICTS.map(v => [v, new Set()])), date: 0 };
      byVersion.set(key, entry);
    }
    entry.by[status].add(event.pubkey);
    entry.date = Math.max(entry.date, event.created_at);
  }
  const rows = [];
  for (const entry of byVersion.values()) {
    const verdict = WALLET_VERDICTS.find(v => entry.by[v].size);
    const all = new Set(WALLET_VERDICTS.flatMap(v => [...entry.by[v]]));
    const wallet = index.get(entry.appId) || null;
    rows.push({
      appId: entry.appId,
      version: entry.version,
      platform: entry.platform,
      title: wallet?.title || entry.appId,
      url: wallet?.url || null,
      verdict,
      date: entry.date,
      verifiers: entry.by[verdict].size,
      verifierPubkeys: [...entry.by[verdict]],
      against: [...all].filter(pubkey => !entry.by[verdict].has(pubkey)).length,
    });
  }
  rows.sort(WALLET_SORTS.newest);
  return rows;
}

/** Does the row's wallet name, app ID or version contain every word of the search? */
function matches(row, words) {
  const text = `${row.title} ${row.appId} ${row.version}`.toLowerCase();
  return words.every(word => text.includes(word));
}

/**
 * The rows for the tab's search ([query]), platform ([ecosystem], '' for all), verdict ('' for all)
 * and [sort], plus the versions per platform among the search's matches and per verdict among those
 * of the platform, the same shape as filterDependencies.
 */
export function filterWallets(rows, { query = '', ecosystem = '', verdict = '', sort = 'name' } = {}) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const searched = words.length ? rows.filter(row => matches(row, words)) : rows;
  const ecosystems = {};
  for (const row of searched) {
    ecosystems[row.platform] = (ecosystems[row.platform] ?? 0) + 1;
  }
  const found = ecosystem ? searched.filter(row => row.platform === ecosystem) : searched;
  const counts = {};
  for (const row of found) {
    counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
  }
  const shown = verdict ? found.filter(row => row.verdict === verdict) : [...found];
  shown.sort(WALLET_SORTS[sort] ?? WALLET_SORTS.name);
  return { rows: shown, counts, ecosystems, matched: found.length };
}
