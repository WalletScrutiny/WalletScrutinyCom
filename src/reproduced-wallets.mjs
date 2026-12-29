// /reproduced/, two tabs. Wallets: each wallet's newest version verifiers have reproduced, newest first,
// by month, drawn from the same global load as the Asset Registry (window.allAssetInformation),
// so it shows what the registry shows. Dependencies: the package versions our dependency rebuilder
// tried, each with its verdict, from the rebuilds.json it publishes on the web host.

import { verificationKind } from './nostr-constants.mjs';
import { reproducedRows, groupByMonth } from './reproduced-wallets-model.mjs';
import { dependencyRows, FEED_VERDICTS, NOT_COMPARED_VERDICTS } from './reproduced-dependencies-model.mjs';
import { whenAllWalletsLoaded } from './assets-table-utils.mjs';
import { loadTip } from './source-analysis-export.mjs';
import { walletOf, walletItem, walletIconUrl } from './used-by-wallets.mjs';
import { wsIcon } from './icon.mjs';
import { el, isSha256Hex } from './html-utils.mjs';
import { renderProfilePictures } from './assets-table-profiles.js';

const PAGE_ROWS = 100;
// Characters of notes a card shows unfolded, about three lines
const LONG_NOTES = 120;
const NO_ICON = '/images/noimg.svg';

function monthLabel(key) {
  return new Date(`${key}-01T00:00:00Z`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', timeZone: 'UTC' });
}

function dayLabel(timestamp) {
  return new Date(timestamp * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** The icon at the left of a wallet's card; the placeholder image when the wallet has none or it does not load. */
export function iconNode(wallet) {
  const img = el('img', { className: 'reproduced__icon', src: walletIconUrl(wallet) || NO_ICON, alt: '', loading: 'lazy' });
  img.addEventListener('error', () => { img.src = NO_ICON; }, { once: true });
  return img;
}

/** The notes under a card's version; long ones folded, so one card does not stretch its whole line. */
function notesNode(notes) {
  if (!notes.length) {
    return null;
  }
  const lines = notes.map(text => el('div', {}, text));
  return notes.join('').length > LONG_NOTES
    ? el('details', { className: 'reproduced__note' }, el('summary', {}, 'Details'), ...lines)
    : el('div', { className: 'reproduced__note' }, ...lines);
}

/**
 * One card of /reproduced/ or /dependencies/: an icon (wallets), name (a link when there is a page), version (text or nodes),
 * a small tag, badges after it and [notes] under them; below, the date and a note, left out when there is neither.
 */
export function cardNode({ date, dateTitle, icon = null, title, url, external = false, version, tag, badges = [], notes = [], note }) {
  const name = url
    ? el('a', external ? { className: 'reproduced__name', href: url, target: '_blank', rel: 'noopener noreferrer' } : { className: 'reproduced__name', href: url }, title)
    : el('span', { className: 'reproduced__name' }, title);
  return el('li', { className: 'reproduced__card' },
    icon,
    el('div', { className: 'reproduced__what' }, name, ' ',
      el('div', { className: 'reproduced__details' }, version ? el('span', { className: 'reproduced__version' }, ...[version].flat()) : null,
        tag ? el('span', { className: 'reproduced__platform' }, ` ${tag}`) : null, ...badges.flatMap(badge => [' ', badge])),
      notesNode(notes)),
    date || note
      ? el('div', { className: 'reproduced__foot' },
        date ? el('time', { className: 'reproduced__date', datetime: new Date(date * 1000).toISOString(), ...(dateTitle ? { title: dateTitle } : {}) }, dayLabel(date)) : null, ' ',
        el('span', { className: 'reproduced__who' }, note))
      : null);
}

/** A list by month under its lead line (and [extra], if any), [PAGE_ROWS] rows at a time; [empty] when there are no rows. */
function renderList(root, list, shown = PAGE_ROWS) {
  const { rows, lead, extra = null, empty, toCard, painted = null } = list;
  root.replaceChildren();
  if (!rows.length) {
    root.append(el('p', { className: 'reproduced__status' }, empty));
    return;
  }
  root.append(el('p', { className: 'reproduced__lead' }, lead));
  if (extra) {
    root.append(extra);
  }
  let left = shown;
  for (const group of groupByMonth(rows)) {
    if (left <= 0) {
      break;
    }
    const slice = group.rows.slice(0, left);
    left -= slice.length;
    root.append(el('h2', { className: 'reproduced__month' }, monthLabel(group.key)),
      el('ul', { className: 'reproduced__list' }, ...slice.map(row => cardNode(toCard(row)))));
  }
  if (rows.length > shown) {
    const more = el('button', { type: 'button', className: 'btn btn--primary reproduced__more' }, `Show more (${rows.length - shown} left)`);
    more.addEventListener('click', () => renderList(root, list, shown + PAGE_ROWS));
    root.append(more);
  }
  painted?.(rows.slice(0, shown));
}

/** The pictures of the verifiers who gave the row its verdict, filled in by renderProfilePictures, then their count. */
export function verifiersNote(row) {
  const pubkeys = (row.verifierPubkeys || []).filter(isSha256Hex);
  return el('span', { className: 'reproduced__verifiers' },
    ...pubkeys.map(pubkey => el('span', { className: `reproduced__avatar profile-${pubkey}` })),
    plural(row.verifiers, 'verifier', 'verifiers'));
}

export function renderReproduced(root, { rows, summary }) {
  renderList(root, {
    rows,
    empty: 'No reproduced wallets found yet.',
    lead: `${plural(summary.wallets, 'wallet', 'wallets')} reproduced from source, each shown with its newest reproduced version. `
      + `In the last 30 days: ${plural(summary.recentWallets, 'wallet', 'wallets')}.`,
    toCard: row => ({
      date: row.date, icon: iconNode(row.wallet), title: row.title, url: row.url, version: row.version, tag: row.platform,
      note: el('span', {}, verifiersNote(row),
        row.against ? ` · ${plural(row.against, 'verifier', 'verifiers')} could not reproduce it` : null,
        ...row.againstOtherNames.map(other =>
          ` · ${plural(other.verifiers, 'verifier', 'verifiers')} could not reproduce ${other.version} (${dayLabel(other.date)})`)),
    }),
    painted: shownRows => {
      if (typeof window !== 'undefined' && window.getNostrProfile) {
        renderProfilePictures([...new Set(shownRows.flatMap(row => row.verifierPubkeys || []).filter(isSha256Hex))]);
      }
    },
  });
}

async function paint() {
  const root = document.getElementById('reproducedWallets');
  const info = window.allAssetInformation;
  if (!root || !info?.verifications) {
    return;
  }
  await whenAllWalletsLoaded();
  const events = [];
  for (const group of info.verifications.values()) {
    for (const event of group) {
      if (event.kind === verificationKind) {
        events.push(event);
      }
    }
  }
  renderReproduced(root, reproducedRows([...new Map(events.map(e => [e.id, e])).values()], window.wallets));
  const spinner = document.getElementById('loadingSpinner');
  if (spinner) {
    spinner.style.display = 'none';
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('verificationsUILoaded', initTabs, { once: true });
  window.addEventListener('allAssetInformationLoaded', () => { void paint(); });
  window.addEventListener('verificationsUILoaded', () => { if (window.allAssetInformation) { void paint(); } });
}

export const FEED_URL = `${(typeof window !== 'undefined' && window.WS_DEP_REBUILDER_BASE) || '/api/dep-rebuilder'}/rebuilds.json`;

// "used by 3 wallets", with the info icon of the wallet page's Used by that lists them in the
// panel's tip when the row names them and [tip] (loadTip) is there. One entry per listing,
// by name; built when it opens, so it names the wallets allWallets.js brought in meanwhile.
export function usedByNote(row, tip) {
  if (!row.wallets) {
    return '';
  }
  const text = `used by ${plural(row.wallets, 'wallet', 'wallets')}`;
  if (!tip || !row.walletIds?.length) {
    return text;
  }
  const trigger = tip.tipTrigger(el('span', { html: wsIcon('circle-info') }), () => {
    const byWallet = new Map();
    for (const appId of row.walletIds) {
      const wallet = walletOf(appId);
      byWallet.set(wallet?.url || appId, { wallet, appId });
    }
    const items = [...byWallet.values()]
      .sort((x, y) => (x.wallet?.title || x.appId).localeCompare(y.wallet?.title || y.appId))
      .map(({ wallet, appId }) => walletItem(wallet, appId));
    return [el('p', {}, 'Wallets that ship ', el('strong', {}, row.name), ` ${row.version}:`), el('ul', { className: 'dp-tip__wallets' }, ...items)];
  }, { className: 'dp-products-info' });
  trigger.setAttribute('aria-label', `Which wallets ship ${row.name} ${row.version}`);
  return el('span', {}, text, trigger);
}

// Each status with what it means, for the info tip next to it
export const VERDICT_WORDS = {
  reproduced: ['Reproduced', 'Our build from source gave the same file the registry serves, byte for byte.'],
  almost: ['Almost reproduced', 'Only documentation or development-only package.json fields differ.'],
  'not-reproducible': ['Not reproducible', "Built with the publisher's own release steps, and the file still differs."],
  'unknown-command': ['Not reproduced', "Our build finished but differs. We guessed the build steps, so the difference may be ours, not the package's."],
  'unknown-no-output': ['Build did not finish', 'A step failed (finding the source, installing, building), so there was no file to compare.'],
  'unknown-unsupported': ['Cannot rebuild yet', "We can't build it this way yet: it is built from a workspace root, or the registry no longer has that version."],
};

// The verdict on a row: a short name, colored like the dependency panel's, with what it means on hover
const VERDICT_SHORT = {
  reproduced: 'Reproduced', almost: 'Almost', 'not-reproducible': 'Not reproducible',
  'unknown-command': 'Not reproduced', 'unknown-no-output': 'Build did not finish', 'unknown-unsupported': 'Cannot rebuild yet',
};

export function verdictBadge(verdict) {
  return el('span', { className: `reproduced__verdict reproduced__verdict--${verdict}`, title: VERDICT_WORDS[verdict][1] }, VERDICT_SHORT[verdict]);
}

/**
 * How many versions have each verdict, all time, most versions first, and their total; a status no version has is left out.
 * Each number links to /dependencies/ showing just those versions.
 */
function verdictTable(verdicts, tip) {
  const counts = [...FEED_VERDICTS, ...NOT_COMPARED_VERDICTS].map(v => [v, verdicts?.[v] ?? 0])
    .sort(([, a], [, b]) => b - a);
  const total = counts.reduce((sum, [, n]) => sum + n, 0);
  const label = verdict => {
    const [words, meaning] = VERDICT_WORDS[verdict];
    if (!tip) {
      return words;
    }
    const trigger = tip.tipTrigger(el('span', { html: wsIcon('circle-info') }), () => [el('p', {}, meaning)], { className: 'dp-products-info' });
    trigger.setAttribute('aria-label', `What "${words}" means`);
    return el('span', {}, `${words} `, trigger);
  };
  const count = (n, verdict) => el('a', { href: verdict ? `/dependencies/?status=${verdict}#dependencies` : '/dependencies/#dependencies' }, n.toLocaleString('en-US'));
  const row = (cell, name, number) => el('tr', {}, el(cell, {}, name), el(cell, { className: 'reproduced__count' }, number));
  return el('table', { className: 'reproduced__verdicts' },
    el('thead', {}, row('th', 'Status', 'Versions')),
    el('tbody', {}, ...counts.filter(([, n]) => n > 0).map(([verdict, n]) => row('td', label(verdict), count(n, verdict)))),
    el('tfoot', {}, row('th', 'Total', count(total))));
}

export function renderDependencies(root, result, tip = null) {
  if (!result) {
    root.replaceChildren(el('p', { className: 'reproduced__status' }, 'The rebuild results could not be read.'));
    return;
  }
  const { rows, summary } = result;
  renderList(root, {
    rows,
    empty: 'No dependency has been rebuilt yet.',
    lead: `${plural(summary.reproduced, 'version', 'versions')} of ${plural(summary.packages, 'package', 'packages')} rebuilt from source and identical to the registry's file. `
      + `In the last 30 days: ${plural(summary.recent, 'version', 'versions')}.`,
    extra: verdictTable(summary.verdicts, tip),
    toCard: row => ({
      date: row.date, title: row.name, url: row.url, external: true, version: row.version, tag: row.ecosystem,
      badges: [verdictBadge(row.verdict)],
      note: usedByNote(row, tip),
    }),
  });
}

let dependenciesLoaded = false;

export async function loadDependencies(fetchImpl = fetch, tipLoader = loadTip) {
  const root = document.getElementById('reproducedDependencies');
  if (!root || dependenciesLoaded) {
    return;
  }
  dependenciesLoaded = true;
  const tip = tipLoader();
  try {
    const response = await fetchImpl(FEED_URL, { cache: 'no-cache' });
    if (response.status === 404) {
      root.replaceChildren(el('p', { className: 'reproduced__status' }, 'No dependency has been rebuilt yet.'));
      return;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const feed = await response.json();
    renderDependencies(root, dependencyRows(feed), await tip);
  } catch (error) {
    console.warn('Rebuilt dependencies not available', error);
    dependenciesLoaded = false;
    renderDependencies(root, null);
  }
}

/** Shows one of the two tabs ('wallets' or 'dependencies') of /reproduced/ or /dependencies/; /reproduced/ reads the dependencies file on first use. */
export function selectTab(name) {
  const tabs = document.querySelectorAll('[data-reproduced-tab]');
  for (const tab of tabs) {
    const active = tab.dataset.reproducedTab === name;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    const panel = document.getElementById(`reproduced-panel-${tab.dataset.reproducedTab}`);
    if (panel) {
      panel.hidden = !active;
    }
  }
  if (name === 'dependencies') {
    void loadDependencies();
  }
}

function initTabs() {
  const tabs = [...document.querySelectorAll('[data-reproduced-tab]')];
  if (!tabs.length) {
    return;
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('reproduced__tab--hint'));
      selectTab(tab.dataset.reproducedTab);
      // the query belongs to the tab that was shown (/dependencies/): the shown list puts its own back
      history.replaceState(null, '', tab.dataset.reproducedTab === 'wallets' ? location.pathname : `${location.pathname}#${tab.dataset.reproducedTab}`);
      window.dispatchEvent(new CustomEvent('reproducedTabShown'));
    });
    tab.addEventListener('keydown', (event) => {
      const i = tabs.indexOf(tab);
      const next = event.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : event.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length] : null;
      if (next) {
        event.preventDefault();
        next.focus();
        next.click();
      }
    });
  }
  selectTab(location.hash === '#dependencies' ? 'dependencies' : 'wallets');
  // the tab the page did not open on pulses, so people see they can switch
  tabs.filter(t => t.getAttribute('aria-selected') !== 'true').forEach(t => t.classList.add('reproduced__tab--hint'));
}
