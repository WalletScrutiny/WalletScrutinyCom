// /dependencies/, two tabs like /reproduced/. Wallets: every wallet version a verifier tried, from
// the published verifications. Dependencies: every package version our dependency rebuilder tried,
// from the same rebuilds.json as the Dependencies tab of /reproduced/. Each has a search box, a type
// or platform filter (shown once there is more than one), a status filter and a sort. The shown
// tab's state lives in the URL (?q=&type=&status=&sort=, #dependencies for that tab) so a view can be linked.

import { dependencyRows, FEED_VERDICTS, NOT_COMPARED_VERDICTS } from './reproduced-dependencies-model.mjs';
import { filterDependencies, mergeVersions, stateFromSearch, searchFromState } from './all-dependencies-model.mjs';
import { WALLET_VERDICTS, walletStatusRows, filterWallets } from './all-wallets-model.mjs';
import { FEED_URL, VERDICT_WORDS, verdictBadge, usedByNote, verifiersNote } from './reproduced-wallets.mjs';
import { verificationKind } from './nostr-constants.mjs';
import { whenAllWalletsLoaded } from './assets-table-utils.mjs';
import { renderProfilePictures } from './assets-table-profiles.js';
import { loadTip } from './source-analysis-export.mjs';
import { el, isSha256Hex } from './html-utils.mjs';

const PAGE_ROWS = 100;
const VERDICTS = [...FEED_VERDICTS, ...NOT_COMPARED_VERDICTS];
const SORT_LABELS = { name: 'Name', wallets: 'Most wallets', newest: 'Newest tried' };
const WALLET_SORT_LABELS = { name: 'Name', newest: 'Newest tried', verifiers: 'Most verifiers' };

// A wallet version's verdict with what it means, and the color of the dependency verdict it matches
const WALLET_VERDICT_WORDS = {
  reproducible: ['Reproducible', 'A verifier built it from source and got the published app.'],
  not_reproducible: ['Not reproducible', 'Verifiers built it from source, and the result differs from the published app.'],
  ftbfs: ['Failed to build', 'Verifiers could not build it from the source provided.'],
};
const WALLET_VERDICT_CLASS = { reproducible: 'reproduced', not_reproducible: 'not-reproducible', ftbfs: 'unknown-no-output' };

function walletVerdictBadge(verdict) {
  return el('span', { className: `reproduced__verdict reproduced__verdict--${WALLET_VERDICT_CLASS[verdict]}`, title: WALLET_VERDICT_WORDS[verdict][1] }, WALLET_VERDICT_WORDS[verdict][0]);
}

function dayLabel(timestamp) {
  return new Date(timestamp * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function link(url, text) {
  return url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : el('span', {}, text);
}

/** One row: a package with one version, or with several (mergeVersions) that share everything but the note; each version links to its registry page. */
function rowNode(row, tip) {
  const { versions } = row;
  const versionNodes = versions.flatMap((v, i) => [i ? ', ' : '', link(v.url, v.version)]);
  const notes = new Set(versions.map(v => v.note));
  const noteNodes = notes.size === 1
    ? (versions[0].note ? [el('span', { className: 'all-deps__note' }, versions[0].note)] : [])
    : versions.filter(v => v.note).map(v => el('span', { className: 'all-deps__note' }, `${v.version}: ${v.note}`));
  return el('li', { className: 'all-deps__row' },
    el('span', { className: 'all-deps__package' }, row.name, ' ',
      el('span', { className: 'reproduced__version' }, ...versionNodes), ' ', verdictBadge(row.verdict)),
    el('span', { className: 'all-deps__used' }, usedByNote({ ...row, version: versions.map(v => v.version).join(', ') }, tip)),
    el('time', { className: 'all-deps__date', datetime: new Date(row.date * 1000).toISOString(), title: 'When we tried it' }, row.date ? dayLabel(row.date) : ''),
    ...noteNodes);
}

/** Is [root] in the shown tab (or on a page without tabs)? Only that list reads and writes the URL. */
function inShownTab(root) {
  return !root.closest('[role="tabpanel"]')?.hidden;
}

/**
 * The search box, type and sort selects, status buttons and list of one tab in [root], kept in step
 * with the URL while the tab is shown. [list] says what is listed: { rows, verdicts, words (verdict →
 * [label, meaning]), sorts (key → label), filter, typeLabel (type → option text), allTypes, search
 * (placeholder, label), noun, noMatch, lines (rows → list lines), rowNode, painted }.
 */
function renderFilteredList(root, list, { location, history }) {
  const { rows: allRows, verdicts, words, sorts, filter, noun } = list;
  const state = stateFromSearch(inShownTab(root) ? location.search : '', verdicts, sorts);
  const allTypes = [...new Set(allRows.map(list.typeOf))].sort();
  if (!allTypes.includes(state.ecosystem)) {
    state.ecosystem = '';
  }
  let shown = PAGE_ROWS;

  const search = el('input', {
    type: 'search', className: 'all-deps__search', placeholder: list.search[0], 'aria-label': list.search[1], value: state.query,
  });
  const sort = el('select', { className: 'all-deps__sort', 'aria-label': 'Sort by' },
    ...Object.entries(sorts).map(([value, label]) => el('option', { value, ...(value === state.sort ? { selected: '' } : {}) }, label)));
  const type = el('select', { className: 'all-deps__sort all-deps__type', 'aria-label': list.typeAria });
  type.hidden = allTypes.length < 2;
  const statuses = el('div', { className: 'all-deps__statuses', role: 'group', 'aria-label': 'Show only one status' });
  const count = el('p', { className: 'all-deps__count', 'aria-live': 'polite' });
  const ul = el('ul', { className: 'all-deps__list' });
  const more = el('button', { type: 'button', className: 'btn btn--primary reproduced__more' });

  const statusButton = (verdict, label, n) => {
    const button = el('button', {
      type: 'button', className: `all-deps__status${verdict ? ` all-deps__status--${verdict}` : ''}`,
      'aria-pressed': String(state.verdict === verdict), title: verdict ? words[verdict][1] : 'Every status',
    }, label, ' ', el('span', { className: 'all-deps__status-count' }, n.toLocaleString('en-US')));
    button.addEventListener('click', () => {
      state.verdict = verdict;
      update();
    });
    return button;
  };

  function syncUrl() {
    if (!inShownTab(root)) {
      return;
    }
    const query = searchFromState(state);
    if (query !== location.search && !(query === '' && location.search === '?')) {
      history.replaceState(null, '', `${location.pathname}${query}${location.hash}`);
    }
  }

  function update({ keepShown = false } = {}) {
    if (!keepShown) {
      shown = PAGE_ROWS;
    }
    const { rows, counts, ecosystems, matched } = filter(allRows, state);
    const searched = Object.values(ecosystems).reduce((sum, n) => sum + n, 0);
    type.replaceChildren(el('option', { value: '' }, `${list.allTypesLabel} (${searched.toLocaleString('en-US')})`),
      ...allTypes.map(t => el('option', { value: t }, `${list.typeLabel(t)} (${(ecosystems[t] ?? 0).toLocaleString('en-US')})`)));
    type.value = state.ecosystem;
    statuses.replaceChildren(statusButton('', 'All', matched),
      ...verdicts.filter(v => counts[v] || v === state.verdict).map(v => statusButton(v, words[v][0], counts[v] ?? 0)));
    count.textContent = rows.length === allRows.length
      ? `${rows.length.toLocaleString('en-US')} ${noun}.`
      : `${rows.length.toLocaleString('en-US')} of ${allRows.length.toLocaleString('en-US')} ${noun}.`;
    const lines = list.lines(rows);
    const visible = lines.slice(0, shown);
    ul.replaceChildren(...visible.map(list.rowNode));
    // the theme's .btn sets display, which wins over the hidden attribute
    more.style.display = lines.length > shown ? '' : 'none';
    more.textContent = `Show more (${(lines.length - shown).toLocaleString('en-US')} left)`;
    if (!rows.length) {
      ul.append(el('li', { className: 'reproduced__status' }, list.noMatch));
    }
    list.painted?.(visible);
    syncUrl();
  }

  let timer = null;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.query = search.value;
      update();
    }, 150);
  });
  type.addEventListener('change', () => {
    state.ecosystem = type.value;
    update();
  });
  sort.addEventListener('change', () => {
    state.sort = sort.value;
    update();
  });
  more.addEventListener('click', () => {
    shown += PAGE_ROWS;
    update({ keepShown: true });
  });
  // a tab switch clears the URL's query (reproduced-wallets.mjs): the shown list puts its own back
  root.syncUrl = syncUrl;

  root.replaceChildren(el('div', { className: 'all-deps__controls' }, search, type, sort), statuses, count, ul, more);
  update();
}

/** Builds the Dependencies tab's controls and list in [root]. */
export function renderAllDependencies(root, result, tip = null, { location = window.location, history = window.history } = {}) {
  if (!result) {
    root.replaceChildren(el('p', { className: 'reproduced__status' }, 'The rebuild results could not be read.'));
    return;
  }
  if (!result.rows.length) {
    root.replaceChildren(el('p', { className: 'reproduced__status' }, 'No dependency has been rebuilt yet.'));
    return;
  }
  renderFilteredList(root, {
    rows: result.rows, verdicts: VERDICTS, words: VERDICT_WORDS, sorts: SORT_LABELS, filter: filterDependencies,
    typeOf: row => row.ecosystem, typeLabel: t => t, allTypesLabel: 'All types', typeAria: 'Type of package',
    search: ['Find a package, e.g. react or lodash@4.17.21', 'Find a package by name or version'],
    noun: 'package versions tried', noMatch: 'No package version matches.',
    lines: mergeVersions, rowNode: line => rowNode(line, tip),
  }, { location, history });
}

/** One wallet version: its name (a link to its page), version, platform and verdict, who gave it, when it was last tried. */
function walletRowNode(row) {
  const name = row.url ? el('a', { href: row.url }, row.title) : el('span', {}, row.title);
  return el('li', { className: 'all-deps__row' },
    el('span', { className: 'all-deps__package' }, name, ' ', el('span', { className: 'reproduced__version' }, row.version),
      row.platform ? el('span', { className: 'reproduced__platform' }, row.platform) : '', ' ', walletVerdictBadge(row.verdict)),
    el('span', { className: 'all-deps__used' }, verifiersNote(row),
      row.against ? ` · ${row.against} ${row.against === 1 ? 'verifier' : 'verifiers'} disagree${row.against === 1 ? 's' : ''}` : ''),
    el('time', { className: 'all-deps__date', datetime: new Date(row.date * 1000).toISOString(), title: 'When it was last tried' }, dayLabel(row.date)));
}

/** Builds the Wallets tab's controls and list in [root] from the verifications' rows (walletStatusRows). */
export function renderAllWallets(root, rows, { location = window.location, history = window.history } = {}) {
  if (!rows.length) {
    root.replaceChildren(el('p', { className: 'reproduced__status' }, 'No wallet version has been tried yet.'));
    return;
  }
  renderFilteredList(root, {
    rows, verdicts: WALLET_VERDICTS, words: WALLET_VERDICT_WORDS, sorts: WALLET_SORT_LABELS, filter: filterWallets,
    typeOf: row => row.platform, typeLabel: t => t || 'Other', allTypesLabel: 'All platforms', typeAria: 'Platform',
    search: ['Find a wallet, e.g. bitkit or 1.4.0', 'Find a wallet by name, app ID or version'],
    noun: 'wallet versions tried', noMatch: 'No wallet version matches.',
    lines: lines => lines, rowNode: walletRowNode,
    painted: visible => {
      if (typeof window !== 'undefined' && window.getNostrProfile) {
        renderProfilePictures([...new Set(visible.flatMap(row => row.verifierPubkeys).filter(isSha256Hex))]);
      }
    },
  }, { location, history });
}

let loaded = false;

export async function loadAllDependencies(fetchImpl = fetch, tipLoader = loadTip) {
  const root = document.getElementById('allDependencies');
  if (!root || loaded) {
    return;
  }
  loaded = true;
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
    renderAllDependencies(root, dependencyRows(await response.json()), await tip);
  } catch (error) {
    console.warn('Rebuilt dependencies not available', error);
    loaded = false;
    renderAllDependencies(root, null);
  }
}

/** The Wallets tab, from the same site-wide load of verifications as the Asset Registry; drawn again when fresher events arrive. */
async function paintWallets() {
  const root = document.getElementById('allWallets');
  const info = window.allAssetInformation;
  if (!root || !info?.verifications) {
    return;
  }
  await whenAllWalletsLoaded();
  const events = new Map();
  for (const group of info.verifications.values()) {
    for (const event of group) {
      if (event.kind === verificationKind) {
        events.set(event.id, event);
      }
    }
  }
  renderAllWallets(root, walletStatusRows([...events.values()], window.wallets));
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('verificationsUILoaded', () => { void loadAllDependencies(); }, { once: true });
  window.addEventListener('allAssetInformationLoaded', () => { void paintWallets(); });
  window.addEventListener('verificationsUILoaded', () => { if (window.allAssetInformation) { void paintWallets(); } }, { once: true });
  window.addEventListener('reproducedTabShown', () => {
    for (const id of ['allWallets', 'allDependencies']) {
      document.getElementById(id)?.syncUrl?.();
    }
  });
}
