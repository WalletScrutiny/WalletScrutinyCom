// The "Dependencies" tab of /reproduced/, worked out from rebuilds.json, the file our
// dependency rebuilder (external/dep_rebuilder/site-export.mjs) publishes on the web host.
// One row per package version we tried, with the verdict we got.

/** The verdicts rebuilds.json carries (FEED_VERDICTS of external/dep_rebuilder/site-export.mjs). */
export const FEED_VERDICTS = ['reproduced', 'almost', 'not-reproducible', 'unknown-command'];
/** The verdicts of a version that was tried with nothing to compare (NOT_COMPARED_VERDICTS of site-export.mjs). */
export const NOT_COMPARED_VERDICTS = ['unknown-no-output', 'unknown-unsupported'];

const DAY = 24 * 3600;
const REGISTRY_PAGES = {
  npm: (name, version) => `https://www.npmjs.com/package/${name}/v/${encodeURIComponent(version)}`,
  cargo: (name, version) => `https://crates.io/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
  pip: (name, version) => `https://pypi.org/project/${encodeURIComponent(name)}/${encodeURIComponent(version)}/`,
  // (group:artifact; mvnrepository.com lists Maven Central, Google's repository and JitPack alike)
  gradle: (name, version) => (/^[^:/]+:[^:/]+$/.test(name) ? `https://mvnrepository.com/artifact/${name.split(':').map(encodeURIComponent).join('/')}/${encodeURIComponent(version.split('@')[0])}` : null),
};

/** The registry page of a package version, or null for an ecosystem with no page we link to. */
export function registryUrl(ecosystem, name, version) {
  return REGISTRY_PAGES[ecosystem]?.(name, version) ?? null;
}

function dayToTimestamp(day) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(ms) ? 0 : ms / 1000;
}

/**
 * [feed]: the parsed rebuilds.json. Every version tried, with its verdict, newest first (more wallets
 * first on the same day), plus counts for the line above them and the versions per verdict, all time.
 * A feed that predates the rows of NOT_COMPARED_VERDICTS has only their counts, in notCompared.
 * Returns null when the file is not the expected shape.
 */
export function dependencyRows(feed, now = Math.floor(Date.now() / 1000)) {
  if (feed?.schema !== 1 || !Array.isArray(feed.rows)) {
    return null;
  }
  const rows = [];
  const verdicts = Object.fromEntries([...FEED_VERDICTS, ...NOT_COMPARED_VERDICTS].map(v => [v, 0]));
  for (const row of feed.rows) {
    if (typeof row?.name !== 'string' || typeof row.version !== 'string') {
      continue;
    }
    const verdict = row.result === 'reproduced' ? 'reproduced' : row.verdict;
    if (Object.hasOwn(verdicts, verdict)) {
      verdicts[verdict]++;
      rows.push({
        ecosystem: row.ecosystem || 'npm',
        name: row.name,
        version: row.version,
        verdict,
        date: dayToTimestamp(row.date),
        wallets: Number.isInteger(row.wallets) ? row.wallets : null,
        walletIds: Array.isArray(row.walletIds) ? row.walletIds.filter(id => typeof id === 'string') : null,
        note: typeof row.note === 'string' ? row.note : '',
        url: registryUrl(row.ecosystem || 'npm', row.name, row.version),
      });
    }
  }
  for (const v of NOT_COMPARED_VERDICTS) {
    const n = feed.notCompared?.[v];
    if (!verdicts[v] && Number.isInteger(n) && n > 0) {
      verdicts[v] = n;
    }
  }
  const reproduced = rows.filter(row => row.verdict === 'reproduced');
  rows.sort((a, b) => b.date - a.date || (b.wallets ?? 0) - (a.wallets ?? 0) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return {
    rows,
    summary: {
      reproduced: reproduced.length,
      packages: new Set(reproduced.map(row => `${row.ecosystem}\n${row.name}`)).size,
      recent: reproduced.filter(row => row.date >= now - 30 * DAY).length,
      verdicts,
    },
  };
}
