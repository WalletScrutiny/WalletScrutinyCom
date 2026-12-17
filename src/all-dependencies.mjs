// /dependencies/: every package version our dependency rebuilder tried, from the same
// rebuilds.json as the Dependencies tab of /reproduced/, with a search box, a type filter
// (shown once there is more than one), a status filter and a sort. The page state lives in its
// URL (?q=&type=&status=&sort=) so a view can be linked.

import { dependencyRows, FEED_VERDICTS, NOT_COMPARED_VERDICTS } from './reproduced-dependencies-model.mjs';
import { filterDependencies, mergeVersions, stateFromSearch, searchFromState } from './all-dependencies-model.mjs';
import { FEED_URL, VERDICT_WORDS, verdictBadge, usedByNote } from './reproduced-wallets.mjs';
import { loadTip } from './source-analysis-export.mjs';
import { el } from './html-utils.mjs';

const PAGE_ROWS = 100;
const VERDICTS = [...FEED_VERDICTS, ...NOT_COMPARED_VERDICTS];
const SORT_LABELS = { name: 'Name', wallets: 'Most wallets', newest: 'Newest tried' };

function dayLabel(timestamp) {
  return new Date(timestamp * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function link(url, text) {
  return url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : el('span', {}, text);
}

/** One row: a package with one version, or with several (mergeVersions) that share everything but the note. */
function rowNode(row, tip) {
  const { versions } = row;
  const many = versions.length > 1;
  const versionNodes = many
    ? versions.flatMap((v, i) => [i ? ', ' : '', link(v.url, v.version)])
    : [versions[0].version];
  const notes = new Set(versions.map(v => v.note));
  const noteNodes = notes.size === 1
    ? (versions[0].note ? [el('span', { className: 'all-deps__note' }, versions[0].note)] : [])
    : versions.filter(v => v.note).map(v => el('span', { className: 'all-deps__note' }, `${v.version}: ${v.note}`));
  return el('li', { className: 'all-deps__row' },
    el('span', { className: 'all-deps__package' }, link(versions[0].url, row.name), ' ',
      el('span', { className: 'reproduced__version' }, ...versionNodes), ' ', verdictBadge(row.verdict)),
    el('span', { className: 'all-deps__used' }, usedByNote({ ...row, version: versions.map(v => v.version).join(', ') }, tip)),
    el('time', { className: 'all-deps__date', datetime: new Date(row.date * 1000).toISOString(), title: 'When we tried it' }, row.date ? dayLabel(row.date) : ''),
    ...noteNodes);
}

/** Builds the controls and the list in [root] and keeps them in step with the URL. */
export function renderAllDependencies(root, result, tip = null, { location = window.location, history = window.history } = {}) {
  if (!result) {
    root.replaceChildren(el('p', { className: 'reproduced__status' }, 'The rebuild results could not be read.'));
    return;
  }
  if (!result.rows.length) {
    root.replaceChildren(el('p', { className: 'reproduced__status' }, 'No dependency has been rebuilt yet.'));
    return;
  }
  const state = stateFromSearch(location.search, VERDICTS);
  const allEcosystems = [...new Set(result.rows.map(row => row.ecosystem))].sort();
  if (!allEcosystems.includes(state.ecosystem)) {
    state.ecosystem = '';
  }
  let shown = PAGE_ROWS;

  const search = el('input', {
    type: 'search', className: 'all-deps__search', placeholder: 'Find a package, e.g. react or lodash@4.17.21',
    'aria-label': 'Find a package by name or version', value: state.query,
  });
  const sort = el('select', { className: 'all-deps__sort', 'aria-label': 'Sort by' },
    ...Object.entries(SORT_LABELS).map(([value, label]) => el('option', { value, ...(value === state.sort ? { selected: '' } : {}) }, label)));
  const type = el('select', { className: 'all-deps__sort all-deps__type', 'aria-label': 'Type of package' });
  type.hidden = allEcosystems.length < 2;
  const statuses = el('div', { className: 'all-deps__statuses', role: 'group', 'aria-label': 'Show only one status' });
  const count = el('p', { className: 'all-deps__count', 'aria-live': 'polite' });
  const list = el('ul', { className: 'all-deps__list' });
  const more = el('button', { type: 'button', className: 'btn btn--primary reproduced__more' });

  const statusButton = (verdict, label, n) => {
    const button = el('button', {
      type: 'button', className: `all-deps__status${verdict ? ` all-deps__status--${verdict}` : ''}`,
      'aria-pressed': String(state.verdict === verdict), title: verdict ? VERDICT_WORDS[verdict][1] : 'Every status',
    }, label, ' ', el('span', { className: 'all-deps__status-count' }, n.toLocaleString('en-US')));
    button.addEventListener('click', () => {
      state.verdict = verdict;
      update();
    });
    return button;
  };

  function update({ keepShown = false } = {}) {
    if (!keepShown) {
      shown = PAGE_ROWS;
    }
    const { rows, counts, ecosystems, matched } = filterDependencies(result.rows, state);
    const searched = Object.values(ecosystems).reduce((sum, n) => sum + n, 0);
    type.replaceChildren(el('option', { value: '' }, `All types (${searched.toLocaleString('en-US')})`),
      ...allEcosystems.map(eco => el('option', { value: eco }, `${eco} (${(ecosystems[eco] ?? 0).toLocaleString('en-US')})`)));
    type.value = state.ecosystem;
    statuses.replaceChildren(statusButton('', 'All', matched),
      ...VERDICTS.filter(v => counts[v] || v === state.verdict).map(v => statusButton(v, VERDICT_WORDS[v][0], counts[v] ?? 0)));
    count.textContent = rows.length === result.rows.length
      ? `${rows.length.toLocaleString('en-US')} package versions tried.`
      : `${rows.length.toLocaleString('en-US')} of ${result.rows.length.toLocaleString('en-US')} package versions tried.`;
    const lines = mergeVersions(rows);
    list.replaceChildren(...lines.slice(0, shown).map(line => rowNode(line, tip)));
    // the theme's .btn sets display, which wins over the hidden attribute
    more.style.display = lines.length > shown ? '' : 'none';
    more.textContent = `Show more (${(lines.length - shown).toLocaleString('en-US')} left)`;
    if (!rows.length) {
      list.append(el('li', { className: 'reproduced__status' }, 'No package version matches.'));
    }
    const query = searchFromState(state);
    if (query !== location.search && !(query === '' && location.search === '?')) {
      history.replaceState(null, '', `${location.pathname}${query}${location.hash}`);
    }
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

  root.replaceChildren(el('div', { className: 'all-deps__controls' }, search, type, sort), statuses, count, list, more);
  update();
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

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('verificationsUILoaded', () => { void loadAllDependencies(); }, { once: true });
}
