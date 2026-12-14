import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DB_PATH = process.env.BUILD_SERVER_DB_PATH ?? join(__dirname, 'verifications.db');

let db = null;

/**
 * Initialize the database and create the verifications table if it does not exist.
 * @returns {Database.Database} The database instance
 */
export function initDb() {
  if (db) return db;
  db = new Database(DB_PATH);
  db.exec(`
    CREATE TABLE IF NOT EXISTS verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appId TEXT NOT NULL,
      platform TEXT NOT NULL,
      version TEXT NOT NULL,
      arch TEXT NOT NULL,
      type TEXT NOT NULL,
      verificationId TEXT NOT NULL,
      buildScriptEventId TEXT NOT NULL,
      assetKey TEXT NOT NULL DEFAULT '',
      endResult TEXT NOT NULL,
      createdAt TEXT DEFAULT (datetime('now')),
      updatedAt TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_verifications_app_platform_version
      ON verifications(appId, platform, version);
    CREATE INDEX IF NOT EXISTS idx_verifications_verification_id
      ON verifications(verificationId);
  `);
  // Databases created before assetKey existed. Their rows keep assetKey = ''
  // and only ever match lookups that have no asset (release builds).
  const columns = db.prepare('PRAGMA table_info(verifications)').all();
  if (!columns.some(column => column.name === 'assetKey')) {
    db.exec("ALTER TABLE verifications ADD COLUMN assetKey TEXT NOT NULL DEFAULT ''");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_verifications_asset_key
      ON verifications(appId, platform, assetKey);
  `);
  return db;
}

function getDb() {
  return initDb();
}

// assetKey identifies the exact file set of an asset build (see
// getAssetAttemptKey). Release builds have no asset and use ''.
function withAssetKey(row) {
  return { ...row, assetKey: row.assetKey ?? '' };
}

// An asset build is the same build when it is for the same file set, whatever
// version tag the registration claims; the same version can be registered with
// different files (e.g. another language split). Release builds have no files,
// so they are keyed by version.
// Rows of runs that ABS tries again later (see getRetryTries).
export const RETRIED_END_RESULTS = ['outage', 'no_verdict'];

const SAME_TARGET = `
      ((@assetKey = '' AND assetKey = '' AND version = @version)
        OR (@assetKey <> '' AND assetKey = @assetKey))`;

/**
 * Insert a new verification record.
 * @param {Object} row - { appId, platform, version, arch, type, verificationId, buildScriptEventId, assetKey?, endResult }
 * @returns {number} The inserted row id
 */
export function insert(row) {
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO verifications (appId, platform, version, arch, type, verificationId, buildScriptEventId, assetKey, endResult)
    VALUES (@appId, @platform, @version, @arch, @type, @verificationId, @buildScriptEventId, @assetKey, @endResult)
  `);
  const result = stmt.run(withAssetKey(row));
  return result.lastInsertRowid;
}

/**
 * Find a queued, errored or upload-pending verification attempt with the same
 * build inputs. An upload-pending result is published without a rebuild (#1053).
 * Release builds (no assetKey) are also matched when they finished with a
 * verdict: their target is the version itself, so nothing new can turn up and
 * rebuilding it every cycle would only republish the same result. Only
 * 'interrupted', 'outage' and 'no_verdict' release attempts are retried.
 * @param {Object} row - { appId, platform, version, arch, type, verificationId, buildScriptEventId, assetKey? }
 * @returns {Object|undefined}
 */
export function findQueuedOrErroredSimilarAttempt(row) {
  const database = getDb();
  const stmt = database.prepare(`
    SELECT *
    FROM verifications
    WHERE appId = @appId
      AND platform = @platform
      AND ${SAME_TARGET}
      AND arch = @arch
      AND type = @type
      AND verificationId = @verificationId
      AND buildScriptEventId = @buildScriptEventId
      AND (endResult IN ('queued', 'error', 'upload_pending')
        OR (@assetKey = '' AND endResult NOT IN ('interrupted', 'outage', 'no_verdict')))
    ORDER BY id DESC
    LIMIT 1
  `);
  return stmt.get(withAssetKey(row));
}

/**
 * Find the latest failed attempt that used a given build script event for the
 * same build target (app, platform, arch, type, and the asset's file set or,
 * for release builds, the version). A script that failed for one wallet
 * version or file set must still be tried for another.
 * @param {Object} row - { appId, platform, version, arch, type, buildScriptEventId, assetKey? }
 * @returns {Object|undefined}
 */
export function findErroredAttemptForBuildScript(row) {
  const database = getDb();
  const stmt = database.prepare(`
    SELECT *
    FROM verifications
    WHERE appId = @appId
      AND platform = @platform
      AND ${SAME_TARGET}
      AND arch = @arch
      AND type = @type
      AND buildScriptEventId = @buildScriptEventId
      AND endResult = 'error'
    ORDER BY id DESC
    LIMIT 1
  `);
  return stmt.get(withAssetKey(row));
}

/**
 * How many build scripts ended in error for the same build target, as in
 * findErroredAttemptForBuildScript.
 * @param {Object} row - { appId, platform, version, arch, type, assetKey? }
 * @returns {number}
 */
export function countErroredScripts(row) {
  const database = getDb();
  return database.prepare(`
    SELECT COUNT(DISTINCT buildScriptEventId) AS n
    FROM verifications
    WHERE appId = @appId
      AND platform = @platform
      AND ${SAME_TARGET}
      AND arch = @arch
      AND type = @type
      AND endResult = 'error'
  `).get(withAssetKey(row)).n;
}

/**
 * How often in a row a build script's run on the same build target ended
 * without a final result and is to be tried again: a package-server outage
 * (endResult 'outage', see outage-retry.mjs) or no verdict ('no_verdict', see
 * holdBackNoVerdict). Both count together, so the two retries cannot add up
 * to more runs than one of them allows. Also when the last of those runs
 * ended. Runs still queued or interrupted by a restart neither count nor
 * break the row; any other result does.
 * @param {Object} row - { appId, platform, version, arch, type, buildScriptEventId, assetKey? }
 * @returns {{ tries: number, lastRetryAt: number|null }} lastRetryAt in ms
 */
export function getRetryTries(row) {
  const database = getDb();
  const rows = database.prepare(`
    SELECT endResult, updatedAt
    FROM verifications
    WHERE appId = @appId
      AND platform = @platform
      AND ${SAME_TARGET}
      AND arch = @arch
      AND type = @type
      AND buildScriptEventId = @buildScriptEventId
      AND endResult NOT IN ('queued', 'interrupted')
    ORDER BY id DESC
  `).all(withAssetKey(row));
  const firstOther = rows.findIndex(found => !RETRIED_END_RESULTS.includes(found.endResult));
  const tries = firstOther === -1 ? rows.length : firstOther;
  // updatedAt is SQLite's datetime('now'): UTC, 'YYYY-MM-DD HH:MM:SS'.
  const lastRetryAt = tries > 0 ? Date.parse(`${rows[0].updatedAt.replace(' ', 'T')}Z`) : null;
  return { tries, lastRetryAt };
}

/**
 * Whether a file set of an app was built to an end: some attempt for it ended
 * in a result, 'error' or anything else that is not tried again. Queued,
 * interrupted, outage and no-verdict runs are not an end: the set still waits.
 * @param {Object} row - { appId, platform, assetKey }
 * @returns {boolean}
 */
export function hasFinishedAttemptForAsset(row) {
  const database = getDb();
  return Boolean(database.prepare(`
    SELECT 1
    FROM verifications
    WHERE appId = @appId
      AND platform = @platform
      AND assetKey = @assetKey
      AND endResult NOT IN ('queued', 'interrupted', 'outage', 'no_verdict')
    LIMIT 1
  `).get(row));
}

/**
 * Mark attempts still flagged as 'queued' as 'interrupted'. Meant to run once at
 * process start: no job can be queued yet, so any 'queued' row belongs to a
 * previous process that died before recording a result. Such rows would
 * otherwise block the same build forever (see findQueuedOrErroredSimilarAttempt).
 * @returns {number} Number of rows updated
 */
export function markStaleQueuedAttemptsAsInterrupted() {
  const database = getDb();
  const stmt = database.prepare(`
    UPDATE verifications
    SET endResult = 'interrupted', updatedAt = datetime('now')
    WHERE endResult = 'queued'
  `);
  return stmt.run().changes;
}

/**
 * Update a verification by id. Only provided fields are updated.
 * @param {number} id
 * @param {Object} updates - { appId?, platform?, version?, arch?, type?, verificationId?, buildScriptEventId?, endResult? }
 * @returns {number} Number of rows updated (0 or 1)
 */
export function update(id, updates) {
  const database = getDb();
  const allowed = ['appId', 'platform', 'version', 'arch', 'type', 'verificationId', 'buildScriptEventId', 'endResult'];
  const setParts = [];
  const params = [];

  for (const key of allowed) {
    if (updates[key] !== undefined) {
      setParts.push(`${key} = ?`);
      params.push(updates[key]);
    }
  }
  if (setParts.length === 0) return 0;

  setParts.push("updatedAt = datetime('now')");
  params.push(id);
  const sql = `UPDATE verifications SET ${setParts.join(', ')} WHERE id = ?`;
  const stmt = database.prepare(sql);
  const result = stmt.run(...params);
  return result.changes;
}

/**
 * List verification attempts for an app, optionally for one version only.
 * @param {string} appId
 * @param {string} [version]
 * @returns {Object[]} Rows, oldest first
 */
export function listByApp(appId, version) {
  const database = getDb();
  const stmt = database.prepare(`
    SELECT *
    FROM verifications
    WHERE appId = @appId
      AND (@version IS NULL OR version = @version)
    ORDER BY id
  `);
  return stmt.all({ appId, version: version ?? null });
}

/**
 * Get one verification attempt by row id.
 * @param {number} id
 * @returns {Object|undefined}
 */
export function getById(id) {
  return getDb().prepare('SELECT * FROM verifications WHERE id = ?').get(id);
}

/**
 * Delete one verification attempt by row id, so the ABS no longer treats that
 * build as already attempted.
 * @param {number} id
 * @returns {number} Number of rows deleted (0 or 1)
 */
export function deleteById(id) {
  return getDb().prepare('DELETE FROM verifications WHERE id = ?').run(id).changes;
}

/**
 * Close the database connection. Call when shutting down the process.
 */
export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}
