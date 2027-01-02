import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import PQueue from 'p-queue';
import { requireNostrPool, getAllAssetsForTheseAppIds, getEventsFromEventIds, createVerification, uploadBlobToBlossomServer } from './nostr-utils.mjs';
import {
  filterVerificationsWithBuildScripts,
  getAppIdsFromVerifications,
  filterAssetsWithoutVerification,
  getFirstTagValue,
  saveScriptFromEventMakeExecutable,
  scriptContainsSudo,
  createCompilationDirectory,
  removeDirectoryRecursive,
  findFileRecursively,
  getCombinationsFromAppInfo,
  getFileAttachmentIDsForVerificationEvent,
  getScriptsToReproduce,
  isFallbackScript,
  MAX_SCRIPTS_TO_TRY,
  findArchAndTypeForFile,
  toLegacyPlatform,
  platformForBuildArch,
  scriptCoversBuild,
  sanitizeFilesystemSegment,
  isBuildScriptFileEvent,
  isShutdownRequested
} from './utils.mjs';
import * as jsYaml from 'js-yaml';
import { v4Compat } from '../../scripts/yamlV4Compat.mjs';
import { appLog, verificationsLog } from './logger.mjs';
import { buildVerificationContent } from '../../src/build-server-report.mjs';

export { buildVerificationContent };
import { BLOSSOM_SERVER_URL, BLOSSOM_DOWNLOAD_TIMEOUT_MINUTES, QUEUE_TIMEOUT_HOURS, QUEUE_CONCURRENCY, QUEUE_DEBUG_TIMEOUT_MINUTES, QUEUE_STATUS_INTERVAL_MINUTES, BUILD_DIR_PREFIX, shouldForceRebuild, CAST_DIR, runsAsBuildUsers, buildUserFor, FEATURE_OUTAGE_RETRY, FEATURE_NO_VERDICT_RETRY, OUTAGE_RETRY_HOURS, OUTAGE_MAX_TRIES, CAST_UPLOAD_RETRY_WAITS_SECONDS } from './config/config.mjs';
import { IOS_PLATFORM } from './ios/config.mjs';
import { MAX_BUILD_FILE_BYTES, readBuildFileSync } from './build-files.mjs';
import { buildUserCommand, buildUserGate, lockBuildDir, prepareBuildDirForAbs, prepareBuildDirForUser, shQuote } from './build-users.mjs';
import { open as openZip } from 'yauzl';
import { countErroredScripts, findErroredAttemptForBuildScript, getById as getVerificationRow, hasFinishedAttemptForAsset, initDb, findQueuedOrErroredSimilarAttempt, getRetryTries, insert as insertVerificationRow, update as updateVerificationRow } from './ddbbUtils.mjs';
import { alertFailedBuild, alertIfRegression, alertManyWaiting, alertNoVerdict, alertOutage, alertPendingUploads, alertSkippedSigner, alertUploadPublished, ensurePendingUploadsTable, notePendingUploadAsset, recordPendingUpload, relayIncompleteWatch } from './regression-alert.mjs';
import { alertFileFor, registeredFiles } from './file-kind.mjs';
import { findOutageSigns, outageRetryWaitMs } from './outage-retry.mjs';
import { FAILED_BUILD_TAIL_LINES, FAILED_BUILD_TAIL_MAX_CHARS, outputTail, redactedOutput } from './output-tail.mjs';
import { saveFailedOutput } from './failed-output.mjs';
import {
  getAssetFileEntries,
  pickScriptBinaryEntry,
  isAssetBundleRegistrationKind,
  getAssetAttemptKey,
} from './asset-utils.mjs';
import { buildScriptExecutionEnv } from './script-env.mjs';
import { JOB_MARK_ENV, SHIM_DIR, findRealDocker, stopBuild } from './stop-build.mjs';
import { describeVersionOverride, resolveAndroidWalletVersion } from './apk-version.mjs';
import { getApkSignerForHashes, missedApkSignerLookups, selectCandidatesBySigner, startApkSignerCycle, verificationHashes } from './apk-signer.mjs';

const yaml = v4Compat(jsYaml);

// Verdicts a build script may write to COMPARISON_RESULTS.yaml. Each one is
// published to Nostr, whatever the script's exit code was.
export const PUBLISHABLE_VERDICTS = ['reproducible', 'not_reproducible', 'ftbfs'];
// Results a job may write that are recorded but never published: nothing
// differed, but a part could not be compared (iOS, see ios/README.md).
export const RECORDED_ONLY_VERDICTS = ['inconclusive'];

// The queue's own limit is a backstop for a job that hangs outside its
// script. It counts from the pick, downloads included, so it is twice the
// script's limit in startCompilationJob, which stops the build: firing first,
// it would free the slot and set the row to error while the build still runs
// (#1050).
const QUEUE_BACKSTOP_TIMEOUT_MS = 2 * QUEUE_TIMEOUT_HOURS * 60 * 60 * 1000;

/**
 * The verification queue: a p-queue that runs at most one job per appId at a
 * time, and starts a job of a build user only once the gate lets that user
 * start. A job the gate holds back stays queued, so its wait neither counts
 * against the job timeout nor takes one of the slots, and jobs of other apps
 * run meanwhile (Bob, 2026-11-27). Add jobs with addJob, which also releases
 * the build user when the job ends.
 */
export function createVerificationQueue({ gate = buildUserGate, concurrency = QUEUE_CONCURRENCY, timeout = QUEUE_BACKSTOP_TIMEOUT_MS } = {}) {
  // appIds of the running jobs.
  const runningAppIds = new Set();
  // Set when dequeue pauses because no queued job may start yet: its app is
  // already running or its build user is held back. p-queue would otherwise
  // call an untracked sleeper and never pull the next job after a timeout.
  // Cleared when that pause is lifted.
  let pausedForBlockedJobs = false;
  let queue = null;

  const resume = () => {
    if (pausedForBlockedJobs) {
      pausedForBlockedJobs = false;
      queue.start();
    }
  };

  /**
   * Custom queue that ensures at most one job per appId runs at a time, and
   * that a build user's job starts only when the gate gives it that user.
   * When a slot becomes free, it picks the first job that may start. If none
   * may, the slot stays free until a running job ends or the gate changes.
   */
  class AppIdAwareQueue {
    #queue = [];

    enqueue(run, options) {
      const { priority = 0, id, appId, buildUser = null } = options ?? {};
      const element = { priority, id, run, appId, buildUser };
      if (this.#queue.length === 0 || this.#queue[this.#queue.length - 1].priority >= priority) {
        this.#queue.push(element);
        return;
      }
      const index = this.#lowerBound(element);
      this.#queue.splice(index, 0, element);
    }

    #lowerBound(value) {
      let first = 0;
      let count = this.#queue.length;
      while (count > 0) {
        const step = Math.trunc(count / 2);
        const it = first + step;
        if (this.#queue[it].priority >= value.priority) {
          first = it + 1;
          count -= step + 1;
        } else {
          count = step;
        }
      }
      return first;
    }

    setPriority(id, priority) {
      const index = this.#queue.findIndex((el) => el.id === id);
      if (index === -1) {
        throw new ReferenceError(`No promise function with the id "${id}" exists in the queue.`);
      }
      const [item] = this.#queue.splice(index, 1);
      this.enqueue(item.run, { priority, id, appId: item.appId, buildUser: item.buildUser });
    }

    dequeue() {
      // A job passes the build users of the jobs queued ahead of it, so a
      // build of the other user queued earlier goes first, and jobs of the
      // running user queued earlier still join it. The claim comes last, so
      // only the job that is picked claims its user.
      const usersAhead = [];
      const idx = this.#queue.findIndex((el) => {
        const mayStart = (!el.appId || !runningAppIds.has(el.appId)) &&
          (!el.buildUser || gate.tryClaim(el.buildUser, usersAhead));
        if (el.buildUser) usersAhead.push(el.buildUser);
        return mayStart;
      });
      const queuedUsers = this.#queue.map((el) => el.buildUser).filter(Boolean);
      if (idx < 0) {
        const running = [...runningAppIds].join(', ');
        const heldUsers = [...new Set(queuedUsers)].join(', ');
        appLog.info(`[QUEUE_INFO] Slot deferred: none of the ${this.#queue.length} queued jobs may start (running apps: ${running || 'none'}; build users queued: ${heldUsers || 'none'}). Pausing until a job ends or a build user is free.`);
        pausedForBlockedJobs = true;
        queue.pause();
        return () => {};
      }
      const [item] = this.#queue.splice(idx, 1);
      appLog.info(`[QUEUE_INFO] Picked job for appId=${item.appId ?? 'n/a'}${item.buildUser ? ` user=${item.buildUser}` : ''} from queue (${this.#queue.length} remaining).`);
      return item.run;
    }

    filter(options) {
      return this.#queue.filter((el) => el.priority === options.priority).map((el) => el.run);
    }

    get size() {
      return this.#queue.length;
    }
  }

  queue = new PQueue({
    concurrency,
    timeout,
    throwOnTimeout: true,
    queueClass: AppIdAwareQueue
  });
  const logQueueInfo = () => {
    appLog.info(`[QUEUE_INFO] Waiting (${queue.size})  Running (${queue.pending}): ${JSON.stringify(queue.runningTasks)}`);
  };
  queue.addEventListener('active', logQueueInfo);
  queue.addEventListener('next', logQueueInfo);
  queue.addEventListener('add', resume);
  queue.addEventListener('error', event => {
    appLog.error(event.detail);
    // TODO: We can potentially send a Nostr notification to the user to inform them about the error
  });
  // A finished reset may let a held-back job start.
  gate.onChange(resume);

  // The job holds its build user from the moment it is picked until it ends,
  // whether it built, skipped or failed.
  queue.addJob = (run, { appId, buildUser = null, id }) => queue.add(
    async () => {
      runningAppIds.add(appId);
      try {
        return await run();
      } finally {
        runningAppIds.delete(appId);
        if (buildUser) {
          void gate.release(buildUser);
        }
        resume();
      }
    },
    { appId, buildUser, id }
  );
  return queue;
}

export const queue = createVerificationQueue();

/**
 * Drops the jobs still waiting in the queue, so that none starts after the stop
 * signal only to be killed by the stop (#1041). Running jobs go on. The rows
 * of the dropped jobs stay 'queued', which the next start marks 'interrupted'.
 * @returns {number} Number of jobs dropped
 */
export function stopStartingJobs() {
  const dropped = queue.size;
  queue.clear();
  if (dropped > 0) {
    appLog.info(`[QUEUE_INFO] Shutdown requested; dropped ${dropped} waiting job(s). The next start retries them.`);
  }
  return dropped;
}

// Results being handed over: cast upload, database row, Nostr event. A job has
// left the queue by then, so queue.onIdle() does not wait for this part.
const resultsBeingHandled = new Set();

function trackResultHandling(handle) {
  return (...args) => {
    const handling = handle(...args);
    resultsBeingHandled.add(handling);
    const done = () => resultsBeingHandled.delete(handling);
    handling.then(done, done);
    return handling;
  };
}

/**
 * Resolves once every result whose handling has begun is published or given
 * up. An exit in the middle of it leaves a row with a verdict that was never
 * published, and a release build with such a row is not built again (#1041).
 * Call it after queue.onIdle() and before closing the database.
 */
export async function resultsHandled() {
  while (resultsBeingHandled.size > 0) {
    await Promise.allSettled([...resultsBeingHandled]);
  }
}

if (process.env.BUILD_SERVER_TEST !== '1') {
  setInterval(() => {
    appLog.info(`[QUEUE_INFO] Waiting (${queue.size})  Running (${queue.pending}): ${JSON.stringify(queue.runningTasks)}`);
  }, QUEUE_STATUS_INTERVAL_MINUTES * 60 * 1000);
}

/**
 * Downloads a file from the Blossom server by its hash, streaming the body
 * directly to disk so memory usage stays bounded regardless of file size
 * (APKs can be tens of MB and several jobs run in parallel).
 *
 * pipeline() takes care of fully consuming or destroying the response body,
 * so the underlying HTTP connection is released even on errors.
 *
 * @param {string} fileHash - The SHA256 hash of the file to download
 * @param {string} destinationPath - The local path where the file should be saved
 * @returns {Promise<{success: boolean, error?: string}>} - Result of the download operation
 */
const MULTI_FILE_BINARY_DIR = 'binary';

function entryDestinationBaseName({ hash, fileName }) {
  return fileName
    ? sanitizeFilesystemSegment(path.basename(fileName))
    : `${hash}.bin`;
}

/**
 * Downloads asset file(s) from Blossom into buildDir.
 * Single-file assets: files land in buildDir and primaryPath is that file path (--binary).
 * Multi-file assets: files land in buildDir/binary and primaryPath is that directory (--binary).
 */
export async function downloadAssetFilesToDir(asset, buildDir) {
  const entries = getAssetFileEntries(asset);
  if (entries.length === 0) {
    return { success: false, error: 'No file hashes in asset event' };
  }

  const isMultiFile = entries.length > 1;
  const downloadDir = isMultiFile
    ? path.join(buildDir, MULTI_FILE_BINARY_DIR)
    : buildDir;

  if (isMultiFile) {
    fs.mkdirSync(downloadDir, { recursive: true });
  }

  for (const entry of entries) {
    const destinationPath = path.join(downloadDir, entryDestinationBaseName(entry));
    const result = await downloadFileFromBlossom(entry.hash, destinationPath);
    if (!result.success) {
      return { success: false, error: result.error, hash: entry.hash };
    }
  }

  if (isMultiFile) {
    return {
      success: true,
      primaryPath: downloadDir,
      allHashes: entries.map(entry => entry.hash),
    };
  }

  const entry = entries[0];
  return {
    success: true,
    primaryPath: path.join(downloadDir, entryDestinationBaseName(entry)),
    primaryHash: entry.hash,
    allHashes: [entry.hash],
  };
}

// The limit covers the body too. A job holds its build user while it
// downloads, so a stalled download would otherwise keep the other user's
// builds waiting until the job timeout.
export async function downloadFileFromBlossom(fileHash, destinationPath, { timeoutMs = BLOSSOM_DOWNLOAD_TIMEOUT_MINUTES * 60 * 1000 } = {}) {
  const blossomFileURL = BLOSSOM_SERVER_URL + '/' + fileHash;
  let response;

  try {
    response = await fetch(blossomFileURL, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (fetchError) {
    return { success: false, error: `Fetch failed: ${fetchError?.message ?? fetchError}` };
  }

  if (!response.ok) {
    // Release the underlying connection without buffering the body.
    try {
      await response.body?.cancel();
    } catch {
      // Best-effort; not actionable from here.
    }
    return { success: false, error: `HTTP ${response.status}: file not found` };
  }

  if (!response.body) {
    return { success: false, error: 'Response has no body' };
  }

  try {
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destinationPath));
    return { success: true };
  } catch (streamError) {
    // Best-effort cleanup of the (possibly partial) destination file.
    try {
      await fs.promises.unlink(destinationPath);
    } catch {
      // Ignore if the file was never created or is already gone.
    }
    return { success: false, error: `Stream failed: ${streamError?.message ?? streamError}` };
  }
}

async function zipContainsBaseApk(zipFilePath) {
  return new Promise((resolve, reject) => {
    openZip(zipFilePath, { lazyEntries: true }, (err, zipFile) => {
      if (err) {
        reject(err);
        return;
      }

      let resolved = false;

      const finish = (value) => {
        if (resolved) return;
        resolved = true;
        try {
          zipFile.close();
        } catch {
          // Ignore close errors; we only care about the boolean result.
        }
        resolve(value);
      };

      zipFile.on('entry', (entry) => {
        const fileName = entry.fileName;
        const baseName = path.posix.basename(fileName);
        if (baseName === 'base.apk') {
          finish(true);
          return;
        }
        zipFile.readEntry();
      });

      zipFile.on('end', () => finish(false));
      zipFile.on('error', (zipErr) => reject(zipErr));

      zipFile.readEntry();
    });
  });
}

/**
 * The file sets among `assets` (registrations without a verification) that
 * still wait to be built: none of their attempts ended yet. iOS ones are
 * built elsewhere and not counted. One entry per set: { appId, version, pubkey }.
 */
export function waitingFileSets(assets, { finished = hasFinishedAttemptForAsset } = {}) {
  const waiting = [];
  for (const asset of assets) {
    const appId = getFirstTagValue(asset, 'i');
    const platform = getFirstTagValue(asset, 'platform');
    const assetKey = getAssetAttemptKey(asset);
    if (platform === IOS_PLATFORM || !assetKey || finished({ appId, platform, assetKey })) {
      continue;
    }
    waiting.push({ appId, version: getFirstTagValue(asset, 'version'), pubkey: asset.pubkey });
  }
  return waiting;
}

// A result with several files is in the map once per file.
const uniqueResults = verifications => [...new Map([...verifications.values()].flat().map(verification => [verification.id, verification])).values()];

/**
 * Queue a build for every registered file without a verification. Returns what
 * the registrations say about each file (registeredFiles), for the releases
 * ABS looks for next; undefined when the relay's answer was incomplete.
 */
export async function verifyAssetsFromRegistry(verifications, appInfo) {
  appLog.debug(`# verifications: ${verifications.size}`);
  const verificationsWithBuildShFiles = await filterVerificationsWithBuildScripts(verifications);
  appLog.debug(`# verificationsWithBuildShFiles: ${verificationsWithBuildShFiles.length}`);

  const appIds = getAppIdsFromVerifications(verificationsWithBuildShFiles);
  appLog.debug(`appIds: ${appIds}`);

  const { assets, complete } = await getAllAssetsForTheseAppIds(appIds);
  appLog.debug(`# assets for appIds with build scripts: ${assets.length}`);
  await relayIncompleteWatch.note(complete);
  if (!complete) {
    // A part of the registry says nothing about which assets are new; the next round asks again.
    appLog.warn('Asset registrations from the project relay are incomplete: skipping this round (GitLab #1037).');
    return;
  }

  const assetsWithoutVerification = filterAssetsWithoutVerification(assets, verifications);
  appLog.debug(`# assetsWithoutVerification: ${assetsWithoutVerification.length}`);
  await alertManyWaiting(initDb(), waitingFileSets(assetsWithoutVerification));
  startApkSignerCycle();
  const registered = registeredFiles(assets);
  const allResults = uniqueResults(verifications);

  for (const asset of assetsWithoutVerification) {
    if (isShutdownRequested()) {
      appLog.info('Shutdown requested; stopping asset verification enqueueing.');
      break;
    }
    const appId = getFirstTagValue(asset, 'i');
    const platform = getFirstTagValue(asset, 'platform');
    // An iOS build script only runs on a Mac (ios/ios.mjs), never here.
    if (platform === IOS_PLATFORM) {
      continue;
    }
    const version = getFirstTagValue(asset, 'version');
    const assetFileEntries = getAssetFileEntries(asset);
    const fileName = pickScriptBinaryEntry(asset)?.fileName
      ?? assetFileEntries[0]?.fileName
      ?? getFirstTagValue(asset, 'file-name')
      ?? null;
    if (!fileName && platform !== 'android') {
      appLog.debug(`   no file name found for appId=${appId}, version=${version}, and platform=${platform}. Skipping...`);
      continue;
    }
    const sanitizedFileName = fileName ? fileName.replace(/\s+/g, '-') : null;
    const legacyPlatform = toLegacyPlatform(platform);

    appLog.debug(`   searching for script to try to reproduce appId=${appId}, version=${version}, and platform=${platform}...`);

    const assetKey = getAssetAttemptKey(asset) ?? '';
    let verificationCandidates;
    if (platform === 'android') {
      // Match by signer first so a store re-signed APK (F-Droid) reaches the
      // script verified on that store's builds, however old that script is.
      const binaryHash = pickScriptBinaryEntry(asset)?.hash;
      const missedBefore = missedApkSignerLookups();
      const assetSigner = await getApkSignerForHashes(
        [binaryHash, ...assetFileEntries.map(entry => entry.hash)].filter(Boolean)
      );
      let skippedScripts = null;
      verificationCandidates = await selectCandidatesBySigner(
        getScriptsToReproduce(verificationsWithBuildShFiles, appId, platform, Infinity),
        assetSigner,
        verification => getApkSignerForHashes(verificationHashes(verification)),
        MAX_SCRIPTS_TO_TRY,
        scripts => { skippedScripts = scripts; }
      );
      // A failed lookup reads as "unknown signer", which can drop the right
      // script or keep the wrong one. Decide on this asset next cycle.
      if (missedApkSignerLookups() !== missedBefore) {
        appLog.info(`   APK signer lookups failed for appId=${appId}, version=${version}; leaving the asset for the next cycle`);
        continue;
      }
      if (skippedScripts) {
        await alertSkippedSigner(initDb(), {
          appId,
          version,
          platform,
          signer: assetSigner,
          assetEventId: asset.id,
          fileHash: binaryHash ?? assetFileEntries[0]?.hash ?? null,
          scripts: skippedScripts
        });
      }
    } else {
      verificationCandidates = getScriptsToReproduce(verificationsWithBuildShFiles, appId, platform);
    }
    if (verificationCandidates.length === 0) {
      appLog.debug(`   no script to reproduce appId=${appId}, version=${version}, and platform=${platform} found`);
      continue;
    }

    const getNextVerificationCandidate = (startIndex, { architecture, type }) => {
      for (let index = startIndex; index < verificationCandidates.length; index++) {
        const candidate = verificationCandidates[index];
        const candidateVersion = getFirstTagValue(candidate.verification, 'version');
        appLog.info(
          `     - checking build script ${index + 1}/${verificationCandidates.length}: ` +
          `buildScriptEventId=${candidate.buildShFileEvent.id}, verificationId=${candidate.verification.id}, ` +
          `version=${candidateVersion}`
        );
        const forceRebuild = shouldForceRebuild(appId, version);
        const erroredAttempt = forceRebuild
          ? undefined
          : findErroredAttemptForBuildScript({
            appId,
            platform,
            version,
            arch: architecture ?? '',
            type: type ?? '',
            buildScriptEventId: candidate.buildShFileEvent.id,
            assetKey
          });
        if (!erroredAttempt) {
          if (forceRebuild) {
            appLog.info(
              `     - build script ${candidate.buildShFileEvent.id} will be retried ` +
              `(forceRebuild for ${appId} ${version})`
            );
          } else {
            appLog.info(`     - build script ${candidate.buildShFileEvent.id} will be tried`);
          }
          return { candidate, nextIndex: index + 1 };
        }
        appLog.info(
          `     - build script ${candidate.buildShFileEvent.id} from verification ${candidate.verification.id} ` +
          `(${appId} ${candidateVersion}) already failed for ${appId} ${version} on date ${erroredAttempt.createdAt}; trying next script`
        );
      }
      return null;
    };

    const assetHashes = assetFileEntries.map(entry => entry.hash);
    const fileHash = pickScriptBinaryEntry(asset)?.hash ?? getFirstTagValue(asset, 'x');
    appLog.debug(`     - asset file hashes: ${assetHashes.join(', ')}`);

    const verificationHash = isAssetBundleRegistrationKind(asset.kind)
      ? null
      : (() => {
        const legacyHashes = asset.tags
          .filter(tag => tag[0] === 'x')
          .map(tag => tag[1])
          .filter(id => id?.length === 64);
        return (platform === 'android' && legacyHashes.length > 1)
          ? legacyHashes[1]
          : fileHash;
      })();
    appLog.debug(`     - verification lookup hash: ${verificationHash ?? assetHashes.join(',')}`);

    let archAndType = null;
    if (legacyPlatform === 'android') {
      archAndType = { architecture: null, type: null };
    } else {
      archAndType = findArchAndTypeForFile(appInfo, legacyPlatform, appId, fileName);

      if (!archAndType) {
        appLog.debug(`   no arch and type found for appId=${appId}, version=${version}, and platform=${legacyPlatform} and fileName=${fileName}. Do you need to add the file patterns to the builds array in the .md file?`);
        continue;
      }
    }
    const { architecture, type } = archAndType;

    const downloadedFileName = sanitizedFileName
      ?? `${appId}_${sanitizeFilesystemSegment(version)}_${fileHash}_downloaded.apk`;

    const alertFile = alertFileFor({ verifications: allResults, appInfo, appId, platform, entries: assetFileEntries, registered });

    const queueNextVerificationCandidate = async (startIndex = 0) => {
      const nextVerificationCandidate = getNextVerificationCandidate(startIndex, { architecture, type });
      if (!nextVerificationCandidate) {
        appLog.info(`   all scripts to reproduce appId=${appId}, version=${version}, and platform=${platform} already had an error for this asset (assetKey=${assetKey}); skipping asset`);
        return;
      }

      const { candidate, nextIndex } = nextVerificationCandidate;
      if (scriptContainsSudo(candidate.buildShFileEvent)) {
        appLog.info(`     - the script contains sudo (would hang waiting for password if run in the host machine)`);
      }

      await addJobToQueue({
        verification: candidate.verification,
        appId,
        platform,
        newWalletVersion: version,
        architecture,
        type,
        fileEventIdsForSHFiles: [candidate.buildShFileEvent.id],
        fileHash,
        assetHashes,
        assetKey,
        verificationHash,
        jobType: 'asset',
        asset,
        buildShFileEvent: candidate.buildShFileEvent,
        downloadedFileName,
        alertFile,
        // Asked when this script is given up without a verdict: with another
        // script left to try, the build is not given up yet.
        hasNextScript: () => getNextVerificationCandidate(nextIndex, { architecture, type }) !== null,
        fallbackScript: isFallbackScript(verificationCandidates, candidate),
        onCompilationProblem: () => {
          if (nextIndex >= verificationCandidates.length) {
            appLog.info(`   no more scripts to try for appId=${appId}, version=${version}, and platform=${platform}`);
            return;
          }
          appLog.info(`   trying next script for appId=${appId}, version=${version}, and platform=${platform}`);
          void queueNextVerificationCandidate(nextIndex);
        }
      });
    };

    await queueNextVerificationCandidate();
  }
  return registered;
}

export async function processNewReleaseVerification(verification, newWalletVersion, appInfo, wsBotVerifications, { verifications = new Map(), registered = new Map() } = {}) {
  // Declared outside the try so the catch can log them.
  const appId = getFirstTagValue(verification, 'i');
  let architecture = null;
  let type = null;
  try {
    // Ensure the relay pool is ready before any async callbacks run.
    requireNostrPool();

    const version = getFirstTagValue(verification, 'version');
    const platform = getFirstTagValue(verification, 'platform');
    const legacyPlatform = toLegacyPlatform(platform);

    // Get file attachment IDs
    const fileAttachmentIds = getFileAttachmentIDsForVerificationEvent(verification);

    if (fileAttachmentIds.length === 0) {
      appLog.info(`${appId} | ${version} | ${platform} | No attachments, so no verification can be tried`);
      return;
    }

    // Get file events
    const fileEvents = await getEventsFromEventIds(fileAttachmentIds);

    const allResults = uniqueResults(verifications);
    let anyFileTried = false;

    for (const fileEvent of fileEvents) {
      if (!isBuildScriptFileEvent(fileEvent)) {
        continue;
      }

      anyFileTried = true;

      const fileName = getFirstTagValue(fileEvent, 'name');
      const buildCombinations = getCombinationsFromAppInfo(appInfo, legacyPlatform, appId);
      if (!buildCombinations) {
        continue;
      }

      for (const combination of buildCombinations) {
        ({ architecture, type } = combination);
        if (!scriptCoversBuild(platform, architecture)) {
          appLog.info(`${appId} | ${newWalletVersion} | ${platform} | ${architecture} | ${type} | the script is for ${platform}, not this build. Skipping...`);
          continue;
        }
        const buildPlatform = platformForBuildArch(platform, architecture);
        const safeAppId = sanitizeFilesystemSegment(appId);
        const safeVersion = sanitizeFilesystemSegment(newWalletVersion);
        const safeFileName = sanitizeFilesystemSegment(fileName);
        const outputFileName = `${safeAppId}_${safeVersion}_${safeFileName}.sh`;

        // Check if this combination is already in the WS Bot verifications
        const wsBotVerification = wsBotVerifications.find(v => {
          const content = v.content;
          const contentJson = JSON.parse(content);
          const contentDescription = contentJson.description;

          return (
            appId === getFirstTagValue(v, 'i') &&
            newWalletVersion === getFirstTagValue(v, 'version') &&
            buildPlatform === getFirstTagValue(v, 'platform') &&
            contentDescription.includes(architecture) &&
            contentDescription.includes(type)
          );
        });

        if (wsBotVerification) {
          appLog.info(`${appId} | ${newWalletVersion} | ${platform} | ${architecture} | ${type} | WS Bot verification already found for this combination: ${wsBotVerification.id}`);
          continue;
        } else {
          appLog.info(`${appId} | ${newWalletVersion} | ${platform} | ${architecture} | ${type} | sh script found`);
        }

        if (scriptContainsSudo(fileEvent)) {
          appLog.info(`${appId} | ${newWalletVersion} | ${platform} | ${architecture} | ${type} | the script contains sudo (would hang waiting for password if run in the host machine)`);
        }

        await addJobToQueue({
          verification,
          appId,
          platform: buildPlatform,
          newWalletVersion,
          architecture,
          type,
          fileEventIdsForSHFiles: [fileEvent.id],
          fileHash: null,
          jobType: 'newRelease',
          buildShFileEvent: fileEvent,
          outputFileName,
          alertFile: alertFileFor({ verifications: allResults, appInfo, appId, platform: buildPlatform, build: { architecture, type }, registered })
        });
      }
    }

    if (!anyFileTried) {
      appLog.info(`   ** There are no files ending in build.sh in the latest verification. Skipping... **`);
      verificationsLog.info(`--- ${appId} ${newWalletVersion} | There are no files ending in build.sh in the latest verification. Skipping...`);
      return;
    }

  } catch (error) {
    appLog.error(`Error processing verification ${verification.id}:`, error);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | Error processing verification: ${architecture ? architecture : ''} ${type ? type : ''} ${JSON.stringify(error)}`);
  }
}

export async function addJobToQueue({
  verification,
  appId,
  platform,
  newWalletVersion,
  architecture,
  type,
  fileEventIdsForSHFiles,
  fileHash,
  assetHashes,
  assetKey,
  verificationHash,
  jobType,
  asset,
  buildShFileEvent,
  downloadedFileName,
  outputFileName,
  onCompilationProblem,
  // What a regression alert compares this file with (alertFileFor).
  alertFile = null,
  // True while another script is left for the same build (asset jobs).
  hasNextScript = () => false,
  // True for a script that is tried only because the newest one for this build
  // gave no result: its ftbfs is not published (asset jobs).
  fallbackScript = false,
  // iOS only (ios/ios.mjs). prepareLaunch names what runs in place of the
  // saved script; publishResult takes the place of
  // createVerificationAfterCompilation, with the same arguments.
  prepareLaunch = null,
  publishResult = createVerificationAfterCompilation,
  // Tests only: a time limit shorter than QUEUE_TIMEOUT_HOURS.
  timeoutMs = undefined
}) {
  if (isShutdownRequested()) {
    appLog.info('[QUEUE_INFO] Shutdown requested; not queueing new job.');
    return;
  }

  const scriptPathForLog = jobType === 'asset'
    ? `${appId}_${fileHash}_script.sh`
    : outputFileName ?? 'script.sh';

  // An iOS job runs ABS's own driver, which needs ABS's files, so it never
  // runs as a build user, whatever the app id.
  const buildUser = runsAsBuildUsers() && !prepareLaunch ? buildUserFor(appId) : null;
  const jobPayload = {
    verification,
    appId,
    buildUser,
    platform,
    newWalletVersion,
    architecture,
    type,
    fileEventIdsForSHFiles,
    fileHash,
    assetHashes,
    assetKey,
    verificationHash,
    jobType,
    asset,
    buildShFileEvent,
    downloadedFileName,
    outputFileName,
    prepareLaunch,
    timeoutMs
  };

  const verificationAttemptRow = {
    appId,
    platform,
    version: newWalletVersion,
    arch: architecture ?? '',
    type: type ?? '',
    verificationId: verification.id,
    buildScriptEventId: buildShFileEvent?.id ?? '',
    assetKey: assetKey ?? '',
    endResult: 'queued'
  };

  const forceRebuild = shouldForceRebuild(appId, newWalletVersion);
  const previousAttempt = forceRebuild
    ? undefined
    : findQueuedOrErroredSimilarAttempt(verificationAttemptRow);
  if (previousAttempt) {
    appLog.info(
      `[QUEUE_INFO] Similar compilation already attempted on date ${previousAttempt.createdAt} ` +
      `(rowId=${previousAttempt.id}, endResult=${previousAttempt.endResult}). It will not be retried.`
    );
    return;
  }

  if ((FEATURE_OUTAGE_RETRY || FEATURE_NO_VERDICT_RETRY) && !forceRebuild) {
    const waitMs = outageRetryWaitMs(getRetryTries(verificationAttemptRow).lastRetryAt, OUTAGE_RETRY_HOURS);
    if (waitMs > 0) {
      appLog.info(
        `[RETRY] appId=${appId} version=${newWalletVersion} platform=${platform}: the last run showed a ` +
        `package-server outage or gave no verdict; next try in ${Math.ceil(waitMs / 60000)} min.`
      );
      return;
    }
  }

  const dbVerificationRowId = insertVerificationRow(verificationAttemptRow);
  appLog.info(`[QUEUE_INFO] Added verification row to database before queueing job: rowId=${dbVerificationRowId}, verificationId=${verification.id}, buildScriptEventId=${buildShFileEvent?.id ?? ''}, assetKey=${assetKey ?? ''}`);

  appLog.info(`[QUEUE_INFO] Add job to queue: architecture: ${architecture}, type: ${type}, new wallet version: ${newWalletVersion} - ${scriptPathForLog} ***`);
  // With no other script left, the build is given up: every script of it
  // ended in error. Carol is alerted unless an alert for this run went out
  // already. iOS jobs report their failures themselves (#1044). The alert
  // carries the end of the run's output, from its cast, and the path of a
  // cleaned copy of all of it (#1056). Never throws:
  // it also runs in the job's last catch.
  const alertIfLastScript = async (reason, castFileName = null) => {
    try {
      if (prepareLaunch || hasNextScript()) {
        return;
      }
      await alertFailedBuild(initDb(), {
        rowId: dbVerificationRowId,
        appId,
        version: newWalletVersion,
        platform,
        arch: architecture ?? '',
        type: type ?? '',
        assetKey: assetKey ?? '',
        assetEventId: asset?.id ?? null,
        scripts: countErroredScripts(verificationAttemptRow),
        reason,
        buildScriptEventId: buildShFileEvent?.id ?? null,
        readTail: () => failedBuildTail(castFileName, { copyAs: { appId, version: newWalletVersion, rowId: dbVerificationRowId } })
      });
    } catch (error) {
      appLog.error(`[FAILED_BUILD_ALERT] rowId=${dbVerificationRowId}: not checked or not alerted: ${error?.message ?? error}`);
    }
  };
  const markVerificationAttemptAsError = async (reason, { alerted = false, castFileName = null } = {}) => {
    updateVerificationRow(dbVerificationRowId, { endResult: 'error' });
    appLog.info(`[QUEUE_INFO] Updated verification row after compilation problem: rowId=${dbVerificationRowId}, endResult=error`);
    if (onCompilationProblem) {
      onCompilationProblem();
    }
    if (!alerted) {
      await alertIfLastScript(reason, castFileName);
    }
  };
  // Set by the outage and no-verdict alerts: true when they recorded this run.
  let alertedForRun = false;
  const noteAlert = alert => async (...args) => {
    alertedForRun = await alert(...args);
  };

  const job = queue.addJob(
    () => runJobWithPreparation(jobPayload).catch(err => {
      appLog.error('Script execution job failed:', err);
      verificationsLog.info(`--- ${appId} ${newWalletVersion} | Script execution job failed: ${architecture ? architecture : ''} ${type ? type : ''} ${err?.message ?? String(err)}`);
      // A script that ran to its end leaves a cast, which holdBackOutage and
      // holdBackNoVerdict read. A script stopped at the time limit did not
      // finish its cast: it stays an error, never retried or alerted as a run
      // without a verdict. Its cast, up to where it stopped, goes only to the
      // [no usable result] alert (#1056).
      return { failed: true, castFileName: err?.timedOut ? null : (err?.castFileName ?? null), timedOutCastFileName: err?.timedOut ? (err?.castFileName ?? null) : null, exitCode: err?.code ?? null, durationSeconds: err?.durationSeconds ?? null, timedOut: Boolean(err?.timedOut), signal: err?.signal ?? null };
    }),
    {
      appId,
      buildUser,
      id: `${appId}_${newWalletVersion}_${architecture ?? ''}_${type ?? ''}_${fileHash ?? 'release'}`
    }
  );
  // Nothing a run reports once the stop signal came is used: the stop reaches
  // the script and its tools too. As 'error' the script would never be tried
  // again for this build, and a script whose tool was killed takes its usual
  // ftbfs path, which would be published (#1041). 'interrupted' is retried
  // after the next start, and no next script is queued for it.
  const markInterruptedIfStopping = () => {
    if (!isShutdownRequested()) {
      return false;
    }
    updateVerificationRow(dbVerificationRowId, { endResult: 'interrupted' });
    appLog.info(`[QUEUE_INFO] Build ended during shutdown; its result is not used: rowId=${dbVerificationRowId}, endResult=interrupted`);
    return true;
  };

  job.then(trackResultHandling(async returnParamsFromCompilationJob => {
    if (markInterruptedIfStopping()) {
      return;
    }
    // An outage run is never published, whether it is tried again or given up.
    // Nor is any other run without a verdict; iOS reports those itself.
    const outage = await holdBackOutage(returnParamsFromCompilationJob, verificationAttemptRow, dbVerificationRowId, { alert: noteAlert(alertOutage) });
    const heldBack = outage
      ?? (prepareLaunch ? null : await holdBackNoVerdict(returnParamsFromCompilationJob, verificationAttemptRow, dbVerificationRowId, { assetEventId: asset?.id ?? null, hasNextScript, alert: noteAlert(alertNoVerdict) }));
    if (heldBack) {
      if (heldBack === 'gave-up') {
        const reason = outage ? 'showed a package-server outage in every try' : failureReason(returnParamsFromCompilationJob);
        await markVerificationAttemptAsError(reason, { alerted: alertedForRun, castFileName: returnParamsFromCompilationJob.castFileName });
      }
      return;
    }
    if (!returnParamsFromCompilationJob || returnParamsFromCompilationJob.failed) {
      await markVerificationAttemptAsError(failureReason(returnParamsFromCompilationJob), { castFileName: returnParamsFromCompilationJob?.castFileName ?? returnParamsFromCompilationJob?.timedOutCastFileName });
      return;
    }
    // An older script often writes ftbfs for any error, also for one that has
    // nothing to do with the app's source (Tangem 6.13.1: the source was not
    // published yet). When the newest script gave no result, that says too
    // little to publish. Its other verdicts are published as usual.
    if (fallbackScript && readComparisonResults(returnParamsFromCompilationJob.buildDirForThisVerification, architecture, appId, newWalletVersion, type)?.verdict === 'ftbfs') {
      appLog.warn(`[FALLBACK_FTBFS] appId=${appId} version=${newWalletVersion} platform=${platform} rowId=${dbVerificationRowId}: an older script wrote ftbfs after the newest one gave no result; not published`);
      verificationsLog.info(`--- ${appId} ${newWalletVersion} | ftbfs of an older script, after the newest one gave no result; not published`);
      await markVerificationAttemptAsError(FALLBACK_FTBFS_REASON, { castFileName: returnParamsFromCompilationJob.castFileName });
      return;
    }
    appLog.info('Script execution job completed. Creating verification...', returnParamsFromCompilationJob);
    const publishedVersion = returnParamsFromCompilationJob.newWalletVersion ?? newWalletVersion;
    if (dbVerificationRowId !== null && publishedVersion !== newWalletVersion) {
      updateVerificationRow(dbVerificationRowId, { version: publishedVersion });
      appLog.info(
        `[QUEUE_INFO] Updated verification row version from asset tag ${newWalletVersion} ` +
        `to APK versionName ${publishedVersion}: rowId=${dbVerificationRowId}`
      );
    }
    const published = await publishResult(
      returnParamsFromCompilationJob,
      verification,
      publishedVersion,
      appId,
      platform,
      architecture,
      type,
      fileEventIdsForSHFiles,
      assetHashes?.length ? assetHashes : [verificationHash ?? fileHash].filter(Boolean),
      dbVerificationRowId,
      // Not for an iOS job, which has a publisher of its own.
      ...(alertFile ? [{ alertFile }] : [])
    );
    // Publishing marks the row as error itself when it has nothing to publish
    // (no binary hash, an unreadable cast) and says why in `notPublished`; no
    // next script is queued then. A result whose recording upload failed is
    // 'upload_pending' instead: kept, and published by retryPendingUploads.
    if (getVerificationRow(dbVerificationRowId)?.endResult === 'error') {
      await alertIfLastScript(published?.notPublished ?? 'ran, but ABS could not publish its result', returnParamsFromCompilationJob.castFileName);
    }
    if (published?.uploadPending && asset?.id) {
      notePendingUploadAsset(initDb(), dbVerificationRowId, asset.id);
    }
  })).catch(async error => {
    // A job dropped by stopStartingJobs() never ran: its row stays 'queued'.
    if (error?.name === 'AbortError' && isShutdownRequested()) {
      return;
    }
    if (!markInterruptedIfStopping()) {
      await markVerificationAttemptAsError('failed while ABS handled its result');
    }
    appLog.error(`[QUEUE_INFO] Queued compilation job failed before returning a result: rowId=${dbVerificationRowId}`, error);
  });
}

// Why the ftbfs of a fallback script was not published, as fixed text for the
// [no usable result] alert.
export const FALLBACK_FTBFS_REASON = 'wrote ftbfs, but it is an older script and the newest one gave no result, so ABS did not publish it';

/**
 * How a job that left no publishable result ended, as fixed text for the
 * [no usable result] alert: `result` as the job returned it. Never build
 * output: an error message can carry what the script printed.
 */
export function failureReason(result) {
  if (!result) {
    return 'did not start: its asset could not be used';
  }
  if (result.timedOut) {
    return 'was stopped at the time limit';
  }
  if (/^SIG[A-Z0-9]{1,10}$/.test(result.signal ?? '')) {
    return `was killed (${result.signal})`;
  }
  if (Number.isInteger(result.exitCode)) {
    const ran = Number.isFinite(result.durationSeconds) ? ` after ${Math.round(result.durationSeconds)} s` : '';
    return result.failed
      ? `exited with code ${result.exitCode}${ran} and wrote no verdict`
      : `ended${ran} without a verdict ABS knows`;
  }
  if (result.failed) {
    return 'failed before it ran (download, unpack or start)';
  }
  return 'ended without a verdict ABS knows';
}

/**
 * The end of a run's output for the [no usable result] alert (#1056), as
 * outputTail returns it: { tail } with secrets redacted, or { tail: null,
 * note }. No tail and no note when there is nothing to read: no cast (the
 * script never started), a cast too large to read, or one that cannot be
 * read. A script stopped at the time limit has the cast up to its stop.
 * When cleaning it fails, a note that says so. With `copyAs` ({ appId, version, rowId }) it also keeps a cleaned
 * copy of the whole output, as saveFailedOutput returns it: `copyPath`, or
 * `copyNote` when none was made. Never throws.
 */
export function failedBuildTail(castFileName, { tailOf = outputTail, copyAs = null, saveCopy = saveFailedOutput } = {}) {
  const none = { tail: null, note: null, copyPath: null, copyNote: null };
  try {
    if (!castFileName || fs.statSync(castFileName).size > MAX_BUILD_FILE_BYTES) {
      return none;
    }
  } catch {
    return none;
  }
  const output = readCastOutput(castFileName);
  if (!output) {
    return none;
  }
  let copy = {};
  if (copyAs) {
    try {
      copy = saveCopy(output, copyAs) ?? {};
    } catch {
      copy = { note: 'writing it failed' };
    }
  }
  const copied = { copyPath: copy.path ?? null, copyNote: copy.path ? null : (copy.note ?? null) };
  try {
    const { tail, note } = tailOf(output, { lines: FAILED_BUILD_TAIL_LINES, maxChars: FAILED_BUILD_TAIL_MAX_CHARS });
    return { tail: tail ?? null, note: tail ? null : (note ?? null), ...copied };
  } catch {
    return { tail: null, note: 'redacting it failed', ...copied };
  }
}

/**
 * Why a run that wrote `verdict` was not published, as fixed text for the
 * [no usable result] alert (#1044). `problem` is 'no hash' or the error
 * reading the cast. Only a verdict ABS knows is named: the script writes it.
 */
export function unpublishedReason(verdict, problem, castFileName) {
  const wrote = PUBLISHABLE_VERDICTS.includes(verdict) || RECORDED_ONLY_VERDICTS.includes(verdict)
    ? `wrote ${verdict}`
    : 'wrote a verdict ABS does not know';
  const tooLarge = `its recording is larger than ${Math.round(MAX_BUILD_FILE_BYTES / (1024 * 1024))} MB, too large to read`;
  if (problem === 'no hash') {
    let castTooLarge = false;
    try {
      castTooLarge = Boolean(castFileName) && fs.statSync(castFileName).size > MAX_BUILD_FILE_BYTES;
    } catch {
      // no cast at all: nothing more to say
    }
    return castTooLarge
      ? `${wrote} but no binary hash (${tooLarge} for one), so ABS could not publish it`
      : `${wrote} but no binary hash, so ABS could not publish it`;
  }
  return /larger than \d+ bytes/.test(problem?.message ?? '')
    ? `${wrote}, but ${tooLarge}, so ABS could not publish it`
    : `${wrote}, but ABS could not read its recording, so it could not publish it`;
}

/**
 * Holds a finished run back when it hit a package-server outage (see
 * outage-retry.mjs). `result` is what the job returned: the compilation
 * result, or { failed: true, castFileName } for a script that ended without a
 * publishable verdict. A run counts when it has no verdict or wrote ftbfs,
 * and its cast shows an outage line. Runs that were killed, or never reached
 * the script, have no cast here and take the usual path.
 *
 * Returns 'retry' when the row is now 'outage' and the build is tried again
 * later, 'gave-up' when this was the last try (Carol is alerted; the caller
 * marks the row as error and publishes nothing), and null for any other run.
 */
export async function holdBackOutage(result, attemptRow, dbVerificationRowId, { enabled = FEATURE_OUTAGE_RETRY, maxTries = OUTAGE_MAX_TRIES, alert = alertOutage, redactOutput = redactedOutput } = {}) {
  if (!enabled || !result?.castFileName) {
    return null;
  }
  const { appId, platform, version, arch, type } = attemptRow;
  let outcome = 'no verdict';
  if (!result.failed) {
    const verdict = readComparisonResults(result.buildDirForThisVerification, arch, appId, version, type)?.verdict;
    if (RECORDED_ONLY_VERDICTS.includes(verdict)) {
      return null;
    }
    if (PUBLISHABLE_VERDICTS.includes(verdict)) {
      if (verdict !== 'ftbfs') {
        return null;
      }
      outcome = 'ftbfs, held back';
    }
  }
  const output = readCastOutput(result.castFileName);
  const signs = findOutageSigns(output);
  if (signs.length === 0) {
    return null;
  }

  const jobInfo = `appId=${appId} version=${version} platform=${platform} arch=${arch || 'n/a'} type=${type || 'n/a'} rowId=${dbVerificationRowId}`;
  // The first line goes to the log only from the redacted output; any
  // account that reads the log may not read the cast.
  const redactedSigns = new Map(findOutageSigns(redactOutput(output) ?? '').map(sign => [sign.label, sign.firstLine]));
  for (const sign of signs) {
    const firstLine = redactedSigns.get(sign.label);
    appLog.info(`[OUTAGE_RETRY] ${jobInfo}: ${sign.label} on ${sign.count} line(s)${firstLine ? `, first: ${firstLine}` : ''}`);
  }
  const tries = getRetryTries(attemptRow).tries + 1;
  if (tries < maxTries) {
    updateVerificationRow(dbVerificationRowId, { endResult: 'outage' });
    appLog.info(`[OUTAGE_RETRY] ${jobInfo}: ${outcome} with a package-server outage, try ${tries} of ${maxTries}; row set to outage, next try in ${OUTAGE_RETRY_HOURS} h`);
    verificationsLog.info(`--- ${appId} ${version} | Package-server outage (${outcome}), try ${tries} of ${maxTries}; next try in ${OUTAGE_RETRY_HOURS} h`);
    return 'retry';
  }
  appLog.warn(`[OUTAGE_RETRY] ${jobInfo}: ${outcome} with a package-server outage, try ${tries} of ${maxTries}; giving up`);
  verificationsLog.info(`--- ${appId} ${version} | Package-server outage (${outcome}) in ${tries} tries; given up, nothing published`);
  await alert(initDb(), {
    appId,
    version,
    platform,
    outcome,
    signs: signs.map(sign => sign.label),
    tries,
    buildScriptEventId: attemptRow.buildScriptEventId || null
  });
  return 'gave-up';
}

/**
 * Holds back a finished run that gave no verdict, for any reason other than
 * an outage (holdBackOutage runs first). `result` is as for holdBackOutage. A
 * run counts when its script ran to its end and left a cast, but wrote no
 * verdict, or one ABS does not know. Runs that were killed, or never reached
 * the script, have no cast here and take the usual path.
 *
 * Returns 'retry' when the row is now 'no_verdict' and the build is tried
 * again after OUTAGE_RETRY_HOURS, 'gave-up' when this was the last try of
 * OUTAGE_MAX_TRIES, counted together with outage runs (the caller marks the
 * row as error; Carol is alerted with the redacted end of the output, unless
 * hasNextScript() says another script is still to be tried for the build,
 * and with the path of a cleaned copy of the whole output, #1056), and null
 * for any other run.
 */
export async function holdBackNoVerdict(result, attemptRow, dbVerificationRowId, { assetEventId = null, hasNextScript = () => false, enabled = FEATURE_NO_VERDICT_RETRY, maxTries = OUTAGE_MAX_TRIES, alert = alertNoVerdict, tailOf = outputTail, saveCopy = saveFailedOutput } = {}) {
  if (!enabled || !result?.castFileName) {
    return null;
  }
  const { appId, platform, version, arch, type } = attemptRow;
  if (!result.failed) {
    const verdict = readComparisonResults(result.buildDirForThisVerification, arch, appId, version, type)?.verdict;
    if (PUBLISHABLE_VERDICTS.includes(verdict) || RECORDED_ONLY_VERDICTS.includes(verdict)) {
      return null;
    }
  }

  const jobInfo = `appId=${appId} version=${version} platform=${platform} arch=${arch || 'n/a'} type=${type || 'n/a'} rowId=${dbVerificationRowId}`;
  const ran = `exit code ${result.exitCode ?? 'unknown'} after ${result.durationSeconds ?? '?'} s`;
  const tries = getRetryTries(attemptRow).tries + 1;
  if (tries < maxTries) {
    updateVerificationRow(dbVerificationRowId, { endResult: 'no_verdict' });
    appLog.info(`[NO_VERDICT_RETRY] ${jobInfo}: no verdict (${ran}), try ${tries} of ${maxTries}; row set to no_verdict, next try in ${OUTAGE_RETRY_HOURS} h`);
    verificationsLog.info(`--- ${appId} ${version} | No verdict (${ran}), try ${tries} of ${maxTries}; next try in ${OUTAGE_RETRY_HOURS} h`);
    return 'retry';
  }
  // The alert says ABS gave up on the build. That is only true once no other
  // script is left: the caller marks this row as error, which tries the next.
  if (hasNextScript()) {
    appLog.warn(`[NO_VERDICT_RETRY] ${jobInfo}: no verdict (${ran}), try ${tries} of ${maxTries}; this script is given up, the next one is tried, no alert yet`);
    verificationsLog.info(`--- ${appId} ${version} | No verdict (${ran}) in ${tries} tries; script given up, next script is tried`);
    return 'gave-up';
  }
  appLog.warn(`[NO_VERDICT_RETRY] ${jobInfo}: no verdict (${ran}), try ${tries} of ${maxTries}; giving up`);
  verificationsLog.info(`--- ${appId} ${version} | No verdict (${ran}) in ${tries} tries; given up, nothing published`);
  // Only the redacted tail and the cleaned copy leave this function, and only
  // to the alert.
  const output = readCastOutput(result.castFileName);
  const { tail, note } = tailOf(output);
  let copy = {};
  try {
    copy = saveCopy(output, { appId, version, rowId: dbVerificationRowId }) ?? {};
  } catch {
    copy = { note: 'writing it failed' };
  }
  await alert(initDb(), {
    appId,
    version,
    platform,
    arch,
    type,
    assetKey: attemptRow.assetKey,
    assetEventId,
    tries,
    exitCode: result.exitCode ?? null,
    durationSeconds: result.durationSeconds ?? null,
    buildScriptEventId: attemptRow.buildScriptEventId || null,
    tail,
    tailNote: note ?? null,
    copyPath: copy.path ?? null,
    copyNote: copy.path ? null : (copy.note ?? null)
  });
  return 'gave-up';
}

async function runJobWithPreparation({
  verification,
  appId,
  buildUser,
  platform,
  newWalletVersion,
  architecture,
  type,
  fileEventIdsForSHFiles,
  fileHash,
  assetHashes,
  assetKey,
  verificationHash,
  jobType,
  asset,
  buildShFileEvent,
  downloadedFileName,
  outputFileName,
  prepareLaunch,
  timeoutMs
}) {
  const claimedWalletVersion = newWalletVersion;
  const safeVersion = sanitizeFilesystemSegment(newWalletVersion);
  // An asset's folder is named after its whole file set: two Play split sets
  // share base.apk, and in one folder the second build would empty it before
  // the first result is read (#1040). For a single file the key is its hash.
  const buildDirForThisVerification = jobType === 'asset'
    ? path.join(BUILD_DIR_PREFIX, appId + '_' + (assetKey || fileHash) + '_' + safeVersion + (architecture ? '_' + architecture : '') + (type ? '_' + type : ''))
    : path.join(BUILD_DIR_PREFIX, appId + '_' + safeVersion + (architecture ? '_' + architecture : '') + (type ? '_' + type : ''));

  createCompilationDirectory(buildDirForThisVerification);
  // Closed to the build users until ABS has written the assets and the script:
  // a leftover of an earlier build could otherwise plant a link under one of
  // those names, and ABS would write through it into its own files.
  if (buildUser) {
    lockBuildDir(buildDirForThisVerification);
  } else {
    prepareBuildDirForAbs(buildDirForThisVerification);
  }

  let binaryFilePath = null;
  if (jobType === 'asset') {
    appLog.debug(`     - downloading asset file(s) from Blossom into ${buildDirForThisVerification}`);
    const downloadResult = await downloadAssetFilesToDir(asset, buildDirForThisVerification);
    if (!downloadResult.success) {
      throw new Error(`File not found in Blossom (${downloadResult.error})`);
    }
    binaryFilePath = downloadResult.primaryPath;
    const assetFileCount = getAssetFileEntries(asset).length;
    const binaryArgKind = assetFileCount > 1 ? 'directory' : 'file';
    appLog.debug(`     - saved ${assetFileCount} file(s); --binary ${binaryArgKind} path ${binaryFilePath}`);

    if (
      platform === 'android' &&
      binaryFilePath.toLowerCase().endsWith('.zip')
    ) {
      const hasBaseApk = await zipContainsBaseApk(binaryFilePath);
      if (!hasBaseApk) {
        appLog.warn(
          `     - base.apk not found inside ${binaryFilePath}. Cannot run Android verification from this asset; skipping job.`
        );
        return null;
      }
    }
  }

  let effectiveVersion = claimedWalletVersion;
  if (platform === 'android' && binaryFilePath) {
    const apkVersion = await resolveAndroidWalletVersion({
      binaryPath: binaryFilePath,
      claimedVersion: claimedWalletVersion,
    });
    if (apkVersion) {
      effectiveVersion = apkVersion;
    }
  }

  const scriptWithPath = jobType === 'asset'
    ? path.join(buildDirForThisVerification, `${appId}_${fileHash}_script.sh`)
    : path.join(buildDirForThisVerification, outputFileName);

  appLog.debug(`     - saving script to ${scriptWithPath}`);
  saveScriptFromEventMakeExecutable(buildShFileEvent, scriptWithPath);
  let scriptToRun = scriptWithPath;
  if (buildUser) {
    prepareBuildDirForUser(buildDirForThisVerification, buildUser);
  }

  // An iOS job runs ABS's own driver on the store copy; the script saved above
  // is what the driver sends to the Mac.
  if (prepareLaunch) {
    scriptToRun = (await prepareLaunch({ buildDir: buildDirForThisVerification, scriptWithPath })).script;
  }

  // The stop signal may have come while the files were fetched. A script
  // started now would not get that signal any more, and ABS would wait for it
  // until systemd kills both (#1041). The caller marks the row interrupted.
  if (isShutdownRequested()) {
    appLog.info(`[QUEUE_INFO] Shutdown requested; not starting the script in ${buildDirForThisVerification}. The next start retries the build.`);
    return null;
  }

  const result = await startCompilationJob(buildDirForThisVerification, scriptToRun, effectiveVersion, architecture, type, binaryFilePath, platform, appId, { buildUser, timeoutMs });
  return {
    ...result,
    binaryFilePath,
    newWalletVersion: effectiveVersion,
    claimedWalletVersion,
  };
}

// sha256 of the official binaries a release build compared against. Scripts
// that build a new release download those binaries themselves, so only they
// can report them. Anything that is not a sha256 hex string is ignored.
function readReportedHashes(value) {
  const values = Array.isArray(value) ? value : (value == null ? [] : [value]);
  const hashes = values
    .map(hash => String(hash).trim().toLowerCase())
    .filter(hash => /^[0-9a-f]{64}$/.test(hash));
  return [...new Set(hashes)];
}

// What a cast printed to the terminal, without colour codes. Empty when the
// cast cannot be read.
export function readCastOutput(castFileName) {
  let castContent;
  try {
    castContent = readBuildFileSync(path.dirname(castFileName), castFileName, { encoding: 'utf8' });
  } catch {
    return '';
  }
  let output = '';
  for (const line of castContent.split('\n')) {
    try {
      const frame = JSON.parse(line);
      if (Array.isArray(frame) && frame[1] === 'o' && typeof frame[2] === 'string') {
        output += frame[2];
      }
    } catch {
      // header or partial line
    }
  }
  return output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

// sha256 of the official binary from the "appHash:" line of the results
// block, for scripts that do not write hashes to COMPARISON_RESULTS.yaml.
// The block is printed to the terminal, so it is read back from the cast.
// The last one printed wins.
export function readCastAppHashes(castFileName) {
  const plain = readCastOutput(castFileName);
  const matches = [...plain.matchAll(/^\s*appHash:\s+([0-9a-fA-F]{64})\s*$/gm)];
  return matches.length ? [matches[matches.length - 1][1].toLowerCase()] : [];
}

export function readComparisonResults(buildDirForThisVerification, architecture, appId, newWalletVersion, type) {
  const yamlFilePath = findFileRecursively(buildDirForThisVerification, 'COMPARISON_RESULTS.yaml');
  if (yamlFilePath) {
    try {
      const yamlContent = readBuildFileSync(buildDirForThisVerification, yamlFilePath, { encoding: 'utf8', maxBytes: 1024 * 1024 });
      const data = yaml.load(yamlContent);

      appLog.info(`COMPARISON_RESULTS.yaml content: ${JSON.stringify(data)}`);

      return {
        // Workaround for old scripts that don't have a verdict field yet
        verdict: data?.verdict ?? data?.results?.[0]?.status ?? null,
        scriptVersion: data?.script_version ?? null,
        notes: data?.notes ?? null,
        hashes: readReportedHashes(data?.hashes)
      };

    } catch (error) {
      appLog.error(`Error reading COMPARISON_RESULTS.yaml: ${error}`);
      verificationsLog.info(`--- ${appId} ${newWalletVersion} | Error reading COMPARISON_RESULTS.yaml: ${architecture ? architecture : ''} ${type ? type : ''} ${JSON.stringify(error)}`);
      return null;
    }
  }
}

// Scripts that run ws-buildlock.sh leave build-lock/build-lock.json in the build
// dir (scripts/rb/README.md). Only that path counts: the cloned source tree can
// hold its own file of that name. Most scripts don't write one yet, so a missing
// file is not an error, and a failed upload only costs the lock, not the
// verification.
export async function uploadBuildLock(buildDirForThisVerification, upload = uploadBlobToBlossomServer) {
  const buildLockPath = findFileRecursively(buildDirForThisVerification, 'build-lock.json', 'build-lock');
  if (!buildLockPath) {
    return null;
  }
  try {
    const content = readBuildFileSync(buildDirForThisVerification, buildLockPath, { maxBytes: 16 * 1024 * 1024 });
    const file = new File([content], 'build-lock.json', { type: 'application/json' });
    return { name: 'build-lock.json', hash: await upload(file) };
  } catch (error) {
    appLog.error(`Error uploading ${buildLockPath} to Blossom: ${error}`);
    return null;
  }
}

// How long after the kill at the time limit ABS waits for the recorder to
// exit before it gives up on it and ends the job anyway.
const STOPPED_BUILD_EXIT_WAIT_MS = 5 * 60 * 1000;

// With buildUser, the script runs as that user (see build-users.mjs). The
// caller must hold that user in the gate; the queue's addJob does.
// A script that outlasts timeoutMs is stopped with everything it started
// (stop-build.mjs), and the job ends with an error only once it is gone (#1050).
export async function startCompilationJob(buildDirForThisVerification, script, newWalletVersion, architecture, type, binaryFilePath = null, platform, appId = null, { buildUser = null, castDir = CAST_DIR, timeoutMs = QUEUE_TIMEOUT_HOURS * 60 * 60 * 1000, exitWaitMs = STOPPED_BUILD_EXIT_WAIT_MS } = {}) {
  const jobInfo = `appId=${appId ?? 'n/a'} version=${newWalletVersion} platform=${platform} arch=${architecture ?? 'n/a'} type=${type ?? 'n/a'}${buildUser ? ` user=${buildUser}` : ''}`;

  // The cast goes where the script cannot write, so it cannot be swapped for a
  // link to a file only ABS can read, which ABS would then upload.
  const castDirForThisBuild = path.join(castDir, path.basename(buildDirForThisVerification));
  fs.mkdirSync(castDirForThisBuild, { recursive: true, mode: 0o700 });
  fs.chmodSync(castDir, 0o700);
  fs.chmodSync(castDirForThisBuild, 0o700);
  let castFileName = path.join(castDirForThisBuild, path.basename(script).replace(/\.sh$/, ''));
  castFileName += `${architecture ? `_${architecture}` : ''}${type ? `_${type}` : ''}.cast`;

  return new Promise((resolve, reject) => {
    const jobMark = randomUUID();
    let child = null;
    let timedOut = false;
    // Settles once the processes are killed and the containers removed.
    let stopping = null;
    let exitWaitId = null;
    const limit = timeoutMs >= 60 * 60 * 1000 ? `${timeoutMs / (60 * 60 * 1000)}h` : `${timeoutMs / 1000}s`;
    // The cast holds the output up to the stop, for the alert only (#1056).
    const timeoutError = () => Object.assign(new Error(`Build stopped at the time limit of ${limit}`), { code: null, signal: 'SIGKILL', timedOut: true, castFileName });
    const timeoutId = setTimeout(() => {
      timedOut = true;
      appLog.warn(`[QUEUE_INFO] Job timeout after ${limit} - stopping the build. ${jobInfo} Script: ${script}`);
      stopping = stopBuild(child?.pid, jobMark).catch(error => {
        appLog.error(`[QUEUE_INFO] Stopping the build failed. ${jobInfo} error=${error?.message ?? error}`);
      });
      void stopping.then(() => {
        exitWaitId = setTimeout(() => {
          appLog.error(`[QUEUE_INFO] Recorder still running ${Math.round(exitWaitMs / 1000)} s after the kill; ending the job without it. ${jobInfo} pid=${child?.pid ?? 'n/a'}`);
          done(timeoutError());
        }, exitWaitMs);
      });
    }, timeoutMs);

    let debugTimeoutId = null;
    if (QUEUE_DEBUG_TIMEOUT_MINUTES > 0) {
      const debugMs = QUEUE_DEBUG_TIMEOUT_MINUTES * 60 * 1000;
      debugTimeoutId = setTimeout(() => {
        appLog.warn(`[QUEUE_INFO]  Job still running after ${QUEUE_DEBUG_TIMEOUT_MINUTES} min without Promise resolution - process may have finished without exec callback, or process may be hung. ${jobInfo} Script: ${script}`);
      }, debugMs);
    }

    let settled = false;
    const done = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      clearTimeout(exitWaitId);
      if (debugTimeoutId) clearTimeout(debugTimeoutId);
      if (err) {
        appLog.error(`Error recording and executing script: ${err}`);
        reject(err);
      } else {
        appLog.info(`Script recorded and executed successfully: ${result.castFileName}`);
        resolve(result);
      }
    };

    // Build the script invocation as an argv list. Each value is later quoted
    // for the inner shell that asciinema spawns for -c, so we never rely on
    // ad-hoc regex escaping.
    const scriptArgv = [];
    if (platform !== 'android') {
      scriptArgv.push('--version', newWalletVersion);
    }
    if (binaryFilePath) {
      scriptArgv.push('--binary', binaryFilePath);
    }
    if (architecture) {
      scriptArgv.push('--arch', architecture);
    }
    if (type) {
      scriptArgv.push('--type', type);
    }

    // Human-readable form used both in logs and in the verification content.
    // Not passed to any shell, so plain join is fine.
    const finalScriptExecutionCommand = [script, ...scriptArgv].join(' ');

    const env = buildScriptExecutionEnv({ appId });
    env[JOB_MARK_ENV] = jobMark;
    const quotedScriptInvocation = [script, ...scriptArgv].map(shQuote).join(' ');
    const scriptCommand = buildUser
      ? buildUserCommand({
        user: buildUser,
        buildDir: buildDirForThisVerification,
        scriptInvocation: quotedScriptInvocation,
        envPath: env.PATH,
        passEnv: ['GITHUB_TOKEN', 'NIX_SSL_CERT_FILE'].filter(name => name in env),
      })
      : quotedScriptInvocation;
    // Inner command runs under asciinema's spawned shell ($SHELL -c ...).
    // We rely on that shell to expand $? and $scriptrc; with spawn(argv) there
    // is no outer shell that would re-interpret these.
    const asciinemaInnerCommand =
      `sleep 2; ${scriptCommand} ; scriptrc=$? ; echo scriptrc=$scriptrc ; sleep 5 ; exit $scriptrc`;

    appLog.info(
      `Recording and executing: ` +
      `asciinema rec --overwrite -c <command> ${castFileName}`
    );
    appLog.debug(`asciinema inner command: ${asciinemaInnerCommand}`);

    // The docker shim labels the script's containers with jobMark. A build
    // user's containers need no label: its reset removes them all.
    const recorderEnv = !buildUser && findRealDocker(env.PATH)
      ? { ...env, PATH: `${SHIM_DIR}:${env.PATH}` }
      : env;
    const startedAt = Date.now();
    child = spawn(
      'asciinema',
      ['rec', '--overwrite', '-c', asciinemaInnerCommand, castFileName],
      {
        cwd: buildDirForThisVerification,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: recorderEnv
      }
    );

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout?.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr?.on('data', chunk => stderrChunks.push(chunk));

    child.on('close', (code, signal) => {
      // What the run printed reaches the log and error messages only with
      // secrets redacted (output-tail.mjs), or not at all.
      const forLog = text => (text ? (redactedOutput(text) ?? '[not shown: redaction failed]') : '');
      const stdoutStr = forLog(Buffer.concat(stdoutChunks).toString('utf8'));
      const stderrStr = forLog(Buffer.concat(stderrChunks).toString('utf8'));
      let recordedScriptExitCode = null;
      try {
        if (castFileName && fs.existsSync(castFileName)) {
          const castContent = readBuildFileSync(castDirForThisBuild, castFileName, { encoding: 'utf8' });
          const scriptRcMatches = [...castContent.matchAll(/scriptrc=(\d+)/g)];
          if (scriptRcMatches.length > 0) {
            const lastMatch = scriptRcMatches[scriptRcMatches.length - 1];
            recordedScriptExitCode = Number.parseInt(lastMatch[1], 10);
          }
        }
      } catch (castReadError) {
        appLog.warn(`[QUEUE_INFO] Could not read cast file to infer script exit code. ${jobInfo} castFile=${castFileName} error=${castReadError?.message ?? castReadError}`);
      }
      appLog.info(
        `[QUEUE_INFO] child close event. ${jobInfo} pid=${child.pid ?? 'n/a'} code=${code} signal=${signal ?? 'none'} ` +
        `stdoutBytes=${stdoutStr.length} stderrBytes=${stderrStr.length} recordedScriptExitCode=${recordedScriptExitCode ?? 'n/a'}`
      );
      if (stdoutStr) {
        appLog.debug(`[QUEUE_INFO] child close stdout (first 500 chars). ${jobInfo} -> ${stdoutStr.slice(0, 500)}`);
      }
      if (stderrStr) {
        appLog.warn(`[QUEUE_INFO] child close stderr (first 500 chars). ${jobInfo} -> ${stderrStr.slice(0, 500)}`);
      }
      // For the no-verdict alert (holdBackNoVerdict).
      const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
      const compilationResult = {
        castFileName: castFileName,
        finalScriptExecutionCommand: finalScriptExecutionCommand,
        buildDirForThisVerification: buildDirForThisVerification,
        exitCode: recordedScriptExitCode ?? code,
        durationSeconds
      };
      const scriptFailed = (recordedScriptExitCode !== null && recordedScriptExitCode !== 0) || code !== 0;
      // Scripts commonly exit non-zero after writing verdict ftbfs (or
      // not_reproducible). That verdict is the result of the job and must be
      // published, not treated as a server-side error.
      const writtenVerdict = !signal && scriptFailed
        ? readComparisonResults(buildDirForThisVerification, architecture, appId, newWalletVersion, type)?.verdict
        : null;
      if (timedOut) {
        // The recorder dies first; its containers may still be going.
        void stopping.then(() => done(timeoutError(), null));
      } else if (signal) {
        done(Object.assign(new Error(`Process killed: ${signal}`), { code: null, signal }), null);
      } else if (PUBLISHABLE_VERDICTS.includes(writtenVerdict)) {
        appLog.info(
          `[QUEUE_INFO] Script exited with code ${recordedScriptExitCode ?? code} but wrote verdict ${writtenVerdict}; publishing it. ${jobInfo}`
        );
        done(null, compilationResult);
      } else if (recordedScriptExitCode !== null && recordedScriptExitCode !== 0) {
        done(
          Object.assign(
            new Error(`Recorded script exited with code ${recordedScriptExitCode}${stderrStr ? `: ${stderrStr.slice(0, 200)}` : ''}`),
            { code: recordedScriptExitCode, signal: null, castFileName, durationSeconds }
          ),
          null
        );
      } else if (code !== 0) {
        done(Object.assign(new Error(`Process exited with code ${code}${stderrStr ? `: ${stderrStr.slice(0, 200)}` : ''}`), { code, signal: null, castFileName, durationSeconds }), null);
      } else {
        done(null, compilationResult);
      }
    });
    child.on('error', err => {
      appLog.error(`[QUEUE_INFO] child error event. ${jobInfo} pid=${child.pid ?? 'n/a'} message=${err?.message ?? err}`);
      done(err, null);
    });
  });
}

/**
 * Waits between the tries of one recording upload; none in the tests.
 */
function castUploadWaitsMs() {
  return process.env.BUILD_SERVER_TEST === '1' ? [0, 0] : CAST_UPLOAD_RETRY_WAITS_SECONDS.map(seconds => seconds * 1000);
}

/**
 * Upload `castFile` to Blossom, trying again after each of `waitsMs` (#1053).
 * A shutdown ends the waiting: no try is made after it. Resolves to the
 * file's hash, or throws the last error with `tries` set to the failed tries.
 */
export async function uploadCastWithRetry(castFile, { upload = uploadBlobToBlossomServer, waitsMs = castUploadWaitsMs(), stopping = isShutdownRequested } = {}) {
  let lastError = null;
  let tries = 0;
  for (let i = 0; i <= waitsMs.length; i++) {
    if (i > 0) {
      const until = Date.now() + waitsMs[i - 1];
      while (!stopping() && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, until - Date.now())));
      }
      if (stopping()) {
        break;
      }
    }
    try {
      return await upload(castFile);
    } catch (error) {
      lastError = error;
      tries += 1;
      appLog.warn(`[CAST_UPLOAD] ${castFile.name}: upload ${tries} of ${waitsMs.length + 1} failed: ${error?.message ?? error}`);
    }
  }
  throw Object.assign(lastError ?? new Error('upload not tried: shutting down'), { tries });
}

export async function createVerificationAfterCompilation(returnParamsFromCompilationJob, verification, newWalletVersion, appId, platform, architecture, type, fileEventIdsForSHFiles, hashes, dbVerificationRowId = null, { uploadWaitsMs = castUploadWaitsMs(), upload = uploadBlobToBlossomServer, keptVerdict = null, alertFile = null, createEvent = createVerification } = {}) {
  const {castFileName, finalScriptExecutionCommand, buildDirForThisVerification} = returnParamsFromCompilationJob;

  requireNostrPool();

  const comparisonResults = readComparisonResults(buildDirForThisVerification, architecture, appId, newWalletVersion, type);
  if (!comparisonResults || !comparisonResults.verdict) {
    appLog.error(`COMPARISON_RESULTS.yaml not found, or error found reading it in ${buildDirForThisVerification}`);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | file COMPARISON_RESULTS.yaml not found in ${buildDirForThisVerification}`);
    return;
  }

  const { verdict, scriptVersion, notes } = comparisonResults;
  // A kept result (#1053) waits in a build folder that later builds of the
  // same build user can write to. It is published only with the verdict the
  // build left; with another one nothing is published.
  if (keptVerdict !== null && verdict !== keptVerdict) {
    appLog.error(`Not publishing the kept result of ${appId} ${newWalletVersion}: its build folder now says ${PUBLISHABLE_VERDICTS.includes(verdict) ? verdict : 'another verdict'}, the build left ${keptVerdict}`);
    return { changed: true };
  }
  // Release builds have no registered binary; publish what the script
  // compared against instead.
  if (!hashes?.length) {
    hashes = comparisonResults.hashes ?? [];
  }
  if (!hashes.length) {
    hashes = readCastAppHashes(castFileName);
  }
  // The website files verifications under binary hashes, so one without a
  // hash is shown nowhere.
  if (!hashes.length) {
    appLog.error(`No binary hash for appId=${appId}, version=${newWalletVersion}, architecture=${architecture}, type=${type}; not publishing ${verdict}`);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | No binary hash for ${architecture ? architecture : ''} ${type ? type : ''} ${verdict}; not published`);
    if (dbVerificationRowId !== null) {
      updateVerificationRow(dbVerificationRowId, { endResult: 'error' });
    }
    return { notPublished: unpublishedReason(verdict, 'no hash', castFileName) };
  }

  if (!PUBLISHABLE_VERDICTS.includes(verdict)) {
    appLog.error(`________________________________ Verdict ${verdict} is not in the list of allowed verdicts for appId=${appId}, version=${newWalletVersion}, architecture=${architecture}, type=${type}`);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | Verdict ${verdict} is not in the list of allowed verdicts`);
    return null;
  }

  // Upload the asciicast file to Blossom server
  let castFileContent;
  try {
    castFileContent = readBuildFileSync(path.dirname(castFileName), castFileName, { encoding: 'utf8' });
  } catch (error) {
    appLog.error(`Not publishing ${appId} ${newWalletVersion}: cannot read its cast: ${error.message}`);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | Cannot read the cast file: ${architecture ? architecture : ''} ${type ? type : ''} ${error.message}`);
    if (dbVerificationRowId !== null) {
      updateVerificationRow(dbVerificationRowId, { endResult: 'error' });
    }
    return { notPublished: unpublishedReason(verdict, error) };
  }
  const castFile = new File([castFileContent], path.basename(castFileName), { type: 'application/x-asciicast' });
  let castFileHash = null;
  try {
    castFileHash = await uploadCastWithRetry(castFile, { upload, waitsMs: uploadWaitsMs });
  } catch (error) {
    appLog.error(`************* Error uploading cast file to Blossom: ${error} *************\n`);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | Error uploading cast file to Blossom: ${architecture ? architecture : ''} ${type ? type : ''} ${JSON.stringify(error)}`);
    if (dbVerificationRowId === null) {
      return;
    }
    // The result is finished and stays usable: keep it, not rebuild it (#1053).
    const row = getVerificationRow(dbVerificationRowId);
    recordPendingUpload(initDb(), {
      rowId: dbVerificationRowId,
      appId,
      version: newWalletVersion,
      platform,
      arch: architecture ?? '',
      type: type ?? '',
      verdict,
      assetKey: row?.assetKey ?? '',
      buildScriptEventId: row?.buildScriptEventId || null,
      publishArgs: JSON.stringify({ result: returnParamsFromCompilationJob, verification, version: newWalletVersion, appId, platform, architecture, type, fileEventIdsForSHFiles, hashes, alertFile }),
      tries: Math.max(1, error?.tries ?? 1)
    });
    updateVerificationRow(dbVerificationRowId, { endResult: 'upload_pending' });
    appLog.info(`[QUEUE_INFO] Recording upload failed; result kept until an upload works: rowId=${dbVerificationRowId}, endResult=upload_pending`);
    return { uploadPending: true };
  }

  const buildLockFile = await uploadBuildLock(buildDirForThisVerification);

  let description = 'Automatic verification by WalletScrutiny Build Server';
  if (architecture) {
    description += ` ${architecture}`;
  }
  if (type) {
    if (architecture) {
      description += ' /';
    }
    description += ` ${type}`;
  }

  const claimedWalletVersion = returnParamsFromCompilationJob.claimedWalletVersion;
  const content = buildVerificationContent({
    verdict,
    platform,
    version: newWalletVersion,
    architecture,
    type,
    hashes,
    basedOnId: verification.id,
    basedOnPubkey: verification.pubkey,
    scriptVersion,
    notes,
    command: finalScriptExecutionCommand,
    buildDir: buildDirForThisVerification,
    versionOverrideNote: describeVersionOverride(claimedWalletVersion, newWalletVersion)
  });

  const formData = {
    // Changed values
    basedOn: verification.id + ':' + verification.pubkey,
    version: newWalletVersion,
    status: verdict,
    hashes: Array.isArray(hashes) && hashes.length > 0 ? hashes : [],
    description: description,
    content: content,
    outputFiles: [{name: path.basename(castFileName), hash: castFileHash}, ...(buildLockFile ? [buildLockFile] : [])],
    reusedFileIds: fileEventIdsForSHFiles,
    isDraft: false,
    // Original verification values
    appId: appId,
    platform: platform,
    architecture,
    type
  };

  let verificationEventId = null;
  try {
    if (dbVerificationRowId !== null) {
      updateVerificationRow(dbVerificationRowId, { endResult: verdict });
      appLog.info(`[QUEUE_INFO] Updated verification row before creating Nostr event: rowId=${dbVerificationRowId}, endResult=${verdict}`);
    }

    verificationEventId = await createEvent(formData);

    verificationsLog.info(`+++ ${appId} ${newWalletVersion} | Verification created: ${architecture ? architecture : ''} ${type ? type : ''} ${verdict} ${hashes.join(',')} - verificationEventId: ${verificationEventId}`);

    await alertIfRegression(initDb(), {
      scriptVerification: verification,
      file: alertFile,
      hashes,
      appId,
      version: newWalletVersion,
      platform,
      verdict,
      verificationEventId,
      buildScriptEventId: fileEventIdsForSHFiles?.[0] ?? null
    });

    if (buildDirForThisVerification && fs.existsSync(buildDirForThisVerification) && verdict === 'reproducible') {
      removeDirectoryRecursive(buildDirForThisVerification);
      appLog.info(`Deleted build directory: ${buildDirForThisVerification}`);
    }
  } catch (error) {
    appLog.error(`Error creating verification for ${appId}:`, error);
    verificationsLog.info(`--- ${appId} ${newWalletVersion} | Error creating verification: ${architecture ? architecture : ''} ${type ? type : ''} ${verdict} ${hashes.join(',')}`);
    // No relay took the verification. retryPendingUploads keeps a kept result
    // then; an error after the event went out is not a failed publish.
    if (verificationEventId === null) {
      return { publishFailed: true };
    }
  }
}

/**
 * Publish the results whose recording upload failed before (#1053): one
 * upload try each, from the result ABS kept, so nothing is rebuilt. A result
 * whose verification no relay takes stays kept as well. One whose verdict in
 * the build folder is no longer the one the build left is not published and
 * is built again. A result
 * that cannot be published any more (its build folder or recording is gone,
 * its row was removed or changed) leaves the list; one whose row is still
 * 'upload_pending' but can no longer be used becomes 'error' and is alerted
 * as [no usable result]. Then alerts the uploads that keep failing. Called
 * once per round, with the Nostr pool connected. Never throws.
 */
export async function retryPendingUploads(db = initDb(), {
  publish = createVerificationAfterCompilation,
  alertFailed = alertFailedBuild,
  alertPending = alertPendingUploads,
  alertPublished = alertUploadPublished,
  stopping = isShutdownRequested,
  now = Date.now
} = {}) {
  let pending = [];
  try {
    ensurePendingUploadsTable(db);
    pending = db.prepare('SELECT * FROM pending_uploads ORDER BY rowId').all();
  } catch (error) {
    appLog.error(`[CAST_UPLOAD] pending uploads not read: ${error?.message ?? error}`);
    return;
  }
  const drop = rowId => db.prepare('DELETE FROM pending_uploads WHERE rowId = ?').run(rowId);
  for (const p of pending) {
    if (stopping()) {
      return;
    }
    try {
      const row = getVerificationRow(p.rowId);
      if (row?.endResult !== 'upload_pending') {
        drop(p.rowId);
        appLog.info(`[CAST_UPLOAD] rowId=${p.rowId}: no longer waiting for its upload (row ${row ? `is ${row.endResult}` : 'removed'}); dropped`);
        continue;
      }
      // A newer run of the same build (a force rebuild) reuses its build folder.
      const newer = initDb().prepare(`
        SELECT 1 FROM verifications
        WHERE id > @id AND appId = @appId AND platform = @platform AND arch = @arch AND type = @type
          AND ((@assetKey = '' AND assetKey = '' AND version = @version) OR (@assetKey <> '' AND assetKey = @assetKey))
      `).get({ id: row.id, appId: row.appId, platform: row.platform, arch: row.arch, type: row.type, assetKey: row.assetKey, version: row.version });
      if (newer) {
        drop(p.rowId);
        updateVerificationRow(p.rowId, { endResult: 'interrupted' });
        appLog.info(`[CAST_UPLOAD] rowId=${p.rowId}: a newer run of the same build took its folder; dropped`);
        continue;
      }
      const a = JSON.parse(p.publishArgs);
      const outcome = await publish(a.result, a.verification, a.version, a.appId, a.platform, a.architecture, a.type, a.fileEventIdsForSHFiles, a.hashes, p.rowId, { uploadWaitsMs: [], keptVerdict: p.verdict, alertFile: a.alertFile ?? null });
      if (outcome?.uploadPending) {
        appLog.info(`[CAST_UPLOAD] rowId=${p.rowId}: upload failed again; tried again next round`);
        continue;
      }
      // The recording is uploaded, but no relay took the verification: the
      // result stays kept, and nothing says it is published.
      if (outcome?.publishFailed) {
        updateVerificationRow(p.rowId, { endResult: 'upload_pending' });
        appLog.warn(`[CAST_UPLOAD] rowId=${p.rowId}: recording uploaded, but no relay took the ${p.verdict} verification; tried again next round`);
        continue;
      }
      // The result file changed while it waited: nothing is published, and
      // the next round builds it again.
      if (outcome?.changed) {
        drop(p.rowId);
        updateVerificationRow(p.rowId, { endResult: 'interrupted' });
        appLog.error(`[CAST_UPLOAD] rowId=${p.rowId}: its kept result changed while it waited; not published, built again next round`);
        continue;
      }
      drop(p.rowId);
      const endResult = getVerificationRow(p.rowId)?.endResult;
      if (endResult === p.verdict) {
        appLog.info(`[CAST_UPLOAD] rowId=${p.rowId}: recording uploaded and ${p.verdict} published`);
        await alertPublished(p, { now });
        continue;
      }
      if (endResult !== 'error') {
        updateVerificationRow(p.rowId, { endResult: 'error' });
      }
      appLog.error(`[CAST_UPLOAD] rowId=${p.rowId}: its kept result can no longer be published; row is error now`);
      await alertFailed(db, {
        rowId: p.rowId,
        appId: p.appId,
        version: p.version,
        platform: p.platform,
        arch: p.arch,
        type: p.type,
        assetKey: p.assetKey,
        assetEventId: p.assetEventId,
        scripts: countErroredScripts(row),
        reason: outcome?.notPublished ?? `wrote ${p.verdict}, but its recording upload failed and the result it left can no longer be published`,
        buildScriptEventId: p.buildScriptEventId,
        readTail: () => failedBuildTail(a.result?.castFileName, { copyAs: { appId: p.appId, version: p.version, rowId: p.rowId } })
      });
    } catch (error) {
      appLog.error(`[CAST_UPLOAD] rowId=${p.rowId}: not retried: ${error?.message ?? error}`);
    }
  }
  await alertPending(db, { now });
}
