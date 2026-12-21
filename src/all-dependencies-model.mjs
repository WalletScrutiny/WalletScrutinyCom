// /dependencies/: every package version our dependency rebuilder tried (the rows of
// dependencyRows, from rebuilds.json), found by name, narrowed to one type and one verdict, and sorted.

export const SORTS = {
  name: (a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version),
  wallets: (a, b) => (b.wallets ?? 0) - (a.wallets ?? 0) || SORTS.name(a, b),
  newest: (a, b) => b.date - a.date || SORTS.name(a, b),
};
export const DEFAULT_SORT = 'wallets';

/** 1.10.0 after 1.9.0: numeric parts compared as numbers, the rest as text. */
export function compareVersions(a, b) {
  return a.localeCompare(b, 'en', { numeric: true });
}

/** The search box's text split into words, lower case; "name@1.2" is a name and a version. */
function terms(query) {
  return String(query ?? '').toLowerCase().split(/[\s@]+/).filter(Boolean);
}

/** Does the row's package name or version contain every word of the search, a scoped name's "@" left out? */
function matches(row, words) {
  const text = `${row.name.toLowerCase()} ${row.version.toLowerCase()}`;
  return words.every(word => text.includes(word));
}

/**
 * The rows for the page's search ([query]), type ([ecosystem], '' for all), status ([verdict], '' for all)
 * and [sort], plus the versions per type among the search's matches and per verdict among those of the
 * type, so each choice shows what picking it gives.
 */
export function filterDependencies(rows, { query = '', ecosystem = '', verdict = '', sort = DEFAULT_SORT } = {}) {
  const words = terms(query);
  const searched = words.length ? rows.filter(row => matches(row, words)) : rows;
  const ecosystems = {};
  for (const row of searched) {
    ecosystems[row.ecosystem] = (ecosystems[row.ecosystem] ?? 0) + 1;
  }
  const found = ecosystem ? searched.filter(row => row.ecosystem === ecosystem) : searched;
  const counts = {};
  for (const row of found) {
    counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
  }
  const shown = verdict ? found.filter(row => row.verdict === verdict) : [...found];
  shown.sort(SORTS[sort] ?? SORTS[DEFAULT_SORT]);
  return { rows: shown, counts, ecosystems, matched: found.length };
}

/** The page state in its URL (?q=&type=&status=&sort=), anything unknown left at its default; [sorts] and [defaultSort] are this list's unless the list has its own. */
export function stateFromSearch(search, verdicts, sorts = SORTS, defaultSort = DEFAULT_SORT) {
  const params = new URLSearchParams(search);
  const ecosystem = params.get('type') ?? '';
  const verdict = params.get('status') ?? '';
  const sort = params.get('sort') ?? defaultSort;
  return {
    query: params.get('q') ?? '',
    // which types there are is known only once the file is read: a type it lacks then shows nothing
    ecosystem: /^[a-z0-9-]+$/.test(ecosystem) ? ecosystem : '',
    verdict: verdicts.includes(verdict) ? verdict : '',
    sort: Object.hasOwn(sorts, sort) ? sort : defaultSort,
  };
}

/** The URL's query for a state, defaults left out ('' when all are defaults). */
export function searchFromState({ query, ecosystem = '', verdict, sort }, defaultSort = DEFAULT_SORT) {
  const params = new URLSearchParams();
  if (query.trim()) params.set('q', query.trim());
  if (ecosystem) params.set('type', ecosystem);
  if (verdict) params.set('status', verdict);
  if (sort !== defaultSort) params.set('sort', sort);
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * Versions of one package with the same verdict, the same wallets using them and the same day
 * tried, as one row where the first of them stands, with all their versions in [versions]
 * (each { version, url, note }), in the order they came.
 */
export function mergeVersions(rows) {
  const merged = [];
  const byKey = new Map();
  for (const row of rows) {
    const wallets = [...(row.walletIds ?? [])].sort().join(',');
    const key = JSON.stringify([row.ecosystem, row.name, row.verdict, row.date, row.wallets, wallets]);
    const entry = { version: row.version, url: row.url, note: row.note };
    const line = byKey.get(key);
    if (line) {
      line.versions.push(entry);
    } else {
      const fresh = { ...row, versions: [entry] };
      byKey.set(key, fresh);
      merged.push(fresh);
    }
  }
  return merged;
}
