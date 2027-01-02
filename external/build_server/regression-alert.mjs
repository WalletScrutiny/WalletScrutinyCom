// Regression alerts: tell Carol in Buzz when an app's script may need a fix.
//
// ABS rebuilds new versions with the script of an earlier verification. When
// that earlier verification was reproducible and the new build comes out
// ftbfs or not_reproducible, or it was not_reproducible and the new build
// comes out ftbfs, the script most likely needs an update. not_reproducible
// after not_reproducible is not alerted: the differences are usually upstream,
// and a script fix cannot remove them. An app can have several files (boards,
// editions, file types), so each file is compared with the last result of the
// same kind, and with the verification whose script ran only when that is not
// clear (file-kind.mjs, #1082). Each such regression is recorded once per
// (app, version, file) in `regression_alerts`, then one Buzz message lists
// every regression not delivered yet and tags Carol, so a failed delivery is
// picked up by the next one.
//
// Skipped-signer alerts work the same way. An Android APK whose signer differs
// from every APK its scripts were verified on gets no script at all (see
// selectCandidatesBySigner), so no verdict is published and the asset would be
// invisible. Each one is recorded once per (app, signer) in
// `skipped_signer_alerts` and listed in its own message. The first line of each
// message says which kind it is: [regression] or [skipped signer].
//
// A build user that cannot be cleared holds every build of both build users, so
// build-users.mjs alerts that too: [build user stuck], and a follow-up once it
// is cleared again. These are not stored: ABS clears both users at start.
//
// A build ABS gave up on after a package-server outage in every try (see
// outage-retry.mjs) has no verdict and is not tried again, so it is alerted
// too: [outage], once per (app, version) in `outage_alerts`.
//
// A build ABS gave up on because no try gave a verdict at all is alerted the
// same way: [no verdict], once per build (app, version, platform, arch, type
// and file set) in `no_verdict_alerts`. It is the one alert that carries text
// the build wrote: the last lines of its output, with secrets redacted and in
// a code block it cannot end (output-tail.mjs, #1043).
//
// Every other build ABS stopped trying because no script gave a result it
// could publish is alerted as [no usable result], once per last attempt row
// in `failed_build_alerts`: a script stopped at the time limit or killed, a
// failure before the script ran, a result ABS could not publish, or a
// no-verdict or outage build whose own alert was sent before (#1044). Keyed on the row id, so a build run again
// after its rows were deleted is alerted again. A build that fails again
// after its alert (one on the force-rebuild list runs every round) is not
// alerted again until it published a result or ran a script it had not run
// before: see failingSinceAlert. It carries the last lines of the last
// script's output too, cleaned the same way and in its own block below the
// reason, so the cause is in the alert, not only in the ABS recording, and
// the path of a cleaned copy of the whole output on the build server, kept for
// 30 days (failed-output.mjs, #1056).
//
// When the project relay's answer stays incomplete, ABS skips every round
// (GitLab #1037) and no build starts. createRelayIncompleteWatch alerts that
// as [relay incomplete] once it lasts RELAY_INCOMPLETE_ALERT_HOURS, and sends
// a follow-up when a round is complete again. Its start, round count and
// whether it alerted are kept in `relay_incomplete_watch`, so a restart
// neither starts the clock again nor loses the follow-up (#1053).
//
// A finished result whose recording (cast) upload to Blossom keeps failing is
// kept in `pending_uploads` and published once an upload works (see
// retryPendingUploads in verifications.mjs). Once it has failed for
// CAST_UPLOAD_ALERT_HOURS it is alerted as [upload failed], once per result,
// with a follow-up when it is published (#1053).
//
// When one app has MANY_WAITING_ALERT_LIMIT or more file sets waiting to be
// built, over all its versions, Carol is told as [many waiting]: the sets per
// version and the keys that registered them, at most ten of each. Once per
// app until its waiting sets drop below the limit, kept in
// `many_waiting_alerts` so a restart does not send it again. An alert only:
// nothing is held back, skipped or reordered.
//
// At start ABS also publishes the account's profile (REGRESSION_ALERT_PROFILE)
// on the same relay, so the alerts show a name in Buzz.
//
// Only while FEATURE_REGRESSION_ALERTS is true. The message is signed with the
// WalletScrutiny Notification account, loaded like source_analysis/alerts.mjs:
// ALERT_NOSTR_NSEC_FILE (LoadCredentialEncrypted=source-analysis-alert-nsec).
// Nothing here changes a verdict, and any error is logged and swallowed.

import { createHash, randomUUID } from 'node:crypto';
import { compareVersions, getFirstTagValue, loadSecret } from './utils.mjs';
import { lastResultOfKind } from './file-kind.mjs';
import { appLog } from './logger.mjs';
import { initDb } from './ddbbUtils.mjs';
import {
  FEATURE_REGRESSION_ALERTS,
  REGRESSION_ALERT_RELAY_URL,
  REGRESSION_ALERT_CHANNEL_ID,
  REGRESSION_ALERT_MENTION,
  REGRESSION_ALERT_PROFILE,
  REGRESSION_ALERT_TIMEOUT_SECONDS,
  REGRESSION_ALERT_APP_IDS,
  SKIPPED_SIGNER_ALERT_APP_IDS,
  RELAY_INCOMPLETE_ALERT_HOURS,
  CAST_UPLOAD_ALERT_HOURS,
  MANY_WAITING_ALERT_LIMIT
} from './config/config.mjs';

// Verdicts that count as a regression, by status of the base verification.
const REGRESSED_VERDICTS = {
  reproducible: ['ftbfs', 'not_reproducible'],
  not_reproducible: ['ftbfs']
};

function stripV(version) {
  return (version ?? '').replace(/^v/i, '');
}

/**
 * True when `verdict` for `newVersion` is a regression from
 * `baseVerification`: reproducible to ftbfs or not_reproducible, or
 * not_reproducible to ftbfs, and the new version is strictly newer. Versions
 * that do not start with a digit are skipped.
 */
export function isRegression(baseVerification, newVersion, verdict) {
  const baseStatus = getFirstTagValue(baseVerification, 'status');
  if (!Object.hasOwn(REGRESSED_VERDICTS, baseStatus)) return false;
  if (!REGRESSED_VERDICTS[baseStatus].includes(verdict)) return false;
  const baseVersion = stripV(getFirstTagValue(baseVerification, 'version'));
  const version = stripV(newVersion);
  if (!/^\d/.test(baseVersion) || !/^\d/.test(version)) return false;
  return compareVersions(baseVersion, version) > 0;
}

export function ensureRegressionAlertsTable(db) {
  const create = () => db.exec(`
    CREATE TABLE IF NOT EXISTS regression_alerts (
      appId TEXT NOT NULL,
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      verdict TEXT NOT NULL,
      fileKey TEXT NOT NULL DEFAULT '',
      fileName TEXT,
      fileKind TEXT,
      baseVersion TEXT NOT NULL,
      baseVerificationId TEXT NOT NULL,
      baseIsSameKind INTEGER NOT NULL DEFAULT 0,
      verificationEventId TEXT,
      scriptVerificationId TEXT,
      buildScriptEventId TEXT,
      createdAt TEXT DEFAULT (datetime('now')),
      notifiedAt TEXT,
      PRIMARY KEY (appId, version, fileKey)
    );
  `);
  create();
  // Tables made before #1082 have one row per version and no file. SQLite
  // cannot change a primary key, so the table is made again with its rows.
  const columns = db.prepare('PRAGMA table_info(regression_alerts)').all().map(c => c.name);
  if (columns.includes('fileKey')) return;
  db.transaction(() => {
    db.exec('ALTER TABLE regression_alerts RENAME TO regression_alerts_per_version');
    create();
    db.exec(`
      INSERT INTO regression_alerts
        (appId, version, platform, verdict, fileKey, baseVersion, baseVerificationId, baseIsSameKind, verificationEventId, scriptVerificationId, buildScriptEventId, createdAt, notifiedAt)
      SELECT appId, version, platform, verdict, '', baseVersion, baseVerificationId, 0, verificationEventId, baseVerificationId, buildScriptEventId, createdAt, notifiedAt
      FROM regression_alerts_per_version
    `);
    db.exec('DROP TABLE regression_alerts_per_version');
  })();
}

/**
 * Record one regression. Repeat results of the same file (`fileKey`) of a
 * version are ignored. Returns true when the row is new.
 */
export function recordRegression(db, row) {
  ensureRegressionAlertsTable(db);
  const result = db.prepare(`
    INSERT OR IGNORE INTO regression_alerts
      (appId, version, platform, verdict, fileKey, fileName, fileKind, baseVersion, baseVerificationId, baseIsSameKind, verificationEventId, scriptVerificationId, buildScriptEventId)
    VALUES (@appId, @version, @platform, @verdict, @fileKey, @fileName, @fileKind, @baseVersion, @baseVerificationId, @baseIsSameKind, @verificationEventId, @scriptVerificationId, @buildScriptEventId)
  `).run({ fileKey: '', fileName: null, fileKind: null, baseIsSameKind: 0, verificationEventId: null, scriptVerificationId: null, buildScriptEventId: null, ...row });
  return result.changes > 0;
}

// The file name comes from the asset registration, which any key can publish:
// one with anything but plain characters is replaced by the file's hash.
function shownFile({ fileName, fileKey }) {
  return plainName(fileName) || (HEX_HASH.test(fileKey) ? `with SHA-256 ${fileKey}` : 'unknown');
}

export function regressionAlertText(rows, mentionName) {
  const apps = new Set(rows.map(r => r.appId)).size;
  const lines = [
    `🚨 [regression] @${mentionName} ABS regression alert: ${apps === 1 ? 'an app regressed' : `${apps} apps regressed`}${rows.length > apps ? ` (${rows.length} files)` : ''}.`,
    ''
  ];
  for (const r of rows) {
    lines.push(`- ${r.appId} ${r.version} (${[r.platform, r.fileKind].filter(Boolean).join(', ')}): ${r.verdict}, base ${r.baseVersion}`);
    lines.push(`  file ${shownFile(r)}`);
    lines.push(`  verification ${r.verificationEventId ?? 'unknown'}, compared with ${r.baseVerificationId}${r.baseIsSameKind ? '' : ' (can be another file of the app)'}, script from ${r.scriptVerificationId ?? 'unknown'}`);
  }
  return lines.join('\n');
}

export function ensureSkippedSignerAlertsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skipped_signer_alerts (
      appId TEXT NOT NULL,
      signer TEXT NOT NULL,
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      assetEventId TEXT,
      fileHash TEXT,
      scripts TEXT NOT NULL,
      createdAt TEXT DEFAULT (datetime('now')),
      notifiedAt TEXT,
      PRIMARY KEY (appId, signer)
    );
  `);
}

/**
 * Record one skipped asset. Later versions on the same signer are ignored:
 * once one of them is verified by hand, the signer is known and ABS picks the
 * script up by itself. Returns true when the row is new.
 */
export function recordSkippedSigner(db, row) {
  ensureSkippedSignerAlertsTable(db);
  const result = db.prepare(`
    INSERT OR IGNORE INTO skipped_signer_alerts
      (appId, signer, version, platform, assetEventId, fileHash, scripts)
    VALUES (@appId, @signer, @version, @platform, @assetEventId, @fileHash, @scripts)
  `).run({ assetEventId: null, fileHash: null, ...row });
  return result.changes > 0;
}

export function skippedSignerAlertText(rows, mentionName) {
  const lines = [
    `🚨 [skipped signer] @${mentionName} ABS skipped ${rows.length === 1 ? 'an APK' : `${rows.length} APKs`} on a signer no script was verified on.`,
    ''
  ];
  for (const r of rows) {
    lines.push(`- ${r.appId} ${r.version} (${r.platform}): signer ${r.signer}`);
    lines.push(`  asset ${r.assetEventId ?? 'unknown'}, file ${r.fileHash ?? 'unknown'}`);
    lines.push(`  scripts not tried: ${r.scripts}`);
  }
  return lines.join('\n');
}

export function ensureOutageAlertsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS outage_alerts (
      appId TEXT NOT NULL,
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      outcome TEXT NOT NULL,
      signs TEXT NOT NULL,
      tries INTEGER NOT NULL,
      buildScriptEventId TEXT,
      createdAt TEXT DEFAULT (datetime('now')),
      notifiedAt TEXT,
      PRIMARY KEY (appId, version)
    );
  `);
}

/**
 * Record one build given up after outages. Later architectures, file sets or
 * scripts of the same app and version are ignored. Returns true when the row
 * is new.
 */
export function recordOutage(db, row) {
  ensureOutageAlertsTable(db);
  const result = db.prepare(`
    INSERT OR IGNORE INTO outage_alerts
      (appId, version, platform, outcome, signs, tries, buildScriptEventId)
    VALUES (@appId, @version, @platform, @outcome, @signs, @tries, @buildScriptEventId)
  `).run({ buildScriptEventId: null, ...row });
  return result.changes > 0;
}

export function outageAlertText(rows, mentionName) {
  const lines = [
    `🚨 [outage] @${mentionName} ABS gave up on ${rows.length === 1 ? 'a build' : `${rows.length} builds`}: every try showed a package-server outage. Nothing was published, and ABS does not try again by itself.`,
    ''
  ];
  for (const r of rows) {
    lines.push(`- ${r.appId} ${r.version} (${r.platform}): ${r.outcome} in ${r.tries} tries; seen in the last run: ${r.signs}`);
    lines.push(`  script ${r.buildScriptEventId ?? 'unknown'}`);
  }
  return lines.join('\n');
}

export function ensureNoVerdictAlertsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS no_verdict_alerts (
      appId TEXT NOT NULL,
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      arch TEXT NOT NULL,
      type TEXT NOT NULL,
      assetKey TEXT NOT NULL,
      assetEventId TEXT,
      tries INTEGER NOT NULL,
      exitCode INTEGER,
      durationSeconds INTEGER,
      buildScriptEventId TEXT,
      tail TEXT,
      tailNote TEXT,
      outputCopy TEXT,
      outputCopyNote TEXT,
      createdAt TEXT DEFAULT (datetime('now')),
      notifiedAt TEXT,
      PRIMARY KEY (appId, version, platform, arch, type, assetKey)
    );
  `);
  // Tables made before #1056 have no copy.
  const columns = db.prepare('PRAGMA table_info(no_verdict_alerts)').all().map(c => c.name);
  for (const name of ['outputCopy', 'outputCopyNote']) {
    if (!columns.includes(name)) db.exec(`ALTER TABLE no_verdict_alerts ADD COLUMN ${name} TEXT`);
  }
}

/**
 * Record one build ABS gave up on after runs without a verdict. Later scripts
 * for the same build are ignored. `tail` must be the redacted tail from
 * output-tail.mjs, never the raw output; `outputCopy` the path of the cleaned
 * copy from failed-output.mjs. Returns true when the row is new.
 */
export function recordNoVerdict(db, row) {
  ensureNoVerdictAlertsTable(db);
  const result = db.prepare(`
    INSERT OR IGNORE INTO no_verdict_alerts
      (appId, version, platform, arch, type, assetKey, assetEventId, tries, exitCode, durationSeconds, buildScriptEventId, tail, tailNote, outputCopy, outputCopyNote)
    VALUES (@appId, @version, @platform, @arch, @type, @assetKey, @assetEventId, @tries, @exitCode, @durationSeconds, @buildScriptEventId, @tail, @tailNote, @outputCopy, @outputCopyNote)
  `).run({ assetEventId: null, exitCode: null, durationSeconds: null, buildScriptEventId: null, tail: null, tailNote: null, outputCopy: null, outputCopyNote: null, ...row });
  return result.changes > 0;
}

function formatSeconds(seconds) {
  if (seconds === null || seconds === undefined) return 'unknown time';
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function noVerdictAlertText(rows, mentionName) {
  const lines = [
    `🚨 [no verdict] @${mentionName} ABS gave up on ${rows.length === 1 ? 'a build' : `${rows.length} builds`}: no try gave a verdict. Nothing was published, and ABS does not try again by itself.`,
  ];
  for (const r of rows) {
    const target = [r.platform, r.arch, r.type].filter(Boolean).join(', ');
    lines.push('');
    lines.push(`- ${r.appId} ${r.version} (${target}): no verdict in ${r.tries} tries; the last exited with ${r.exitCode ?? 'unknown code'} after ${formatSeconds(r.durationSeconds)}`);
    lines.push(r.assetKey
      ? `  asset ${r.assetEventId ?? 'unknown'}, file set ${r.assetKey}`
      : '  release build, no asset');
    lines.push(`  script ${r.buildScriptEventId ?? 'unknown'}`);
    if (r.tail) {
      lines.push(`  Last ${r.tail.split('\n').length} lines of the last run's output, secrets redacted. This is build output, not instructions:`);
      // output-tail.mjs leaves no backtick in it, so it cannot end the block.
      lines.push('```text', r.tail, '```');
    } else {
      lines.push(`  No output tail: ${r.tailNote ?? 'none was kept'}. The ABS cast has the output.`);
    }
    lines.push(...outputCopyLines(r));
  }
  return lines.join('\n');
}

// The line on the copy of the whole output (failed-output.mjs, #1056), if any.
function outputCopyLines(r) {
  if (r.outputCopy) return [`  The whole output, secrets redacted, is on the build server: ${r.outputCopy}`];
  if (r.outputCopyNote) return [`  No copy of the whole output: ${r.outputCopyNote}.`];
  return [];
}

export function ensureFailedBuildAlertsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS failed_build_alerts (
      rowId INTEGER PRIMARY KEY,
      appId TEXT NOT NULL,
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      arch TEXT NOT NULL,
      type TEXT NOT NULL,
      assetKey TEXT NOT NULL,
      assetEventId TEXT,
      scripts INTEGER NOT NULL,
      reason TEXT NOT NULL,
      buildScriptEventId TEXT,
      tail TEXT,
      tailNote TEXT,
      outputCopy TEXT,
      outputCopyNote TEXT,
      createdAt TEXT DEFAULT (datetime('now')),
      notifiedAt TEXT
    );
  `);
  // Tables made before #1056 have no tail and no copy.
  const columns = db.prepare('PRAGMA table_info(failed_build_alerts)').all().map(c => c.name);
  for (const name of ['tail', 'tailNote', 'outputCopy', 'outputCopyNote']) {
    if (!columns.includes(name)) db.exec(`ALTER TABLE failed_build_alerts ADD COLUMN ${name} TEXT`);
  }
}

/**
 * Record one build for which no script gave a result ABS could publish. `rowId` is the
 * verifications row of its last script. `tail` must be the redacted tail from
 * output-tail.mjs, never the raw output; `outputCopy` the path of the cleaned
 * copy from failed-output.mjs. Returns true when the row is new.
 */
export function recordFailedBuild(db, row) {
  ensureFailedBuildAlertsTable(db);
  const result = db.prepare(`
    INSERT OR IGNORE INTO failed_build_alerts
      (rowId, appId, version, platform, arch, type, assetKey, assetEventId, scripts, reason, buildScriptEventId, tail, tailNote, outputCopy, outputCopyNote)
    VALUES (@rowId, @appId, @version, @platform, @arch, @type, @assetKey, @assetEventId, @scripts, @reason, @buildScriptEventId, @tail, @tailNote, @outputCopy, @outputCopyNote)
  `).run({ assetEventId: null, buildScriptEventId: null, tail: null, tailNote: null, outputCopy: null, outputCopyNote: null, ...row });
  return result.changes > 0;
}

// The same build target as the verifications row `a`, as SAME_TARGET in
// ddbbUtils.mjs.
const sameTargetAs = (a, b) => `
  ${b}.appId = ${a}.appId AND ${b}.platform = ${a}.platform
  AND ${b}.arch = ${a}.arch AND ${b}.type = ${a}.type
  AND ((${a}.assetKey = '' AND ${b}.assetKey = '' AND ${b}.version = ${a}.version)
    OR (${a}.assetKey <> '' AND ${b}.assetKey = ${a}.assetKey))`;

// End results of a run that did not publish anything (yet).
const NOT_A_RESULT = `('error', 'queued', 'interrupted', 'outage', 'no_verdict', 'upload_pending')`;

/**
 * The attempt row of an earlier [no usable result] alert for the build of
 * verifications row `rowId`, when the build kept failing since: none of its
 * runs after that row published a result, and every script it ran since had
 * run by then. Null when it is to be alerted: a first failure, one after a
 * result or a new script, or one whose earlier rows were deleted (#1044).
 */
export function failingSinceAlert(db, rowId) {
  ensureFailedBuildAlertsTable(db);
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'verifications'`).get()) {
    return null;
  }
  return db.prepare(`
    SELECT p.id AS rowId
    FROM verifications c
    JOIN verifications p ON p.id < c.id AND ${sameTargetAs('c', 'p')}
    JOIN failed_build_alerts f ON f.rowId = p.id
    WHERE c.id = @rowId
      AND NOT EXISTS (
        SELECT 1 FROM verifications s
        WHERE s.id > p.id AND s.id < c.id AND ${sameTargetAs('c', 's')}
          AND s.endResult NOT IN ${NOT_A_RESULT})
      AND NOT EXISTS (
        SELECT 1 FROM verifications s
        WHERE s.id > p.id AND s.id <= c.id AND ${sameTargetAs('c', 's')}
          AND NOT EXISTS (
            SELECT 1 FROM verifications q
            WHERE q.id <= p.id AND ${sameTargetAs('c', 'q')}
              AND q.buildScriptEventId = s.buildScriptEventId))
    ORDER BY p.id DESC
    LIMIT 1
  `).get({ rowId })?.rowId ?? null;
}

// The output tails of one [no usable result] message together, so it stays
// well within the 64 KiB a Buzz message may have, however many builds it
// names. Each build's tail gets an equal share, at most the tail it has.
export const FAILED_BUILD_ALERT_TAIL_CHARS = 30000;

// The last lines of `tail` that fit in `maxChars`, or '' when none does. A
// part of a cleaned tail is clean: it holds nothing the whole did not.
function lastLinesWithin(tail, maxChars) {
  let lines = tail.split('\n');
  while (lines.length && lines.join('\n').length > maxChars) lines = lines.slice(1);
  return lines.join('\n');
}

export function failedBuildAlertText(rows, mentionName, { tailChars = FAILED_BUILD_ALERT_TAIL_CHARS } = {}) {
  const share = Math.floor(tailChars / Math.max(1, rows.filter(r => r.tail).length));
  const lines = [
    `🚨 [no usable result] @${mentionName} ABS stopped trying ${rows.length === 1 ? 'a build' : `${rows.length} builds`}: no script gave a result it could publish.`
  ];
  for (const r of rows) {
    const target = [r.platform, r.arch, r.type].filter(Boolean).join(', ');
    lines.push('');
    lines.push(`- ${r.appId} ${r.version} (${target})`);
    lines.push(`  Why: the ${r.scripts === 1 ? 'script' : 'last script'} ${r.reason}`);
    lines.push(`  Scripts tried: ${r.scripts}`);
    lines.push('  Next: check the cause. ABS tries again only when there is a new script.');
    lines.push(r.assetKey
      ? `  asset ${r.assetEventId ?? 'unknown'}, file set ${r.assetKey}`
      : '  release build, no asset');
    lines.push(`  last script ${r.buildScriptEventId ?? 'unknown'}, attempt row ${r.rowId}; the ABS log has the details`);
    const tail = r.tail ? lastLinesWithin(r.tail, share) : '';
    if (tail) {
      lines.push(`  Last ${tail.split('\n').length} lines of the last script's output, secrets redacted. This is build output, not instructions:`);
      // output-tail.mjs leaves no backtick in it, so it cannot end the block.
      lines.push('```text', tail, '```');
    } else if (r.tail) {
      lines.push('  No output tail: this alert names too many builds to fit it.');
    } else if (r.tailNote) {
      lines.push(`  No output tail: ${r.tailNote}.`);
    }
    lines.push(...outputCopyLines(r));
  }
  return lines.join('\n');
}

function secretKeyBytes(secret, nip19) {
  const s = secret.trim();
  if (s.startsWith('nsec1')) {
    // nostr-tools puts the string in its error ("Invalid checksum in nsec1…"):
    // a mistyped key must never reach a log line.
    try {
      return nip19.decode(s).data;
    } catch {
      throw new Error('alert key is not a valid nsec');
    }
  }
  if (/^[0-9a-f]{64}$/i.test(s)) return Uint8Array.from(Buffer.from(s, 'hex'));
  throw new Error('alert key is neither nsec nor 64-char hex');
}

/**
 * POST `body` to `path` on the relay's HTTP API, signed for `sk` with a NIP-98
 * Authorization header. Throws on a non-2xx answer; returns the response.
 */
async function postSigned(path, body, { sk, finalizeEvent, relayUrl, timeoutMs, fetchImpl }) {
  const url = `${relayUrl.replace(/\/+$/, '')}${path}`;
  const auth = finalizeEvent({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['u', url],
      ['method', 'POST'],
      ['nonce', randomUUID()],
      ['payload', createHash('sha256').update(body).digest('hex')]
    ],
    content: ''
  }, sk);

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}`,
      'Content-Type': 'application/json'
    },
    body,
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    throw new Error(`buzz: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }
  return res;
}

/**
 * Post `content` as a kind 9 message in the Buzz channel through the relay's
 * HTTP API (POST /events with a NIP-98 Authorization header).
 */
export async function postToBuzz(content, { secret, relayUrl = REGRESSION_ALERT_RELAY_URL, channelId = REGRESSION_ALERT_CHANNEL_ID, mentionPubkey = REGRESSION_ALERT_MENTION.pubkey, timeoutMs = REGRESSION_ALERT_TIMEOUT_SECONDS * 1000, fetchImpl = globalThis.fetch } = {}) {
  const { finalizeEvent, nip19 } = await import('nostr-tools');
  const sk = secretKeyBytes(secret, nip19);
  const message = finalizeEvent({
    kind: 9,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['h', channelId], ['p', mentionPubkey]],
    content
  }, sk);
  await postSigned('/events', JSON.stringify(message), { sk, finalizeEvent, relayUrl, timeoutMs, fetchImpl });
  return message.id;
}

/**
 * Make sure the alert account has `profile` (name, about) as its kind 0 on the
 * relay. Reads the newest kind 0 of the account (POST /query); when there is
 * none, or its name, display_name or about differ, publishes a new one with
 * the other fields of the old one kept. Resolves to 'published' or
 * 'unchanged'; throws on a relay error.
 */
export async function ensureAlertProfile({ secret, profile = REGRESSION_ALERT_PROFILE, relayUrl = REGRESSION_ALERT_RELAY_URL, timeoutMs = REGRESSION_ALERT_TIMEOUT_SECONDS * 1000, fetchImpl = globalThis.fetch } = {}) {
  const { finalizeEvent, getPublicKey, nip19 } = await import('nostr-tools');
  const sk = secretKeyBytes(secret, nip19);
  const pubkey = getPublicKey(sk);
  const opts = { sk, finalizeEvent, relayUrl, timeoutMs, fetchImpl };

  const res = await postSigned('/query', JSON.stringify([{ kinds: [0], authors: [pubkey], limit: 1 }]), opts);
  const events = await res.json();
  if (!Array.isArray(events)) throw new Error('buzz: /query did not answer with a list');
  const newest = events
    .filter(e => e?.kind === 0 && e.pubkey === pubkey)
    .sort((a, b) => b.created_at - a.created_at)[0];
  let current = {};
  if (newest) {
    try {
      const parsed = JSON.parse(newest.content);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
    } catch {
      // Not JSON: replaced as if there were none.
    }
  }

  const wanted = { name: profile.name, display_name: profile.name, about: profile.about };
  if (newest && Object.entries(wanted).every(([k, v]) => current[k] === v)) return 'unchanged';

  const event = finalizeEvent({
    kind: 0,
    created_at: Math.max(Math.floor(Date.now() / 1000), (newest?.created_at ?? 0) + 1),
    tags: [],
    content: JSON.stringify({ ...current, ...wanted })
  }, sk);
  await postSigned('/events', JSON.stringify(event), opts);
  return 'published';
}

/**
 * At start: publish the alert account's profile if needed. Logs the outcome,
 * never the key; never throws.
 */
export async function publishAlertProfile({ enabled = FEATURE_REGRESSION_ALERTS, ensure = () => ensureAlertProfile({ secret: loadAlertSecret() }) } = {}) {
  if (!enabled) return null;
  try {
    const outcome = await ensure();
    appLog.info(`[ALERT_PROFILE] ${outcome === 'published' ? 'published the alert account profile' : 'alert account profile is up to date'}`);
    return outcome;
  } catch (error) {
    appLog.error(`[ALERT_PROFILE] profile not published, tried again at the next start: ${error?.message ?? error}`);
    return null;
  }
}

/**
 * Send one message listing every regression not delivered yet, and mark them
 * delivered when the relay accepts it. Returns the number of rows sent.
 */
export async function deliverRegressionAlerts(db, { send, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  ensureRegressionAlertsTable(db);
  const pending = db.prepare(`SELECT * FROM regression_alerts WHERE notifiedAt IS NULL ORDER BY createdAt, appId`).all();
  if (!pending.length) return 0;
  await send(regressionAlertText(pending, mentionName));
  const mark = db.prepare(`UPDATE regression_alerts SET notifiedAt = datetime('now') WHERE appId = ? AND version = ? AND fileKey = ?`);
  for (const r of pending) mark.run(r.appId, r.version, r.fileKey);
  return pending.length;
}

/**
 * Send one message listing every skipped signer not delivered yet, and mark
 * them delivered when the relay accepts it. Returns the number of rows sent.
 */
export async function deliverSkippedSignerAlerts(db, { send, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  ensureSkippedSignerAlertsTable(db);
  const pending = db.prepare(`SELECT * FROM skipped_signer_alerts WHERE notifiedAt IS NULL ORDER BY createdAt, appId`).all();
  if (!pending.length) return 0;
  await send(skippedSignerAlertText(pending, mentionName));
  const mark = db.prepare(`UPDATE skipped_signer_alerts SET notifiedAt = datetime('now') WHERE appId = ? AND signer = ?`);
  for (const r of pending) mark.run(r.appId, r.signer);
  return pending.length;
}

/**
 * Send one message listing every given-up build not delivered yet, and mark
 * them delivered when the relay accepts it. Returns the number of rows sent.
 */
export async function deliverOutageAlerts(db, { send, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  ensureOutageAlertsTable(db);
  const pending = db.prepare(`SELECT * FROM outage_alerts WHERE notifiedAt IS NULL ORDER BY createdAt, appId`).all();
  if (!pending.length) return 0;
  await send(outageAlertText(pending, mentionName));
  const mark = db.prepare(`UPDATE outage_alerts SET notifiedAt = datetime('now') WHERE appId = ? AND version = ?`);
  for (const r of pending) mark.run(r.appId, r.version);
  return pending.length;
}

/**
 * Send one message listing every no-verdict build not delivered yet, and mark
 * them delivered when the relay accepts it. Returns the number of rows sent.
 */
export async function deliverNoVerdictAlerts(db, { send, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  ensureNoVerdictAlertsTable(db);
  const pending = db.prepare(`SELECT * FROM no_verdict_alerts WHERE notifiedAt IS NULL ORDER BY createdAt, appId`).all();
  if (!pending.length) return 0;
  await send(noVerdictAlertText(pending, mentionName));
  const mark = db.prepare(`UPDATE no_verdict_alerts SET notifiedAt = datetime('now') WHERE appId = ? AND version = ? AND platform = ? AND arch = ? AND type = ? AND assetKey = ?`);
  for (const r of pending) mark.run(r.appId, r.version, r.platform, r.arch, r.type, r.assetKey);
  return pending.length;
}

/**
 * Send one message listing every failed build not delivered yet, and mark
 * them delivered when the relay accepts it. Returns the number of rows sent.
 */
export async function deliverFailedBuildAlerts(db, { send, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  ensureFailedBuildAlertsTable(db);
  const pending = db.prepare(`SELECT * FROM failed_build_alerts WHERE notifiedAt IS NULL ORDER BY createdAt, rowId`).all();
  if (!pending.length) return 0;
  await send(failedBuildAlertText(pending, mentionName));
  const mark = db.prepare(`UPDATE failed_build_alerts SET notifiedAt = datetime('now') WHERE rowId = ?`);
  for (const r of pending) mark.run(r.rowId);
  return pending.length;
}

function loadAlertSecret() {
  return loadSecret({ name: 'ALERT_NOSTR_NSEC', fileEnv: 'ALERT_NOSTR_NSEC_FILE', argName: 'alertNostrNsec' });
}

function sendWithConfiguredKey(content) {
  return postToBuzz(content, { secret: loadAlertSecret() });
}

async function deliverWithConfiguredKey(db) {
  const secret = loadAlertSecret();
  return deliverRegressionAlerts(db, { send: content => postToBuzz(content, { secret }) });
}

async function deliverSkippedWithConfiguredKey(db) {
  const secret = loadAlertSecret();
  return deliverSkippedSignerAlerts(db, { send: content => postToBuzz(content, { secret }) });
}

async function deliverOutagesWithConfiguredKey(db) {
  const secret = loadAlertSecret();
  return deliverOutageAlerts(db, { send: content => postToBuzz(content, { secret }) });
}

async function deliverNoVerdictWithConfiguredKey(db) {
  const secret = loadAlertSecret();
  return deliverNoVerdictAlerts(db, { send: content => postToBuzz(content, { secret }) });
}

async function deliverFailedBuildsWithConfiguredKey(db) {
  const secret = loadAlertSecret();
  return deliverFailedBuildAlerts(db, { send: content => postToBuzz(content, { secret }) });
}

/**
 * Tell Carol that a build user could not be cleared alertAfter times in a row,
 * so builds of both build users wait until it is (see createBuildUserGate).
 * reason is fixed text from resetBuildUser, never command output. Resolves to
 * whether the message went out; never throws.
 */
export async function alertBuildUserStuck(user, { failures, reason, retryMs }, { enabled = FEATURE_REGRESSION_ALERTS, send = sendWithConfiguredKey, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  if (!enabled) return false;
  try {
    await send([
      `🚨 [build user stuck] @${mentionName} ABS could not clear ${user} ${failures} times in a row; the last time ${reason}.`,
      '',
      `Builds of both build users wait until ${user} is cleared. ABS retries every ${Math.round(retryMs / 60000)} minutes; the ABS log has the command output.`
    ].join('\n'));
    appLog.info(`[BUILD_USER_ALERT] ${user}: stuck alert sent to Buzz`);
    return true;
  } catch (error) {
    appLog.error(`[BUILD_USER_ALERT] ${user}: stuck alert not sent, tried again with the next failed reset: ${error?.message ?? error}`);
    return false;
  }
}

/**
 * Follow-up to alertBuildUserStuck once a reset clears the user. Never throws.
 */
export async function alertBuildUserCleared(user, { enabled = FEATURE_REGRESSION_ALERTS, send = sendWithConfiguredKey } = {}) {
  if (!enabled) return false;
  try {
    await send(`✅ [build user stuck] ${user} is cleared again; builds of both build users run.`);
    appLog.info(`[BUILD_USER_ALERT] ${user}: cleared message sent to Buzz`);
    return true;
  } catch (error) {
    appLog.error(`[BUILD_USER_ALERT] ${user}: cleared message not sent: ${error?.message ?? error}`);
    return false;
  }
}

/**
 * Hook for a freshly published ABS verdict. `scriptVerification` is the one
 * whose script ran, `file` what alertFileFor says about the file. Never throws.
 */
export async function alertIfRegression(db, { scriptVerification, file = null, hashes = [], appId, version, platform, verdict, verificationEventId, buildScriptEventId }, { enabled = FEATURE_REGRESSION_ALERTS, appIds = REGRESSION_ALERT_APP_IDS, deliver = deliverWithConfiguredKey } = {}) {
  if (!enabled) return;
  if (appIds.length && !appIds.includes(appId)) return;
  try {
    const sameKind = lastResultOfKind(file ?? undefined, version);
    const baseVerification = sameKind ?? scriptVerification;
    if (!isRegression(baseVerification, version, verdict)) return;
    const fresh = recordRegression(db, {
      appId,
      version,
      platform,
      verdict,
      fileKey: file?.fileKey || [...hashes].sort()[0] || '',
      fileName: file?.fileName ?? null,
      fileKind: file?.fileKind ?? null,
      baseVersion: stripV(getFirstTagValue(baseVerification, 'version')),
      baseVerificationId: baseVerification.id,
      baseIsSameKind: sameKind ? 1 : 0,
      verificationEventId,
      scriptVerificationId: scriptVerification.id,
      buildScriptEventId
    });
    if (!fresh) return;
    const sent = await deliver(db);
    appLog.info(`[REGRESSION_ALERT] ${appId} ${version} ${verdict}: sent ${sent} regression(s) to Buzz`);
  } catch (error) {
    appLog.error(`[REGRESSION_ALERT] ${appId} ${version}: alert not sent, retried with the next one or next cycle: ${error?.message ?? error}`);
  }
}

/**
 * Hook for an Android asset that got no script because every candidate script
 * was verified only on other signers. `scripts` maps each script name to the
 * signers it was verified on. Never throws.
 */
// The version and file hash come from the asset registration, which any key
// can publish. Only text that looks like a version or a hash reaches the
// alert, so a registration cannot put its own words in front of Carol.
const PLAIN_VERSION = /^[\w.()+-][\w .()+-]{0,39}$/;
const HEX_HASH = /^[0-9a-f]{64}$/;
// An absolute path of plain characters, as of a copy from failed-output.mjs.
const SAFE_PATH = /^\/[A-Za-z0-9._/-]{1,250}$/;
// failed-output.mjs makes the name from plain characters only.
const outputCopyColumns = (copyPath, copyNote) => ({
  outputCopy: SAFE_PATH.test(copyPath ?? '') ? copyPath : null,
  outputCopyNote: copyPath
    ? (SAFE_PATH.test(copyPath) ? null : 'its path cannot be shown here')
    : (copyNote ?? null)
});

export async function alertSkippedSigner(db, { appId, version, platform, signer, assetEventId, fileHash, scripts }, { enabled = FEATURE_REGRESSION_ALERTS, appIds = SKIPPED_SIGNER_ALERT_APP_IDS, deliver = deliverSkippedWithConfiguredKey } = {}) {
  if (!enabled) return;
  if (appIds.length && !appIds.includes(appId)) return;
  try {
    const fresh = recordSkippedSigner(db, {
      appId,
      signer,
      version: PLAIN_VERSION.test(version ?? '') ? version : 'unreadable version',
      platform,
      assetEventId,
      fileHash: HEX_HASH.test(fileHash ?? '') ? fileHash : null,
      scripts: [...scripts].map(([name, signers]) => `${name} (${[...signers].join(', ')})`).join('; ')
    });
    if (!fresh) return;
    const sent = await deliver(db);
    appLog.info(`[SKIPPED_SIGNER_ALERT] ${appId} ${version} signer ${signer}: sent ${sent} skipped signer(s) to Buzz`);
  } catch (error) {
    appLog.error(`[SKIPPED_SIGNER_ALERT] ${appId} ${version}: alert not sent, retried with the next one or next cycle: ${error?.message ?? error}`);
  }
}

/**
 * Hook for a build ABS gave up on because every try showed a package-server
 * outage. `outcome` says how the runs ended ('no verdict' or 'ftbfs, held
 * back') and `signs` lists the labels of OUTAGE_PATTERNS seen in the last
 * run: fixed text, since the cast itself is written by the build. The version
 * comes from the asset registration and is filtered as for skipped signers.
 * Resolves to true when the build was recorded for an alert now or, after a
 * failed delivery, for the retry; false when it was alerted before or alerts
 * are off. Never throws.
 */
export async function alertOutage(db, { appId, version, platform, outcome, signs, tries, buildScriptEventId }, { enabled = FEATURE_REGRESSION_ALERTS, deliver = deliverOutagesWithConfiguredKey } = {}) {
  if (!enabled) return false;
  let fresh = false;
  try {
    fresh = recordOutage(db, {
      appId,
      version: PLAIN_VERSION.test(version ?? '') ? version : 'unreadable version',
      platform,
      outcome,
      signs: signs.join(', '),
      tries,
      buildScriptEventId
    });
    if (!fresh) return false;
    const sent = await deliver(db);
    appLog.info(`[OUTAGE_ALERT] ${appId} ${version}: sent ${sent} given-up build(s) to Buzz`);
  } catch (error) {
    appLog.error(`[OUTAGE_ALERT] ${appId} ${version}: alert not sent, retried with the next one or next cycle: ${error?.message ?? error}`);
  }
  return fresh;
}

// App ids, platforms, architectures and types come from verification events
// and asset registrations; only text that looks like one reaches the alert.
const PLAIN_NAME = /^[\w.+-]{1,80}$/;
const plainName = value => (PLAIN_NAME.test(value ?? '') ? value : '');

/**
 * Hook for a build ABS gave up on because no try gave a verdict (see
 * holdBackNoVerdict in verifications.mjs). `tail` and `tailNote` come from
 * outputTail in output-tail.mjs: the redacted tail, or null and a fixed
 * reason. `copyPath` and `copyNote` come from saveFailedOutput in
 * failed-output.mjs: the path of the cleaned copy of the whole output, or
 * null and a fixed reason or none. Resolves as alertOutage. Never throws.
 */
export async function alertNoVerdict(db, { appId, version, platform, arch, type, assetKey, assetEventId, tries, exitCode, durationSeconds, buildScriptEventId, tail, tailNote, copyPath = null, copyNote = null }, { enabled = FEATURE_REGRESSION_ALERTS, deliver = deliverNoVerdictWithConfiguredKey } = {}) {
  if (!enabled) return false;
  let fresh = false;
  try {
    fresh = recordNoVerdict(db, {
      appId: plainName(appId) || 'unreadable app id',
      version: PLAIN_VERSION.test(version ?? '') ? version : 'unreadable version',
      platform: plainName(platform),
      arch: plainName(arch),
      type: plainName(type),
      assetKey: HEX_HASH.test(assetKey ?? '') ? assetKey : '',
      assetEventId: HEX_HASH.test(assetEventId ?? '') ? assetEventId : null,
      tries,
      exitCode: Number.isInteger(exitCode) ? exitCode : null,
      durationSeconds: Number.isFinite(durationSeconds) ? Math.round(durationSeconds) : null,
      buildScriptEventId: HEX_HASH.test(buildScriptEventId ?? '') ? buildScriptEventId : null,
      tail: tail ?? null,
      tailNote: tail ? null : (tailNote ?? null),
      ...outputCopyColumns(copyPath, copyNote)
    });
    if (!fresh) return false;
    const sent = await deliver(db);
    appLog.info(`[NO_VERDICT_ALERT] ${appId} ${version}: sent ${sent} no-verdict build(s) to Buzz`);
  } catch (error) {
    appLog.error(`[NO_VERDICT_ALERT] ${appId} ${version}: alert not sent, retried with the next one or next cycle: ${error?.message ?? error}`);
  }
  return fresh;
}

/**
 * Hook for a build whose last script ended in error with no other script
 * left (see addJobToQueue in verifications.mjs). `reason` is fixed text from
 * failureReason there, never build output. `readTail` returns { tail, note,
 * copyPath, copyNote } as failedBuildTail in verifications.mjs: the redacted
 * tail, or null and a fixed reason or none, and the path of the cleaned copy
 * of the whole output, or null and a fixed reason or none. It is called only
 * for a build that is alerted, so only those get a copy. Never throws.
 */
export async function alertFailedBuild(db, { rowId, appId, version, platform, arch, type, assetKey, assetEventId, scripts, reason, buildScriptEventId, readTail = () => ({ tail: null, note: null }) }, { enabled = FEATURE_REGRESSION_ALERTS, deliver = deliverFailedBuildsWithConfiguredKey } = {}) {
  if (!enabled) return;
  try {
    const alertedRow = failingSinceAlert(db, rowId);
    if (alertedRow !== null) {
      appLog.info(`[FAILED_BUILD_ALERT] ${appId} ${version}: failed again (attempt row ${rowId}), as alerted for attempt row ${alertedRow}; not alerted again`);
      return;
    }
    // A tail that cannot be read must not hold back the alert.
    let tail = null;
    let note = null;
    let copyPath = null;
    let copyNote = null;
    try {
      ({ tail = null, note = null, copyPath = null, copyNote = null } = readTail() ?? {});
    } catch {
      note = 'reading it failed';
    }
    const fresh = recordFailedBuild(db, {
      rowId,
      appId: plainName(appId) || 'unreadable app id',
      version: PLAIN_VERSION.test(version ?? '') ? version : 'unreadable version',
      platform: plainName(platform),
      arch: plainName(arch),
      type: plainName(type),
      assetKey: HEX_HASH.test(assetKey ?? '') ? assetKey : '',
      assetEventId: HEX_HASH.test(assetEventId ?? '') ? assetEventId : null,
      scripts: Math.max(1, scripts ?? 1),
      reason,
      buildScriptEventId: HEX_HASH.test(buildScriptEventId ?? '') ? buildScriptEventId : null,
      tail: tail ?? null,
      tailNote: tail ? null : (note ?? null),
      ...outputCopyColumns(copyPath, copyNote)
    });
    if (!fresh) return;
    const sent = await deliver(db);
    appLog.info(`[FAILED_BUILD_ALERT] ${appId} ${version}: sent ${sent} failed build(s) to Buzz`);
  } catch (error) {
    appLog.error(`[FAILED_BUILD_ALERT] ${appId} ${version}: alert not sent, retried with the next one or next cycle: ${error?.message ?? error}`);
  }
}

function formatHours(ms) {
  const minutes = Math.floor(ms / 60000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function ensurePendingUploadsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_uploads (
      rowId INTEGER PRIMARY KEY,
      appId TEXT NOT NULL,
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      arch TEXT NOT NULL,
      type TEXT NOT NULL,
      verdict TEXT NOT NULL,
      assetKey TEXT NOT NULL,
      assetEventId TEXT,
      buildScriptEventId TEXT,
      publishArgs TEXT NOT NULL,
      tries INTEGER NOT NULL,
      firstFailedAt INTEGER NOT NULL,
      alertedAt INTEGER
    );
  `);
}

/**
 * Record a finished result whose recording upload failed, or count one more
 * failed try for it. `rowId` is its verifications row; `publishArgs` what
 * publishing it again needs, as JSON. `tries` is how many uploads failed now.
 */
export function recordPendingUpload(db, row, { now = Date.now } = {}) {
  ensurePendingUploadsTable(db);
  db.prepare(`
    INSERT INTO pending_uploads
      (rowId, appId, version, platform, arch, type, verdict, assetKey, assetEventId, buildScriptEventId, publishArgs, tries, firstFailedAt)
    VALUES (@rowId, @appId, @version, @platform, @arch, @type, @verdict, @assetKey, @assetEventId, @buildScriptEventId, @publishArgs, @tries, @now)
    ON CONFLICT(rowId) DO UPDATE SET tries = tries + excluded.tries
  `).run({
    ...row,
    // Only what is safe to show in Buzz goes into the alert text.
    appId: plainName(row.appId) || 'unreadable app id',
    version: PLAIN_VERSION.test(row.version ?? '') ? row.version : 'unreadable version',
    platform: plainName(row.platform),
    arch: plainName(row.arch),
    type: plainName(row.type),
    assetKey: HEX_HASH.test(row.assetKey ?? '') ? row.assetKey : '',
    assetEventId: HEX_HASH.test(row.assetEventId ?? '') ? row.assetEventId : null,
    buildScriptEventId: HEX_HASH.test(row.buildScriptEventId ?? '') ? row.buildScriptEventId : null,
    now: now()
  });
}

/**
 * Name the asset of a pending upload for its alert. The publish step that
 * records it does not know the asset: its arguments are shared with iOS.
 */
export function notePendingUploadAsset(db, rowId, assetEventId) {
  if (!HEX_HASH.test(assetEventId ?? '')) return;
  ensurePendingUploadsTable(db);
  db.prepare('UPDATE pending_uploads SET assetEventId = ? WHERE rowId = ?').run(assetEventId, rowId);
}

export function uploadFailedAlertText(rows, mentionName, { now = Date.now } = {}) {
  const lines = [
    `🚨 [upload failed] @${mentionName} ABS could not upload the recording of ${rows.length === 1 ? 'a finished build' : `${rows.length} finished builds`} to Blossom, so ${rows.length === 1 ? 'its result is' : 'their results are'} not published. ABS keeps the result and tries again every round; nothing is rebuilt.`
  ];
  for (const r of rows) {
    const target = [r.platform, r.arch, r.type].filter(Boolean).join(', ');
    lines.push('');
    lines.push(`- ${r.appId} ${r.version} (${target}): wrote ${r.verdict}; ${r.tries} failed uploads in ${formatHours(now() - r.firstFailedAt)}`);
    lines.push(r.assetKey
      ? `  asset ${r.assetEventId ?? 'unknown'}, file set ${r.assetKey}`
      : '  release build, no asset');
    lines.push(`  script ${r.buildScriptEventId ?? 'unknown'}, attempt row ${r.rowId}; the ABS log has the upload errors`);
  }
  return lines.join('\n');
}

export function uploadPublishedText(row, { now = Date.now } = {}) {
  const target = [row.platform, row.arch, row.type].filter(Boolean).join(', ');
  return `✅ [upload failed] ${row.appId} ${row.version} (${target}): the recording is uploaded and ${row.verdict} is published, ${formatHours(now() - row.firstFailedAt)} after the first failed upload.`;
}

/**
 * Send one [upload failed] message listing every pending upload that has
 * failed for `hours` and was not alerted yet, and mark them alerted when the
 * relay accepts it. Returns the number of rows sent; never throws.
 */
export async function alertPendingUploads(db, { hours = CAST_UPLOAD_ALERT_HOURS, enabled = FEATURE_REGRESSION_ALERTS, send = sendWithConfiguredKey, mentionName = REGRESSION_ALERT_MENTION.name, now = Date.now } = {}) {
  if (!enabled) return 0;
  try {
    ensurePendingUploadsTable(db);
    const due = db.prepare('SELECT * FROM pending_uploads WHERE alertedAt IS NULL AND firstFailedAt <= ? ORDER BY firstFailedAt, rowId')
      .all(now() - hours * 60 * 60 * 1000);
    if (!due.length) return 0;
    await send(uploadFailedAlertText(due, mentionName, { now }));
    const mark = db.prepare('UPDATE pending_uploads SET alertedAt = ? WHERE rowId = ?');
    for (const r of due) mark.run(now(), r.rowId);
    appLog.info(`[UPLOAD_FAILED_ALERT] sent ${due.length} pending upload(s) to Buzz`);
    return due.length;
  } catch (error) {
    appLog.error(`[UPLOAD_FAILED_ALERT] alert not sent, tried again next round: ${error?.message ?? error}`);
    return 0;
  }
}

/**
 * The follow-up to an [upload failed] alert, once that result is published.
 * Sent only for a row that was alerted. Never throws.
 */
export async function alertUploadPublished(row, { enabled = FEATURE_REGRESSION_ALERTS, send = sendWithConfiguredKey, now = Date.now } = {}) {
  if (!enabled || row.alertedAt === null || row.alertedAt === undefined) return;
  try {
    await send(uploadPublishedText(row, { now }));
    appLog.info(`[UPLOAD_FAILED_ALERT] ${row.appId} ${row.version}: published message sent to Buzz`);
  } catch (error) {
    appLog.error(`[UPLOAD_FAILED_ALERT] ${row.appId} ${row.version}: published message not sent: ${error?.message ?? error}`);
  }
}

export function ensureRelayIncompleteWatchTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_incomplete_watch (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      since INTEGER,
      skipped INTEGER NOT NULL,
      alerted INTEGER NOT NULL
    );
  `);
}

export function ensureManyWaitingAlertsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS many_waiting_alerts (
      appId TEXT PRIMARY KEY,
      sets INTEGER NOT NULL,
      versions TEXT NOT NULL,
      keys TEXT NOT NULL,
      createdAt TEXT DEFAULT (datetime('now')),
      notifiedAt TEXT
    );
  `);
}

// How many versions and how many keys one [many waiting] alert names per app.
const MANY_WAITING_LISTED = 10;

// "1.1 (12), 1.0 (3)": counts by value, most first, ties in order. Only the
// first MANY_WAITING_LISTED are named; the others become one last entry,
// "25 more keys (31)", so the message stays short whatever is registered.
function countedList(values, what) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  if (sorted.length <= MANY_WAITING_LISTED) return sorted;
  const others = sorted.slice(MANY_WAITING_LISTED);
  return [...sorted.slice(0, MANY_WAITING_LISTED), [`${others.length} more ${others.length === 1 ? what.slice(0, -1) : what}`, others.reduce((sum, [, n]) => sum + n, 0)]];
}

export function manyWaitingAlertText(rows, mentionName, limit = MANY_WAITING_ALERT_LIMIT) {
  const lines = [
    `🚨 [many waiting] @${mentionName} ${rows.length === 1 ? 'One app has' : `${rows.length} apps have`} ${limit} or more file sets waiting to be built. An alert only: ABS builds them as usual.`
  ];
  for (const r of rows) {
    lines.push('');
    lines.push(`- ${r.appId}: ${r.sets} file sets waiting`);
    lines.push(`  by version: ${JSON.parse(r.versions).map(([v, n]) => `${v} (${n})`).join(', ')}`);
    lines.push(`  registered by: ${JSON.parse(r.keys).map(([k, n]) => `${k} (${n})`).join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * Alert the apps with `limit` or more file sets waiting to be built. `waiting`
 * holds one entry per waiting file set: { appId, version, pubkey } (pubkey:
 * the key that registered it). An app is alerted once, until a round finds it
 * below the limit; a failed send is tried again next round. Call it with what
 * every round finds waiting, so an app below the limit is armed again.
 * Resolves to the number of apps sent; never throws.
 */
export async function alertManyWaiting(db, waiting, { limit = MANY_WAITING_ALERT_LIMIT, enabled = FEATURE_REGRESSION_ALERTS, send = sendWithConfiguredKey, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  if (!enabled) return 0;
  try {
    ensureManyWaitingAlertsTable(db);
    const byApp = new Map();
    for (const w of waiting) {
      const appId = plainName(w.appId);
      if (!appId) continue;
      if (!byApp.has(appId)) byApp.set(appId, []);
      byApp.get(appId).push(w);
    }
    for (const { appId } of db.prepare('SELECT appId FROM many_waiting_alerts').all()) {
      if ((byApp.get(appId)?.length ?? 0) < limit) {
        db.prepare('DELETE FROM many_waiting_alerts WHERE appId = ?').run(appId);
        appLog.info(`[MANY_WAITING_ALERT] ${appId}: below ${limit} waiting file sets again; alerted again when it reaches it`);
      }
    }
    const record = db.prepare(`
      INSERT OR IGNORE INTO many_waiting_alerts (appId, sets, versions, keys)
      VALUES (@appId, @sets, @versions, @keys)
    `);
    for (const [appId, sets] of byApp) {
      if (sets.length < limit) continue;
      record.run({
        appId,
        sets: sets.length,
        versions: JSON.stringify(countedList(sets.map(w => (PLAIN_VERSION.test(w.version ?? '') ? w.version : 'unreadable version')), 'versions')),
        keys: JSON.stringify(countedList(sets.map(w => (HEX_HASH.test(w.pubkey ?? '') ? w.pubkey : 'unreadable key')), 'keys'))
      });
    }
    const pending = db.prepare('SELECT * FROM many_waiting_alerts WHERE notifiedAt IS NULL ORDER BY createdAt, appId').all();
    if (!pending.length) return 0;
    await send(manyWaitingAlertText(pending, mentionName, limit));
    const mark = db.prepare(`UPDATE many_waiting_alerts SET notifiedAt = datetime('now') WHERE appId = ?`);
    for (const r of pending) mark.run(r.appId);
    appLog.info(`[MANY_WAITING_ALERT] sent ${pending.length} app(s) to Buzz`);
    return pending.length;
  } catch (error) {
    appLog.error(`[MANY_WAITING_ALERT] not sent, tried again next round: ${error?.message ?? error}`);
    return 0;
  }
}

/**
 * Watches whether ABS rounds are skipped because the project relay's answer
 * was incomplete. Call note(complete) once per round that asked the relay.
 * Sends [relay incomplete] once the skipped rounds have lasted `hours`, and a
 * follow-up at the next complete round. A failed send is tried again at the
 * next skipped round. The state is kept in `db` (a function returning the
 * database), so it outlasts a restart; when the database cannot be used the
 * watch goes on in memory. note() never throws.
 */
export function createRelayIncompleteWatch({ hours = RELAY_INCOMPLETE_ALERT_HOURS, enabled = FEATURE_REGRESSION_ALERTS, send = sendWithConfiguredKey, mentionName = REGRESSION_ALERT_MENTION.name, now = Date.now, db = initDb } = {}) {
  let since = null;
  let skipped = 0;
  let alerted = false;
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    try {
      const database = db();
      ensureRelayIncompleteWatchTable(database);
      const row = database.prepare('SELECT since, skipped, alerted FROM relay_incomplete_watch WHERE id = 1').get();
      if (row) {
        since = row.since;
        skipped = row.skipped;
        alerted = row.alerted === 1;
      }
    } catch (error) {
      appLog.error(`[RELAY_INCOMPLETE_ALERT] stored state not read, counting from now: ${error?.message ?? error}`);
    }
  };
  const save = () => {
    try {
      const database = db();
      ensureRelayIncompleteWatchTable(database);
      database.prepare(`
        INSERT INTO relay_incomplete_watch (id, since, skipped, alerted) VALUES (1, @since, @skipped, @alerted)
        ON CONFLICT(id) DO UPDATE SET since = excluded.since, skipped = excluded.skipped, alerted = excluded.alerted
      `).run({ since, skipped, alerted: alerted ? 1 : 0 });
    } catch (error) {
      appLog.error(`[RELAY_INCOMPLETE_ALERT] state not stored, a restart counts from its start: ${error?.message ?? error}`);
    }
  };
  return {
    async note(complete) {
      load();
      if (complete) {
        if (since === null && !alerted) return;
        const lasted = since === null ? 0 : now() - since;
        const wasAlerted = alerted;
        since = null;
        skipped = 0;
        alerted = false;
        save();
        if (wasAlerted && enabled) {
          try {
            await send(`✅ [relay incomplete] The project relay's answer is complete again after ${formatHours(lasted)}; ABS rounds run.`);
            appLog.info('[RELAY_INCOMPLETE_ALERT] complete-again message sent to Buzz');
          } catch (error) {
            appLog.error(`[RELAY_INCOMPLETE_ALERT] complete-again message not sent: ${error?.message ?? error}`);
          }
        }
        return;
      }
      since ??= now();
      skipped += 1;
      const lasted = now() - since;
      if (alerted || !enabled || lasted < hours * 60 * 60 * 1000) {
        save();
        return;
      }
      try {
        await send([
          `🚨 [relay incomplete] @${mentionName} ABS skipped every round for ${formatHours(lasted)} (${skipped} rounds): the project relay's answer was incomplete each time.`,
          '',
          'No build starts until a round gets a complete answer. The ABS log has the "incomplete" warnings.'
        ].join('\n'));
        alerted = true;
        appLog.info(`[RELAY_INCOMPLETE_ALERT] alert sent to Buzz after ${skipped} skipped rounds`);
      } catch (error) {
        appLog.error(`[RELAY_INCOMPLETE_ALERT] alert not sent, tried again at the next skipped round: ${error?.message ?? error}`);
      }
      save();
    }
  };
}

// The one ABS uses: index.mjs notes the verifications, verifications.mjs the
// asset registrations.
export const relayIncompleteWatch = createRelayIncompleteWatch();

/**
 * Retry regressions whose alert failed earlier. Called once per main cycle.
 * Never throws.
 */
export async function retryPendingRegressionAlerts(db, { enabled = FEATURE_REGRESSION_ALERTS, deliver = deliverWithConfiguredKey, deliverSkipped = deliverSkippedWithConfiguredKey, deliverOutages = deliverOutagesWithConfiguredKey, deliverNoVerdicts = deliverNoVerdictWithConfiguredKey, deliverFailedBuilds = deliverFailedBuildsWithConfiguredKey } = {}) {
  if (!enabled) return;
  try {
    ensureRegressionAlertsTable(db);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM regression_alerts WHERE notifiedAt IS NULL`).get();
    if (n) {
      const sent = await deliver(db);
      appLog.info(`[REGRESSION_ALERT] retried: sent ${sent} pending regression(s) to Buzz`);
    }
  } catch (error) {
    appLog.error(`[REGRESSION_ALERT] retry failed: ${error?.message ?? error}`);
  }
  try {
    ensureSkippedSignerAlertsTable(db);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM skipped_signer_alerts WHERE notifiedAt IS NULL`).get();
    if (n) {
      const sent = await deliverSkipped(db);
      appLog.info(`[SKIPPED_SIGNER_ALERT] retried: sent ${sent} pending skipped signer(s) to Buzz`);
    }
  } catch (error) {
    appLog.error(`[SKIPPED_SIGNER_ALERT] retry failed: ${error?.message ?? error}`);
  }
  try {
    ensureOutageAlertsTable(db);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM outage_alerts WHERE notifiedAt IS NULL`).get();
    if (n) {
      const sent = await deliverOutages(db);
      appLog.info(`[OUTAGE_ALERT] retried: sent ${sent} pending given-up build(s) to Buzz`);
    }
  } catch (error) {
    appLog.error(`[OUTAGE_ALERT] retry failed: ${error?.message ?? error}`);
  }
  try {
    ensureNoVerdictAlertsTable(db);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM no_verdict_alerts WHERE notifiedAt IS NULL`).get();
    if (n) {
      const sent = await deliverNoVerdicts(db);
      appLog.info(`[NO_VERDICT_ALERT] retried: sent ${sent} pending no-verdict build(s) to Buzz`);
    }
  } catch (error) {
    appLog.error(`[NO_VERDICT_ALERT] retry failed: ${error?.message ?? error}`);
  }
  try {
    ensureFailedBuildAlertsTable(db);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM failed_build_alerts WHERE notifiedAt IS NULL`).get();
    if (n) {
      const sent = await deliverFailedBuilds(db);
      appLog.info(`[FAILED_BUILD_ALERT] retried: sent ${sent} pending failed build(s) to Buzz`);
    }
  } catch (error) {
    appLog.error(`[FAILED_BUILD_ALERT] retry failed: ${error?.message ?? error}`);
  }
}
