// iOS verifications: the part of a cycle that handles App Store apps.
//
// An iOS app is handled like every other one: an approved verifier publishes a
// verification with platform `iphone` and a file ending in build.sh attached, and
// from then on ABS checks every new version with that script. What differs is
// where things run. The store copy cannot be registered and downloaded from
// Blossom (it is tied to an Apple account), so ABS downloads it itself, and
// the script cannot run here (it needs Xcode), so ABS's driver (verify.mjs)
// sends it to a GitHub-hosted Mac and compares what comes back. README.md has
// the whole picture.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { appLog, verificationsLog } from '../logger.mjs';
import {
  filterVerificationsWithBuildScripts,
  getFirstTagValue,
  getScriptsToReproduce,
  isShutdownRequested,
  loadSecret,
  sanitizeFilesystemSegment
} from '../utils.mjs';
import {
  addJobToQueue,
  createVerificationAfterCompilation,
  PUBLISHABLE_VERDICTS,
  readComparisonResults
} from '../verifications.mjs';
import { getById as getVerificationRow, update as updateVerificationRow } from '../ddbbUtils.mjs';
import { postToBuzz } from '../regression-alert.mjs';
import { shQuote } from '../build-users.mjs';
import { REGRESSION_ALERT_MENTION, shouldForceRebuild } from '../config/config.mjs';
import {
  FEATURE_IOS,
  GITHUB_API_URL,
  IOS_BUILDS_TOKEN_FILE,
  IOS_BUZZ_RESULTS,
  IOS_COMPARER_DIR,
  IOS_LOCAL_SCRIPTS,
  IOS_PLATFORM,
  IOS_PUBLISH_VERIFICATIONS,
  IOS_STORE_COUNTRY,
  IOS_STORE_COUNTRY_BY_APP,
  IOS_STORE_DIR,
  IOS_STORE_WATCH_TIMEOUT_MINUTES,
  IPATOOL_PASSPHRASE_FILE
} from './config.mjs';
import { FAILURE_FILE, FILE_NAMES_NOTE, readSecretFile } from './ios-utils.mjs';
import { isBundleId, listStoreCopies, runStoreWatch } from './store-watch.mjs';

const IOS_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.join(IOS_ROOT, 'verify.mjs');
const LAUNCHER_NAME = 'ios_verify.sh';

/** The verifications of platform `iphone`, in the map shape getAllVerifications returns. */
export function iosVerificationsOnly(verifications, platform = IOS_PLATFORM) {
  const found = new Map();
  for (const [hash, events] of verifications) {
    const ios = events.filter(event => getFirstTagValue(event, 'platform') === platform);
    if (ios.length) {
      found.set(hash, ios);
    }
  }
  return found;
}

/**
 * The committed scripts of IOS_LOCAL_SCRIPTS, in the shape
 * filterVerificationsWithBuildScripts returns, marked `local`. Their ids hold
 * the script's SHA-256, so an edited script is tried again like a newly
 * published one. created_at 0 puts any script from Nostr first.
 */
export function localIosScripts(localScripts = IOS_LOCAL_SCRIPTS, root = IOS_ROOT) {
  const found = [];
  for (const [appId, file] of Object.entries(localScripts)) {
    let content;
    try {
      content = fs.readFileSync(path.join(root, file));
    } catch (error) {
      appLog.warn(`[IOS] local script of ${appId} not read: ${error.message}`);
      continue;
    }
    const id = `local-${crypto.createHash('sha256').update(content).digest('hex')}`;
    found.push({
      local: true,
      verification: { id, pubkey: '', created_at: 0, tags: [['i', appId], ['platform', IOS_PLATFORM]] },
      buildShFileEvent: { id, content: content.toString('base64'), tags: [['name', path.basename(file).replace(/\.sh$/, '')], ['extension', 'sh']] }
    });
  }
  return found;
}

/**
 * The script the job runs under asciinema: it starts the driver with what the
 * queue does not pass (the app, the build script, the store copy, where ABS
 * keeps its files). ABS adds --version when it calls it. The store copy is
 * named here and not by ABS, whose command line ends up in the published
 * verification: that would publish a path of the build server.
 */
export function writeLauncher({ buildDir, recipePath, appId, storeCopy, recordPath, tokenFile = IOS_BUILDS_TOKEN_FILE, apiUrl = GITHUB_API_URL, comparerDir = IOS_COMPARER_DIR, node = process.execPath, driver = DRIVER }) {
  const launcher = path.join(buildDir, LAUNCHER_NAME);
  const command = [
    node, driver,
    '--app-id', appId,
    '--recipe', recipePath,
    '--binary', storeCopy,
    '--record', recordPath,
    '--out', buildDir,
    '--token-file', tokenFile,
    '--api-url', apiUrl,
    '--comparer-dir', comparerDir
  ].map(shQuote).join(' ');
  fs.writeFileSync(launcher, `#!/bin/sh\n# Written by the build server: starts its iOS driver for this build.\nexec ${command} "$@"\n`, { mode: 0o755 });
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

/**
 * The message about a result. `published` is 'no' (the flag is off, or the
 * result is one that is never published), 'handed over' or 'failed'. The
 * lines of the notes that name files of the app are left out: the message
 * mentions an agent, and those names are the app's own text.
 */
export function iosResultText({ appId, version, verdict, notes, published, mentionName }) {
  const lines = [`📱 [ios] @${mentionName} iOS result: ${appId} ${version}: ${verdict ?? 'no result'}`];
  const noteLines = String(notes ?? '').split('\n').filter(Boolean);
  const shown = noteLines.filter(line => !FILE_NAMES_NOTE.test(line));
  if (shown.length) {
    lines.push('', ...shown.map(line => `- ${line}`));
  }
  if (shown.length < noteLines.length) {
    lines.push('- The files are named in the recording.');
  }
  lines.push('', {
    'handed over': 'Handed to the WS Bot for publishing on Nostr.',
    failed: 'Publishing on Nostr failed; the build server\'s log says why.',
    'upload pending': 'The recording upload to Blossom failed; ABS tries it again every round and publishes it then.'
  }[published] ?? 'Not published on Nostr.');
  return lines.join('\n');
}

/**
 * The message for a build that ended without a result. `failure` is what the
 * driver left in IOS_FAILURE.json: the step it was at, in fixed words, and the
 * address of the Mac run when there was one. Its error text stays in the
 * build server's log and the recording.
 */
export function iosFailureText({ appId, version, failure, mentionName }) {
  const lines = [`📱 [ios] @${mentionName} iOS build without a result: ${appId} ${version}`, ''];
  lines.push(`- It stopped while ${failure?.stage ?? 'running the driver'}. The reason is in the build server's log.`);
  if (failure?.runUrl) {
    lines.push(`- Mac run: ${failure.runUrl}`);
  }
  lines.push('- It is not tried again until its row is removed (scripts/verifications-db.mjs) or a newer script is published.');
  return lines.join('\n');
}

async function sendWithAlertKey(content) {
  const secret = loadSecret({ name: 'ALERT_NOSTR_NSEC', fileEnv: 'ALERT_NOSTR_NSEC_FILE', argName: 'alertNostrNsec' });
  return postToBuzz(content, { secret });
}

/**
 * What happens with the result of an iOS job; takes the place of
 * createVerificationAfterCompilation, with its arguments. A result with a
 * verdict is published like any other when `publish` is on; otherwise, and
 * for an inconclusive result, the database row gets the result and nothing is
 * published. Either way the result is posted in Buzz.
 */
export async function recordIosResult(result, verification, version, appId, platform, architecture, type, fileEventIds, hashes, rowId, {
  publish = IOS_PUBLISH_VERIFICATIONS,
  buzz = IOS_BUZZ_RESULTS,
  createVerification = createVerificationAfterCompilation,
  updateRow = updateVerificationRow,
  getRow = getVerificationRow,
  send = sendWithAlertKey,
  mentionName = REGRESSION_ALERT_MENTION.name
} = {}) {
  const comparison = readComparisonResults(result.buildDirForThisVerification, architecture, appId, version, type);
  const verdict = comparison?.verdict ?? null;
  const hasRow = rowId !== null && rowId !== undefined;
  let published = 'no';
  if (publish && PUBLISHABLE_VERDICTS.includes(verdict)) {
    // It logs its own failures and throws none. It sets the row to the
    // verdict right before it publishes, so a row it left alone means it
    // stopped before that.
    await createVerification(result, verification, version, appId, platform, architecture, type, fileEventIds, hashes, rowId);
    const endResult = hasRow ? getRow(rowId)?.endResult : verdict;
    published = endResult === verdict ? 'handed over' : endResult === 'upload_pending' ? 'upload pending' : 'failed';
  } else if (hasRow) {
    updateRow(rowId, { endResult: verdict ?? 'error' });
  }
  verificationsLog.info(`${verdict ? '+++' : '---'} ${appId} ${version} | iOS result: ${verdict ?? 'none'} (publishing: ${published})`);
  if (buzz) {
    try {
      await send(iosResultText({ appId, version, verdict, notes: comparison?.notes, published, mentionName }));
    } catch (error) {
      appLog.error(`[IOS] result of ${appId} ${version} not posted in Buzz: ${error?.message ?? error}`);
    }
  }
  return verdict;
}

/** Post in Buzz that a build ended without a result. Never throws. */
export async function reportIosFailure({ appId, version, buildDir }, { buzz = IOS_BUZZ_RESULTS, send = sendWithAlertKey, mentionName = REGRESSION_ALERT_MENTION.name } = {}) {
  if (!buzz) {
    return;
  }
  let failure = null;
  try {
    failure = JSON.parse(fs.readFileSync(path.join(buildDir, FAILURE_FILE), 'utf8'));
  } catch {
    // The driver did not get to write it (killed, or never started).
  }
  try {
    await send(iosFailureText({ appId, version, failure, mentionName }));
  } catch (error) {
    appLog.error(`[IOS] failure of ${appId} ${version} not posted in Buzz: ${error?.message ?? error}`);
  }
}

/**
 * Queue the newest store copy of one app, unless it already has a
 * verification or an earlier try with this script (both are ignored for an
 * app and version on DEBUG_APP_IDS.forceRebuild). Resolves to why nothing
 * was queued, or to 'queued'.
 */
export async function queueIosApp({ appId, scripts, verifications, storeDir = IOS_STORE_DIR, addJob = addJobToQueue, publishResult = recordIosResult, reportFailure = reportIosFailure, forceRebuild = shouldForceRebuild, launcherOptions = {} }) {
  const [copy] = listStoreCopies(storeDir, appId);
  if (!copy) {
    return 'no store copy';
  }
  const { record, ipaPath, recordPath } = copy;
  const hash = record.executable_sha256;
  if (!/^[0-9a-f]{64}$/.test(hash ?? '')) {
    return 'store copy without a hash';
  }
  // Like an asset: a store copy that has a verification by an approved
  // verifier or by ABS is done. The first one, with the script, is a person's.
  // One on DEBUG_APP_IDS.forceRebuild is built anyway, every round.
  if (verifications.has(hash) && !forceRebuild(appId, record.version)) {
    return 'already verified';
  }
  const [candidate] = getScriptsToReproduce(scripts, appId, IOS_PLATFORM, 1);
  if (!candidate) {
    return 'no script';
  }
  const scriptName = sanitizeFilesystemSegment(getFirstTagValue(candidate.buildShFileEvent, 'name'));
  // A committed script has no verification to publish under.
  const publish = candidate.local
    ? (...args) => publishResult(...args.slice(0, 10), { publish: false })
    : publishResult;
  // Known once the job starts; a job that fails before that has no folder.
  let jobBuildDir = null;
  await addJob({
    verification: candidate.verification,
    appId,
    platform: IOS_PLATFORM,
    newWalletVersion: record.version,
    architecture: null,
    type: null,
    fileEventIdsForSHFiles: [candidate.buildShFileEvent.id],
    fileHash: null,
    verificationHash: hash,
    jobType: 'newRelease',
    buildShFileEvent: candidate.buildShFileEvent,
    outputFileName: `${sanitizeFilesystemSegment(appId)}_${sanitizeFilesystemSegment(record.version)}_${scriptName}.sh`,
    prepareLaunch: ({ buildDir, scriptWithPath }) => {
      jobBuildDir = buildDir;
      return { script: writeLauncher({ buildDir, recipePath: scriptWithPath, appId, storeCopy: ipaPath, recordPath, ...launcherOptions }) };
    },
    publishResult: publish,
    onCompilationProblem: () => { void reportFailure({ appId, version: record.version, buildDir: jobBuildDir }); }
  });
  return `store copy ${record.version} handed to the queue`;
}

/**
 * The iOS part of a cycle: find the apps with an iOS build script, bring their
 * store copies up to date and queue the ones that have no result yet. An
 * error here is logged and never stops the cycle of the other platforms.
 */
export async function runIosCycle(verifications, {
  enabled = FEATURE_IOS,
  storeDir = IOS_STORE_DIR,
  filterScripts = filterVerificationsWithBuildScripts,
  localScripts = localIosScripts,
  storeWatch = runStoreWatch,
  readPassphrase = () => readSecretFile(IPATOOL_PASSPHRASE_FILE, 'ipatool passphrase'),
  queueApp = queueIosApp
} = {}) {
  if (!enabled) {
    return;
  }
  try {
    const scripts = [...await filterScripts(iosVerificationsOnly(verifications)), ...localScripts()];
    const appIds = [...new Set(scripts.map(script => getFirstTagValue(script.verification, 'i')))];
    const usable = appIds.filter(isBundleId);
    for (const appId of appIds.filter(id => !usable.includes(id))) {
      appLog.warn(`[IOS] ${JSON.stringify(appId)} is not an App Store bundle id; skipping its script`);
    }
    appLog.info(`[IOS] ${usable.length} app(s) with an iOS build script${usable.length ? `: ${usable.join(', ')}` : ''}`);
    if (usable.length === 0) {
      return;
    }

    let passphrase = null;
    try {
      passphrase = readPassphrase();
    } catch (error) {
      appLog.warn(`[IOS] ${error.message}; downloads will fail until ipatool has its passphrase`);
    }
    const watch = await storeWatch(
      usable.map(appId => ({ appId, country: IOS_STORE_COUNTRY_BY_APP[appId] ?? IOS_STORE_COUNTRY })),
      { storeDir, passphrase, timeoutMs: IOS_STORE_WATCH_TIMEOUT_MINUTES * 60 * 1000 }
    );
    for (const line of watch.output.split('\n').filter(Boolean)) {
      appLog[watch.ok ? 'info' : 'warn'](`[IOS] store watch: ${line.slice(0, 500)}`);
    }

    for (const appId of usable) {
      if (isShutdownRequested()) {
        appLog.info('[IOS] Shutdown requested; not queueing more iOS builds.');
        break;
      }
      const outcome = await queueApp({ appId, scripts, verifications, storeDir });
      appLog.info(`[IOS] ${appId}: ${outcome}`);
    }
  } catch (error) {
    appLog.error('[IOS] cycle failed:', error);
  }
}
