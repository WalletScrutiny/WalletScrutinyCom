// The "Reproduced wallets" page, worked out from the published verifications and the site's
// wallet list, so the renderer only draws it. One row per wallet: its newest released version
// that at least one verifier reproduced; the date is when that version was first reproduced.
// Of several names for that version ("3.21.0-Universal", "3.21.0-BTC only") it is the one with
// the newest result, as on the wallet page.
// Alpha, beta and rc versions are left out.

import { getFirstTagValue } from './verifications_common.mjs';
import { normalizeVersionName, splitVersionName, compareVersionNames } from './build-verifications-model.mjs';
import { oldestFirst, oldestResultFirst } from './version-order.mjs';

const DAY = 24 * 3600;

/** appId (Android package, iPhone bundle id or the page's own id) → wallet, from window.wallets. */
export function walletIndex(wallets) {
  const index = new Map();
  for (const wallet of wallets || []) {
    for (const id of [wallet.appId, wallet.androidAppId, wallet.iphoneAppId]) {
      if (id && !index.has(id)) {
        index.set(id, wallet);
      }
    }
  }
  return index;
}

/**
 * [verifications]: kind-30301 events. One row per wallet (per app id when the wallet is not
 * listed) with its newest reproduced release, newest first; pre-releases and versions with no
 * reproducible verdict are left out, but a version that also has a "not reproducible" or "failed to build" verdict says so,
 * also when that verdict is under another name of the same version ([againstOtherNames], newest first).
 */
export function reproducedRows(verifications, wallets, now = Math.floor(Date.now() / 1000)) {
  const index = walletIndex(wallets);
  const byVersion = new Map();
  for (const event of verifications) {
    const appId = getFirstTagValue(event, 'i');
    const version = normalizeVersionName(getFirstTagValue(event, 'version'));
    if (!appId || !version || splitVersionName(version).suffix) {
      continue;
    }
    const key = `${appId}\n${version}`;
    let entry = byVersion.get(key);
    if (!entry) {
      entry = { appId, version, platform: getFirstTagValue(event, 'platform') || '', reproducedBy: new Set(), against: new Set(), first: Infinity, last: 0, resultAt: 0, againstAt: 0 };
      byVersion.set(key, entry);
    }
    entry.resultAt = Math.max(entry.resultAt, event.created_at);
    const status = getFirstTagValue(event, 'status');
    if (status === 'reproducible') {
      entry.reproducedBy.add(event.pubkey);
      entry.first = Math.min(entry.first, event.created_at);
      entry.last = Math.max(entry.last, event.created_at);
    } else if (status === 'not_reproducible' || status === 'ftbfs') {
      entry.against.add(event.pubkey);
      entry.againstAt = Math.max(entry.againstAt, event.created_at);
    }
  }
  const newest = new Map();
  for (const entry of byVersion.values()) {
    if (entry.reproducedBy.size === 0) {
      continue;
    }
    const key = index.get(entry.appId) || entry.appId;
    const best = newest.get(key);
    if (!best || (oldestResultFirst(entry, best) || compareVersionNames(entry.version, best.version)) > 0) {
      newest.set(key, entry);
    }
  }
  const rows = [];
  for (const entry of newest.values()) {
    const wallet = index.get(entry.appId) || null;
    rows.push({
      appId: entry.appId,
      version: entry.version,
      platform: entry.platform,
      title: wallet?.title || entry.appId,
      url: wallet?.url || null,
      wallet,
      date: entry.first,
      lastDate: entry.last,
      verifiers: entry.reproducedBy.size,
      verifierPubkeys: [...entry.reproducedBy],
      against: entry.against.size,
      againstOtherNames: [...byVersion.values()]
        .filter(other => other !== entry && other.appId === entry.appId && other.against.size
          && oldestFirst(other.version, entry.version) === 0)
        .map(other => ({ version: other.version, verifiers: other.against.size, date: other.againstAt }))
        .sort((a, b) => b.date - a.date),
    });
  }
  rows.sort((a, b) => b.date - a.date || a.title.localeCompare(b.title) || b.version.localeCompare(a.version));
  return { rows, summary: summaryOf(rows, now) };
}

function summaryOf(rows, now) {
  const recent = rows.filter(row => row.date >= now - 30 * DAY);
  return {
    wallets: rows.length,
    recentWallets: recent.length,
    newest: rows.length ? rows[0].date : null,
  };
}

/** Rows grouped by calendar month (UTC), newest first: [{ key: '2026-11', rows }]. */
export function groupByMonth(rows) {
  const groups = [];
  for (const row of rows) {
    const key = new Date(row.date * 1000).toISOString().slice(0, 7);
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.rows.push(row);
    } else {
      groups.push({ key, rows: [row] });
    }
  }
  return groups;
}
