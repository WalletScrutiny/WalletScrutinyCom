#!/usr/bin/env node

import fs from 'fs';
import { disconnectNostr } from '../../src/nostr-client.mjs';
import {
  connectToNostr,
  getAllVerifications
} from './nostr-utils.mjs';
import { refreshApps } from './refresh_apps.mjs';
import { readPublicGithubToken } from './script-env.mjs';
import { appLog, verificationsLog } from './logger.mjs';
import {
  compareVersions,
  fetchAppInfo,
  findHighestVerificationInMajor,
  getFirstTagValue,
  groupVerificationsByAppIdAndSortByVersion,
  groupVerificationsByScriptPlatform,
  getFileAttachmentIDsForVerificationEvent,
  loadSecret,
  DEBUG,
  toLegacyPlatform,
  requestShutdown,
  isShutdownRequested
} from './utils.mjs';
import { verifyAssetsFromRegistry, processNewReleaseVerification, queue, stopStartingJobs, resultsHandled, retryPendingUploads } from './verifications.mjs';
import { closeDb, initDb, markStaleQueuedAttemptsAsInterrupted } from './ddbbUtils.mjs';
import { publishAlertProfile, relayIncompleteWatch, retryPendingRegressionAlerts } from './regression-alert.mjs';
import { createAssetWatcher, createWakeDebounce } from './asset-watch.mjs';
import { installClosedConnectionGuard } from './closed-connection-guard.mjs';
import {
  shouldProcessAppId,
  HOURS_BETWEEN_EXECUTIONS,
  ASSET_WATCH_DEBOUNCE_SECONDS,
  APPROVED_VERIFIERS_PUBKEY_HEX,
  WS_BOT_NOSTR_PUBKEY_HEX,
  BUILD_DIR_PREFIX,
  CAST_DIR,
  ASCIINEMA_CONFIG_DIR,
  FEATURE_REFRESH_APPS,
  FAILED_OUTPUT_KEEP_DAYS,
  runsAsBuildUsers,
  buildUserAppIdsProblem
} from './config/config.mjs';
import { BUILD_USERS, buildUserGate } from './build-users.mjs';
import { pruneFailedOutputs } from './failed-output.mjs';
import { runIosCycle } from './ios/ios.mjs';

async function mainProcess(wsBotNostrPrivateKey) {
  appLog.info('------- Starting mainProcess -------');

  try {
    await retryPendingRegressionAlerts(initDb());

    const appInfo = await fetchAppInfo();

    await connectToNostr(wsBotNostrPrivateKey);
    // Finished results whose recording upload failed: published without a rebuild (#1053).
    await retryPendingUploads(initDb());
    const { verifications: allVerificationsRaw, complete } = await getAllVerifications([WS_BOT_NOSTR_PUBKEY_HEX, ...APPROVED_VERIFIERS_PUBKEY_HEX]);
    if (!complete) {
      await relayIncompleteWatch.note(false);
      // With a part of the verifications, verified releases look unverified: they
      // would be rebuilt and alerted on. The next round asks again.
      appLog.warn('Verifications from the project relay are incomplete: skipping this round (GitLab #1037).');
      return;
    }

    const registered = await verifyAssetsFromRegistry(allVerificationsRaw, appInfo);

    // App Store apps (FEATURE_IOS in ios/config.mjs); its builds join the queue below.
    await runIosCycle(allVerificationsRaw);

    appLog.info('[QUEUE_INFO] Waiting for queue to drain...');
    await queue.onIdle();
    appLog.info('[QUEUE_INFO] Queue idle - all jobs completed.');

    if (isShutdownRequested()) {
      return;
    }

    if (!FEATURE_REFRESH_APPS) {
      // For now, we only reproduce assets from the Asset Registry (android, hardware, desktop).
      // The desktop/hardware refresh flow below is gated until it is fully validated.
      return;
    }

    // The refresh only reads public releases, so it gets the public-only
    // token, not the real one (#1049).
    const refreshResults = await refreshApps(readPublicGithubToken());
    appLog.info(`Refreshed ${refreshResults.total} apps (${Object.keys(refreshResults.desktop).length} desktop, ${Object.keys(refreshResults.hardware).length} hardware)`);

    const verificationsWithAttachments = [];
    const wsBotVerifications = [];

    for (const [, verificationEvents] of allVerificationsRaw) {
      for (const verification of verificationEvents) {
        const fileAttachmentIds = getFileAttachmentIDsForVerificationEvent(verification);
        if (fileAttachmentIds.length === 0) {
          continue;
        }

        if (!shouldProcessAppId(getFirstTagValue(verification, 'i'))) {
          continue;
        }

        if (verification.pubkey === WS_BOT_NOSTR_PUBKEY_HEX) {
          wsBotVerifications.push(verification);
          continue;
        }

        if (['hardware', 'desktop', 'linux', 'windows'].includes(getFirstTagValue(verification, 'platform'))) {
          verificationsWithAttachments.push(verification);
        }
      }
    }

    appLog.info(`=== Verifications with attachments ===`);
    appLog.info(`Total found: ${verificationsWithAttachments.length}`);

    if (verificationsWithAttachments.length === 0) {
      appLog.info('No verifications with attachments found.');
      return;
    }

    const verificationsByAppId = groupVerificationsByAppIdAndSortByVersion(verificationsWithAttachments);

    for (const [appId, verifications] of verificationsByAppId) {
      const fallbackVerification = verifications[0];
      let platform = getFirstTagValue(fallbackVerification.verification, 'platform');
      let legacyPlatform = toLegacyPlatform(platform);

      let walletInfo = null;
      if (legacyPlatform === 'desktop' && refreshResults.desktop[appId]) {
        walletInfo = refreshResults.desktop[appId];
      } else if (legacyPlatform === 'hardware' && refreshResults.hardware[appId]) {
        walletInfo = refreshResults.hardware[appId];
      } else {
        appLog.error(`Wallet ${appId} not found in refreshResults for platform ${legacyPlatform}`);
        verificationsLog.info(`--- ${appId} ${fallbackVerification.version} | Wallet not found in refreshResults for platform ${legacyPlatform}`);
        continue;
      }

      const latestWalletVersion = walletInfo.latestVersion;

      // One script per desktop OS: a Windows script must not get the Linux build.
      for (const platformVerifications of groupVerificationsByScriptPlatform(verifications)) {
        const scriptPlatform = getFirstTagValue(platformVerifications[0].verification, 'platform');
        const highestInMajor = findHighestVerificationInMajor(platformVerifications, latestWalletVersion);
        const verificationForScript = highestInMajor ?? platformVerifications[0];
        const verifiedVersionInMajor = highestInMajor?.version ?? null;

        const hasNewerVersion = verifiedVersionInMajor === null
          ? true
          : compareVersions(verifiedVersionInMajor, latestWalletVersion) > 0;

        if (hasNewerVersion) {
          const verifiedLabel = verifiedVersionInMajor ?? 'none in this major line';
          appLog.info(
            `Wallet ${appId} (${scriptPlatform}) has a newer version: ${verifiedLabel} (latest verification in major line) ==> ${latestWalletVersion} (latest version in wallet repo)`
          );
          await processNewReleaseVerification(
            verificationForScript.verification,
            latestWalletVersion,
            appInfo,
            wsBotVerifications,
            { verifications: allVerificationsRaw, registered }
          );
        } else {
          appLog.info(
            `There is no newer version of ${appId} (${scriptPlatform}): ${verifiedVersionInMajor} (latest verification in major line) ==> ${latestWalletVersion} (latest version in wallet repo). Skipping...`
          );
        }
      }
    }

  } catch (error) {
    appLog.error('Error during process:', error);
    throw error;
  }
}

const listProblem = runsAsBuildUsers() ? buildUserAppIdsProblem() : null;
if (listProblem) {
  appLog.error(`Refusing to start: ${listProblem}`);
  process.exit(1);
}

let wsBotNostrPrivateKey;

try {
  wsBotNostrPrivateKey = loadSecret({ name: 'WS_BOT_PK', fileEnv: 'WS_BOT_PK_FILE', argName: 'wsBotNostrPrivateKey' });
} catch (error) {
  appLog.error('Error loading required secrets:', error);
  process.exit(1);
}

if (DEBUG) {
  appLog.info('======= DEBUG MODE ENABLED =======');
}

appLog.info('======= Starting Build Server App =======');

fs.mkdirSync(BUILD_DIR_PREFIX, { recursive: true });
for (const dir of [CAST_DIR, ASCIINEMA_CONFIG_DIR]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}
// Copies of failed builds' output older than FAILED_OUTPUT_KEEP_DAYS (#1056).
const prunedOutputs = pruneFailedOutputs();
if (prunedOutputs) {
  appLog.info(`[FAILED_OUTPUT] Deleted ${prunedOutputs} copies of failed build output older than ${FAILED_OUTPUT_KEEP_DAYS} days`);
}

// Nothing runs yet, so clear what the build users left behind before this
// start (a crash, a restart mid-build).
if (runsAsBuildUsers()) {
  await Promise.all(BUILD_USERS.map(user => buildUserGate.resetIfIdle(user)));
}

// Gives the alert account a name in Buzz; any failure is only logged.
await publishAlertProfile();

const staleQueuedAttempts = markStaleQueuedAttemptsAsInterrupted();
if (staleQueuedAttempts > 0) {
  appLog.warn(`[QUEUE_INFO] ${staleQueuedAttempts} verification row(s) were still 'queued' from a previous run; marked as 'interrupted' so they can be retried.`);
}

let interruptSleep = null;
let mainProcessRunning = null;
let shutdownPromise = null;
let assetWatcher = null;

// Asset Registry wake-up: the subscription in asset-watch.mjs requests a wake
// for every new registration. The debounce coalesces the several events of a
// bundle registration; `reset()` runs at the start of every cycle, so anything
// registered after a cycle's scan started makes the loop skip the next sleep.
const wake = createWakeDebounce({
  delayMs: ASSET_WATCH_DEBOUNCE_SECONDS * 1000,
  onWake: () => {
    if (interruptSleep) {
      appLog.info('New asset registered; interrupting sleep to start the next cycle early.');
      interruptSleep();
    } else {
      appLog.info('New asset registered during a cycle; the next cycle will start as soon as this one finishes.');
    }
  },
});

async function gracefulShutdown(signal) {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    appLog.info(`Received ${signal}, shutting down gracefully...`);
    requestShutdown();
    stopStartingJobs();
    assetWatcher?.stop();
    wake.reset();
    interruptSleep?.();

    if (mainProcessRunning) {
      appLog.info('Waiting for current mainProcess cycle to finish...');
      await mainProcessRunning;
    }

    appLog.info('[QUEUE_INFO] Waiting for queue to drain before exit...');
    await queue.onIdle();
    // A build that ended just before the signal may still be publishing.
    await resultsHandled();

    closeDb();

    try {
      await disconnectNostr();
    } catch (error) {
      appLog.warn('Error disconnecting from Nostr during shutdown:', error);
    }

    appLog.info('Shutdown complete.');
    process.exit(0);
  })();

  return shutdownPromise;
}

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });

async function sleepUntilNextCycle() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      interruptSleep = null;
      resolve();
    }, HOURS_BETWEEN_EXECUTIONS * 60 * 60 * 1000);
    interruptSleep = () => {
      clearTimeout(timer);
      interruptSleep = null;
      resolve();
    };
  });
}

// Before the first relay connection: see closed-connection-guard.mjs. The lost
// message may be an Asset Registry subscription, so have the watchdog send
// them again.
installClosedConnectionGuard({
  onIgnored: () => assetWatcher?.requestReopen('a send on a closed relay connection was ignored'),
});

try {
  await connectToNostr(wsBotNostrPrivateKey);
  assetWatcher = createAssetWatcher({ onNewAsset: () => wake.request() });
} catch (error) {
  // Not fatal: the scheduled scan still runs without the early wake-up.
  appLog.error('Could not start the Asset Registry watch; relying on the scheduled scan only:', error);
}

while (!isShutdownRequested()) {
  // Anything registered from here on is not guaranteed to be seen by this
  // cycle's scan, so it must trigger another cycle.
  wake.reset();

  try {
    const run = mainProcess(wsBotNostrPrivateKey);
    mainProcessRunning = run;
    await run;
  } catch (error) {
    appLog.error('Error during execution:', error);
  } finally {
    mainProcessRunning = null;
  }

  if (isShutdownRequested()) {
    break;
  }

  if (wake.requested) {
    appLog.info('======= New asset registered during the last cycle; starting the next execution now =======\n');
    continue;
  }

  appLog.info(`======= Waiting ${HOURS_BETWEEN_EXECUTIONS} hours until next execution (or until a new asset is registered)... =======\n`);
  await sleepUntilNextCycle();
}

if (shutdownPromise) {
  await shutdownPromise;
}