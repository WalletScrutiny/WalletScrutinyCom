// The rebuilder's own database: nothing here is shared with source_analysis.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DEP_REBUILDER_DATA || path.join(here, 'data');
export const DB_PATH = process.env.DEP_REBUILDER_DB || path.join(DATA_DIR, 'dep-rebuilder.db');
export const WORK_DIR = process.env.DEP_REBUILDER_WORK || path.join(DATA_DIR, 'work');
// The ecosystems there is a build for: rebuild.mjs (npm), rebuild-cargo.mjs (cargo), rebuild-pip.mjs (pip), rebuild-gradle.mjs (gradle: Maven artifacts).
export const ECOSYSTEMS = ['npm', 'cargo', 'pip', 'gradle'];
/** What names one version in logs and lists: name@version, with the ecosystem in front when it is not npm. */
export const labelOf = (c) => `${c.ecosystem && c.ecosystem !== 'npm' ? `${c.ecosystem}:` : ''}${c.name}@${c.version}`;

export function openDb(file = DB_PATH) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  if (file !== ':memory:' && path.dirname(file) === DATA_DIR) {
    // The backup (external/db_backup) runs as another user in this group. Reading
    // a WAL database also writes its -shm file, and the -wal/-shm files take the
    // mode of the database file.
    fs.chmodSync(DATA_DIR, 0o770);
    fs.chmodSync(file, 0o660);
  }
  db.exec(`
    -- every exact package version some wallet ships, and how many wallets
    CREATE TABLE IF NOT EXISTS candidates (
      ecosystem TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
      wallets INTEGER NOT NULL,        -- distinct wallets shipping it in the app
      wallets_any INTEGER NOT NULL,    -- distinct wallets with it anywhere (build tooling too)
      wallet_ids TEXT,                 -- the app ids behind "wallets", a JSON array; null before a sync filled it
      synced_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (ecosystem, name, version)
    );
    -- repository of a package (one lookup serves every version)
    CREATE TABLE IF NOT EXISTS sources (
      ecosystem TEXT NOT NULL, name TEXT NOT NULL, repo_url TEXT, checked_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (ecosystem, name)
    );
    -- versions Google's OSS Rebuild already attests (one bucket listing per package)
    CREATE TABLE IF NOT EXISTS google (
      ecosystem TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
      PRIMARY KEY (ecosystem, name, version)
    );
    CREATE TABLE IF NOT EXISTS google_lookups (
      ecosystem TEXT NOT NULL, name TEXT NOT NULL, checked_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (ecosystem, name)
    );
    -- the latest outcome per package version: reproduced | failed | unsupported | skipped
    CREATE TABLE IF NOT EXISTS rebuilds (
      ecosystem TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
      result TEXT NOT NULL, note TEXT, artifact TEXT, sha256 TEXT, repo_url TEXT, ref TEXT, commit_sha TEXT,
      toolchain TEXT, sandbox TEXT, log TEXT, seconds INTEGER, event TEXT, finished_at TEXT DEFAULT CURRENT_TIMESTAMP,
      phase TEXT,                      -- where a failure happened: source | clone | install | fetch | tools | build | package | compare
      recipe TEXT,                     -- the recipe that built it (recipes.mjs: id@hash of what it runs); null = the generic build
      recipe_event TEXT,               -- the signed event the recipe came as (recipe-events.mjs); null = a file of recipes/
      PRIMARY KEY (ecosystem, name, version)
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    -- versions a recipe says it covers and cannot build: its repository has no tag for the version, or
    -- no package of that name at the tag. No result: the generic build keeps these versions.
    CREATE TABLE IF NOT EXISTS recipe_skips (
      recipe TEXT NOT NULL, ecosystem TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL, reason TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (recipe, ecosystem, name, version)
    );
    -- the newest signed event seen per recipe id and author (recipe-events.mjs): a relay that later serves an older one, or
    -- none, changes nothing. Rows are replaced by newer ones and never removed, so this also holds for an author who was
    -- off the list for a while.
    CREATE TABLE IF NOT EXISTS recipe_events (recipe_id TEXT NOT NULL, author TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY (recipe_id, author));
    -- every attempt, kept
    CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY, ecosystem TEXT, name TEXT, version TEXT, result TEXT, note TEXT, seconds INTEGER, finished_at TEXT DEFAULT CURRENT_TIMESTAMP,
      recipe TEXT
    );
  `);
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('rebuilds') WHERE name = 'phase'`).get()) {
    // a database from before the column: the note names the step
    db.exec(`ALTER TABLE rebuilds ADD COLUMN phase TEXT;
      UPDATE rebuilds SET phase = 'clone' WHERE result = 'failed' AND (note LIKE 'clone failed:%' OR note LIKE 'The clone step %');
      UPDATE rebuilds SET phase = 'install' WHERE result = 'failed' AND (note LIKE 'install failed:%' OR note LIKE 'The install step %');`);
  }
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('rebuilds') WHERE name = 'recipe'`).get()) db.exec(`ALTER TABLE rebuilds ADD COLUMN recipe TEXT`);
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('rebuilds') WHERE name = 'recipe_event'`).get()) db.exec(`ALTER TABLE rebuilds ADD COLUMN recipe_event TEXT`);
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('attempts') WHERE name = 'recipe'`).get()) db.exec(`ALTER TABLE attempts ADD COLUMN recipe TEXT`);
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('candidates') WHERE name = 'wallet_ids'`).get()) db.exec(`ALTER TABLE candidates ADD COLUMN wallet_ids TEXT`);
  if (!db.prepare(`SELECT 1 FROM meta WHERE key = 'rejudged_failures'`).get()) {
    // The failures of the first version say little: a workspace member was compared with bare
    // source, a "build" script no publish hook calls was not run, a package the registry names
    // no directory for was looked for at the root (rebuild.mjs). They are dropped once, so
    // these versions are built and judged again; what fails from here on stands.
    db.exec(`DELETE FROM rebuilds WHERE result = 'failed';
      INSERT INTO meta (key, value) VALUES ('rejudged_failures', datetime('now'));`);
  }
  if (!db.prepare(`SELECT 1 FROM meta WHERE key = 'line_endings_reproduced'`).get()) {
    // Same content, only line endings differ, counts as reproduced since this key (rebuildNpm.mjs reproducedNote);
    // the failures stored before it are turned once. The note says only that, the file count is not kept in a note.
    db.exec(`UPDATE rebuilds SET result = 'reproduced', phase = NULL,
        note = 'All files identical apart from line endings' || CASE WHEN note LIKE 'Rebuilt tarball differs after %' THEN ' after \`npm run build\`' ELSE '' END
      WHERE result = 'failed' AND note LIKE 'Rebuilt tarball differs%' AND note LIKE '%; all explained: line endings only';
      INSERT INTO meta (key, value) VALUES ('line_endings_reproduced', datetime('now'));`);
  }
  if (!db.prepare(`SELECT 1 FROM meta WHERE key = 'build_must_run'`).get()) {
    // From here on a package with a build script is reproduced only after that script ran (rebuild.mjs).
    // The results of before are built once more (UNCONFIRMED below); until then they stay as they are.
    db.exec(`INSERT INTO meta (key, value) VALUES ('build_must_run', datetime('now'))`);
  }
  if (!db.prepare(`SELECT 1 FROM meta WHERE key = 'cargo_manifest_as_data'`).get()) {
    // From here on the Cargo.toml of a crate is compared as data, and the cargo a repository pins is tried
    // first (rebuild-cargo.mjs). The crates that differed before are packed once more (CARGO_REJUDGE below).
    db.exec(`INSERT INTO meta (key, value) VALUES ('cargo_manifest_as_data', datetime('now'))`);
  }
  return db;
}

export function saveCandidates(db, rows) {
  const ins = db.prepare(`INSERT INTO candidates (ecosystem, name, version, wallets, wallets_any, wallet_ids, synced_at)
    VALUES (@ecosystem, @name, @version, @wallets, @wallets_any, @wallet_ids, CURRENT_TIMESTAMP)
    ON CONFLICT(ecosystem, name, version) DO UPDATE SET wallets = excluded.wallets, wallets_any = excluded.wallets_any, wallet_ids = excluded.wallet_ids, synced_at = CURRENT_TIMESTAMP`);
  db.transaction(() => {
    for (const { walletIds, ...r } of rows) ins.run({ ...r, wallet_ids: walletIds ? JSON.stringify(walletIds) : null });
  })();
}

// A failure in a step that needs the network (listing the repository, clone, install, cargo's package, pip's tools) may be
// the network's or the host's, not the package's: it gets one more try, a day later at the
// earliest. A second failure stands.
// (IFNULL: a failure without a phase must compare as "no", not as SQL's unknown, which NOT leaves unknown.)
// (r.recipe IS NULL, and attempts without a recipe: a recipe's failure is the recipe's to try again, below,
// and its tries do not use up this one.)
const SECOND_TRY = `r.result = 'failed' AND r.recipe IS NULL AND IFNULL(r.phase, '') IN ('source', 'clone', 'install', 'package', 'tools') AND r.finished_at < datetime('now', '-1 day')
  AND (SELECT COUNT(*) FROM attempts a WHERE a.ecosystem = r.ecosystem AND a.name = r.name AND a.version = r.version AND a.recipe IS NULL
    AND (r.ecosystem != 'cargo' OR a.finished_at >= IFNULL((SELECT value FROM meta WHERE key = 'cargo_manifest_as_data'), ''))) < 2`;
// (For a crate only the tries since its manifest is compared as data count: one that is packed once more
// under CARGO_REJUDGE and then fails on the network still has its second try.)
// A failure of a recipe that is no longer in use (changed, narrowed, removed, its author off the list): nobody
// would try the version again, so the generic build takes it back.
const ORPHANED = `r.result != 'reproduced' AND r.recipe IS NOT NULL AND r.recipe NOT IN (SELECT value FROM json_each(@keys))`;

// Reproduced by the generic build before the rule that a build script has to run, in the one step that
// then ran none for a package whose source already packed to the published one. The note says " after …"
// when the later step, which runs the build script, gave the result: those stand. The others are built
// once more; most have no build script and come out the same.
const UNCONFIRMED = `r.result = 'reproduced' AND r.recipe IS NULL AND IFNULL(r.note, '') NOT LIKE '% after %'
  AND r.finished_at < IFNULL((SELECT value FROM meta WHERE key = 'build_must_run'), '')`; // (IFNULL: no such key must compare as "no")

// A crate that was packed and differed, judged before its Cargo.toml was compared as data: packed and
// judged once more, with the rule of today. Until then the result stays as it is; what differs after that stands.
const CARGO_REJUDGE = `r.ecosystem = 'cargo' AND r.result = 'failed' AND r.recipe IS NULL AND IFNULL(r.phase, '') = 'compare'
  AND r.finished_at < IFNULL((SELECT value FROM meta WHERE key = 'cargo_manifest_as_data'), '')`;

// Maven groups the generic build cannot do and that are left out of its queue, not saved as failed: JetBrains Compose
// (org.jetbrains.compose and its subgroups, ~300 versions) and JetBrains' AndroidX libraries (org.jetbrains.androidx.*,
// ~70) are built in JetBrains' fork of the AndroidX monorepo, and the one Compose version tried took 7.5 minutes to
// fail. Recipes build what they cover of these (recipes/jetbrains-compose-*.json; pendingForRecipe does not leave them
// out); the rest waits for a recipe. `--package` still builds one the generic way.
export const GRADLE_NOT_YET = ['org.jetbrains.compose', 'org.jetbrains.androidx'];
const NOT_YET = `NOT (c.ecosystem = 'gradle' AND EXISTS (SELECT 1 FROM json_each(@notYet) g
  WHERE substr(c.name, 1, length(g.value) + 1) IN (g.value || ':', g.value || '.')))`;

/**
 * Versions still to build: most wallets first, then name and version. Google's and earlier results are
 * skipped unless retry (a result of before the build rule, UNCONFIRMED, is not skipped, nor a crate of before its manifest was compared as data, CARGO_REJUDGE). `recipeKeys`: the keys of the recipes in use, when the caller knows them; a result
 * that is the failure of any other recipe then counts as not tried. `match`: only names that contain this text.
 * `ecosystem`: one, or a list (ECOSYSTEMS for all that can be built); each row says its own. GRADLE_NOT_YET is left out
 * (a recipe's queue, pendingForRecipe, has them).
 */
export function pending(db, { ecosystem = 'npm', limit = 10, retry = false, scope = 'app', minWallets = 1, recipeKeys = null, match = '' } = {}) {
  const col = scope === 'any' ? 'wallets_any' : 'wallets';
  const tried = recipeKeys ? `NOT (${SECOND_TRY}) AND NOT (${ORPHANED})` : `NOT (${SECOND_TRY})`;
  return db.prepare(`
    SELECT c.ecosystem, c.name, c.version, c.${col} AS wallets FROM candidates c
    WHERE c.ecosystem IN (SELECT value FROM json_each(@ecosystems)) AND c.${col} >= @minWallets AND instr(c.name, @match) > 0 AND ${NOT_YET}
      AND NOT EXISTS (SELECT 1 FROM google g WHERE g.ecosystem = c.ecosystem AND g.name = c.name AND g.version = c.version)
      AND NOT EXISTS (SELECT 1 FROM rebuilds r WHERE r.ecosystem = c.ecosystem AND r.name = c.name AND r.version = c.version
        AND ${retry ? `r.result = 'reproduced'` : tried} AND NOT (${UNCONFIRMED}) AND NOT (${CARGO_REJUDGE}))
    ORDER BY c.${col} DESC, c.name, c.version, c.ecosystem LIMIT @limit`).all({ ecosystems: JSON.stringify([].concat(ecosystem)), minWallets, limit, match: String(match ?? ''), notYet: JSON.stringify(GRADLE_NOT_YET), ...(recipeKeys && !retry ? { keys: JSON.stringify(recipeKeys) } : {}) });
}

// The same for a recipe's steps with a network (tools: where a Gradle recipe's build gets its Gradle), counted per recipe: what the generic build tried before does not use up the second try.
const RECIPE_SECOND_TRY = `r.result = 'failed' AND IFNULL(r.phase, '') IN ('clone', 'fetch', 'tools') AND r.finished_at < datetime('now', '-1 day')
  AND (SELECT COUNT(*) FROM attempts a WHERE a.ecosystem = r.ecosystem AND a.name = r.name AND a.version = r.version AND a.recipe = r.recipe) < 2`;

/**
 * Versions a recipe covers and has not settled: not reproduced by anyone, and not yet tried
 * with this recipe as it is now (a changed recipe has another key, so its failures are built
 * again; a failure of the generic build never stands in a recipe's way), and not known to be
 * something it cannot build (recipe_skips). `covers(name, version)` is the recipe's own test.
 * Most wallets first.
 */
export function pendingForRecipe(db, recipeKey, covers, { ecosystem = 'npm', scope = 'app', minWallets = 1, retry = false } = {}) {
  const col = scope === 'any' ? 'wallets_any' : 'wallets';
  return db.prepare(`
    SELECT c.ecosystem, c.name, c.version, c.${col} AS wallets FROM candidates c
    WHERE c.ecosystem = @ecosystem AND c.${col} >= @minWallets
      AND NOT EXISTS (SELECT 1 FROM google g WHERE g.ecosystem = c.ecosystem AND g.name = c.name AND g.version = c.version)
      AND NOT EXISTS (SELECT 1 FROM rebuilds r WHERE r.ecosystem = c.ecosystem AND r.name = c.name AND r.version = c.version
        AND (r.result = 'reproduced' OR (${retry ? '0' : `IFNULL(r.recipe, '') = @key AND NOT (${RECIPE_SECOND_TRY})`})))
      ${retry ? '' : `AND NOT EXISTS (SELECT 1 FROM recipe_skips s WHERE s.recipe = @key AND s.ecosystem = c.ecosystem AND s.name = c.name AND s.version = c.version)`}
    ORDER BY c.${col} DESC, c.name, c.version`).all({ ecosystem, minWallets, ...(retry ? {} : { key: recipeKey }) }).filter(c => covers(c.name, c.version));
}

/** A version the recipe covers by name and cannot build (no tag, not in its repository): remembered, so it is not planned again. */
export function saveRecipeSkip(db, recipeKey, { ecosystem = 'npm', name, version }, reason) {
  db.prepare(`INSERT OR REPLACE INTO recipe_skips (recipe, ecosystem, name, version, reason) VALUES (?, ?, ?, ?, ?)`).run(recipeKey, ecosystem, name, version, reason);
}

/** The signed events kept from earlier, and keeping newer ones: [recipe id, author, event] each. Nothing is removed. */
export const storedRecipeEvents = (db) => db.prepare(`SELECT event FROM recipe_events`).all().flatMap(r => { try { return [JSON.parse(r.event)]; } catch { return []; } });
export function saveRecipeEvents(db, events) {
  db.transaction(() => {
    const ins = db.prepare(`INSERT OR REPLACE INTO recipe_events (recipe_id, author, event) VALUES (?, ?, ?)`);
    for (const [id, author, event] of events) ins.run(id, author, JSON.stringify(event));
  })();
}

export function saveRebuild(db, r) {
  db.transaction(() => {
    db.prepare(`INSERT OR REPLACE INTO rebuilds (ecosystem, name, version, result, note, artifact, sha256, repo_url, ref, commit_sha, toolchain, sandbox, log, seconds, phase, recipe, recipe_event, finished_at)
      VALUES (@ecosystem, @name, @version, @result, @note, @artifact, @sha256, @repoUrl, @ref, @commit, @toolchain, @sandbox, @log, @seconds, @phase, @recipe, @recipeEvent, CURRENT_TIMESTAMP)`)
      .run({ artifact: null, sha256: null, repoUrl: null, ref: null, commit: null, toolchain: null, sandbox: null, log: null, seconds: null, phase: null, recipe: null, recipeEvent: null, ...r });
    db.prepare(`INSERT INTO attempts (ecosystem, name, version, result, note, seconds, recipe) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(r.ecosystem, r.name, r.version, r.result, r.note ?? null, r.seconds ?? null, r.recipe ?? null);
  })();
}

// What a result says about the package, for whoever works through the failures and for the feed
// (site-export.mjs publishes the verdicts of a build that was compared, FEED_VERDICTS).
// "not-reproducible" only when the publisher's build, written down as a recipe, finished and what it packed
// differs. A difference of the generic build says more about the guessed command than about the package,
// and a failed step leaves nothing to compare: both are "we don't know how yet". "almost": every difference
// is explained, by docs or dev-only package.json fields (diffNote's "all explained"); line endings and package.json
// fields that never run on install are reproduced. Failures stored before that are not turned here: their note does
// not say whether an install script differed, so `run --retry` builds them again.
export const VERDICTS = ['reproduced', 'almost', 'not-reproducible', 'unknown-command', 'unknown-no-output', 'unknown-unsupported'];
export const VERDICT_SQL = `CASE
  WHEN r.result = 'reproduced' THEN 'reproduced'
  WHEN r.result = 'unsupported' THEN 'unknown-unsupported'
  WHEN r.result = 'failed' AND r.note LIKE 'Rebuilt tarball differs%' AND r.note LIKE '%; all explained: %' THEN 'almost'
  WHEN r.result = 'failed' AND r.note LIKE 'Rebuilt tarball differs%' AND r.recipe IS NOT NULL THEN 'not-reproducible'
  WHEN r.result = 'failed' AND r.note LIKE 'Rebuilt tarball differs%' THEN 'unknown-command'
  ELSE 'unknown-no-output' END`;

/** Results with their verdict, most wallets first; `verdict` narrows to one. */
export function verdicts(db, { verdict = null, limit = 50 } = {}) {
  return db.prepare(`SELECT * FROM (SELECT r.ecosystem, r.name, r.version, ${VERDICT_SQL} AS verdict, r.phase, r.recipe, r.note, IFNULL(c.wallets, 0) AS wallets
      FROM rebuilds r LEFT JOIN candidates c ON c.ecosystem = r.ecosystem AND c.name = r.name AND c.version = r.version)
    WHERE @verdict IS NULL OR verdict = @verdict ORDER BY wallets DESC, name, version LIMIT @limit`).all({ verdict, limit });
}

export function tally(db) {
  const results = Object.fromEntries(db.prepare(`SELECT result, COUNT(*) n FROM rebuilds GROUP BY result`).all().map(r => [r.result, r.n]));
  const byVerdict = Object.fromEntries(db.prepare(`SELECT ${VERDICT_SQL} AS v, COUNT(*) n FROM rebuilds r GROUP BY v`).all().map(r => [r.v, r.n]));
  const c = db.prepare(`SELECT COUNT(*) n, SUM(wallets >= 2) shared FROM candidates`).get();
  const todo = db.prepare(`SELECT COUNT(*) n FROM candidates c WHERE NOT EXISTS (SELECT 1 FROM rebuilds r WHERE r.ecosystem = c.ecosystem AND r.name = c.name AND r.version = c.version)
    AND NOT EXISTS (SELECT 1 FROM google g WHERE g.ecosystem = c.ecosystem AND g.name = c.name AND g.version = c.version)`).get().n;
  return { candidates: c.n, sharedByTwoOrMore: c.shared || 0, results, verdicts: byVerdict, notYetTried: todo };
}

export const getMeta = (db, key) => db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key)?.value ?? null;
export const setMeta = (db, key, value) => db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(key, String(value));
