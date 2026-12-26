import { spawnSync } from 'child_process';
import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { appLog } from './logger.mjs';
import { WS_BOT_NOSTR_PUBKEY_HEX, NEWEST_SCRIPT_ONLY_APP_IDS, BUILD_DIR, BUILD_DIR_DEBUG, shouldProcessAppId, shouldForceRebuild, SAFE_RMDIR_PATH, runsAsBuildUsers } from './config/config.mjs';
import { args, DEBUG, isDebugEnv } from './config/argv.mjs';
import { getEventsFromEventIds } from './nostr-utils.mjs';
import {
  getAssetFileEntries,
  getLegacyAssetLookupHash,
  isAssetBundleRegistrationKind,
  bundleHasFullVerification,
  getAssetBundleDedupKey,
} from './asset-utils.mjs';

const appInfoURL = 'https://walletscrutiny.com/api/buildServerInfo.json';
export const MAX_SCRIPTS_TO_TRY = 3;

export { args, DEBUG, isDebugEnv };

let shutdownRequested = false;

export function requestShutdown() {
  shutdownRequested = true;
}

export function isShutdownRequested() {
  return shutdownRequested;
}

/**
 * Load a secret from a file referenced by an env var, falling back to a CLI
 * argument for local development. Throws if neither source is provided.
 */
export function loadSecret({ name, fileEnv, argName }) {
  const filePath = process.env[fileEnv];
  if (filePath) {
    return fs.readFileSync(filePath, 'utf8').trim();
  }
  const argValue = args[argName];
  if (argValue) {
    console.warn(`Warning: Using ${name} from argv (dev only)`);
    return argValue;
  }
  throw new Error(`${name} not provided`);
}

// Platforms whose verifications are bucketed under the legacy "desktop" label
// used by Asset Registry consumers and the wallet config files.
const DESKTOP_PLATFORMS = new Set(['linux', 'windows', 'macos']);

/**
 * Map a raw platform tag (e.g. "linux", "windows", "macos", "android",
 * "hardware") to the legacy platform name used elsewhere in the pipeline.
 * Desktop OSes collapse to "desktop"; everything else passes through.
 */
export function toLegacyPlatform(platform) {
  return DESKTOP_PLATFORMS.has(platform) ? 'desktop' : platform;
}

/**
 * Platform of a release build, from the architecture being built
 * ("x86_64-linux", "x86_64-windows") rather than from the script's own tag.
 * Non-desktop platforms and architectures that name no OS pass through.
 */
export function platformForBuildArch(platform, architecture) {
  if (!DESKTOP_PLATFORMS.has(platform) || !architecture) {
    return platform;
  }
  const arch = String(architecture).toLowerCase();
  if (arch.includes('linux')) return 'linux';
  if (arch.includes('windows') || /\bwin(32|64)?\b/.test(arch)) return 'windows';
  if (arch.includes('macos') || arch.includes('darwin') || arch.includes('apple')) return 'macos';
  return platform;
}

/**
 * Whether a script tagged `platform` can build `architecture`. A script for
 * one desktop OS only builds that OS (a Windows script refuses
 * x86_64-linux-gnu). Legacy tags ("desktop", "hardware") make no such promise.
 */
export function scriptCoversBuild(platform, architecture) {
  return !DESKTOP_PLATFORMS.has(platform) || platformForBuildArch(platform, architecture) === platform;
}

/**
 * Make a string safe for directory and file names on disk.
 * Nostr tags and logs should still use the original version string.
 */
export function sanitizeFilesystemSegment(value) {
  return String(value).replace(/[^a-zA-Z0-9.-]/g, '_');
}

// Marks a test version, weakest first. "a" and "b" only count with a number (4.6.0b1).
const TEST_VERSION_STAGES = [
  /test(?:net|ing)?/,
  /(?:pre)?alpha|a(?=\d)|dev|nightly/,
  /beta|b(?=\d)/,
  /rc|pre[- ]?release|preview|pre/
].map((words) => new RegExp(`(?:^|[^a-z])(?:${words.source})[-. ]?(\\d*)(?![0-9a-z])`, 'i'));

// The numbers after X.Y.Z. Skips a number that runs into other letters than a
// test version (0.17.0.1rc1), like a commit hash.
const MORE_NUMBERS =
  /^((?:\.\d+)*)(-\d+(?:[.-]\d+)*)?(?=$|[^0-9a-z]|(?:rc|beta|alpha|pre|nightly|[ab])\d*(?![0-9a-z]))/i;

function parseTestStage(rest) {
  for (const [stage, pattern] of TEST_VERSION_STAGES.entries()) {
    const match = rest.match(pattern);
    if (match) return [stage, Number(match[1])];
  }
  return [TEST_VERSION_STAGES.length, 0];
}

/**
 * Split a version string into what decides its order. Handles prefixes like
 * "v" and "refs/tags/".
 *   numbers: the numbers between dots, "2.0.17.2" -> [2, 0, 17, 2]
 *   build:   the numbers after a dash, "1.3.0-3" -> [3]
 *   date:    the Bitcoin Knots date, "29.3.knots20260508" -> [20260508]
 *   stage:   test versions (rc, beta, testnet, ...) rank below the final release
 * Any other text is a label or an edition ("1.5.3Q", "7.14.3-BTC only") and is
 * left out, so it never makes a version newer or older.
 */
export function parseVersionComponents(version) {
  // A slash inside a label is no path: "26.08.0 - Yahboom/Cube".
  const normalized = String(version).replace(/^(?!v?\d).*\//i, '').replace(/^v/i, '');
  if (!normalized) {
    return null;
  }

  const [leading] = normalized.match(/^\d+(?:\.\d+){0,2}/) ?? [];
  if (leading === undefined) {
    return {
      numbers: normalized.split('.').map((part) => parseInt(part, 10) || 0),
      build: [],
      date: [],
      stage: parseTestStage(normalized)
    };
  }

  let rest = normalized.slice(leading.length);
  const [more, dots, dashes = ''] = rest.match(MORE_NUMBERS) ?? ['', ''];
  rest = rest.slice(more.length);
  const date = rest.match(/^\.?knots(\d{8})/i);

  return {
    numbers: `${leading}${dots}`.split('.').map(Number),
    build: dashes.split(/[.-]/).filter(Boolean).map(Number),
    date: date ? [Number(date[1])] : [],
    stage: parseTestStage(rest)
  };
}

/** First numeric component of a version (the major release line). */
export function getVersionMajor(version) {
  return parseVersionComponents(version)?.numbers[0] ?? null;
}

// Compare two versions, see parseVersionComponents for the order of the parts.
// Returns 1 when b is newer than a, -1 when a is newer, 0 when equal.
export function compareVersions(a, b) {
  const pa = parseVersionComponents(a);
  const pb = parseVersionComponents(b);

  if (!pa || !pb) {
    return 0;
  }

  for (const key of ['numbers', 'build', 'date', 'stage']) {
    for (let i = 0; i < Math.max(pa[key].length, pb[key].length); i++) {
      const aNumber = pa[key][i] ?? 0;
      const bNumber = pb[key][i] ?? 0;
      if (aNumber !== bNumber) return aNumber < bNumber ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Among verifications already sorted by version (any order), return the highest
 * one that belongs to the same major release line as targetVersion.
 */
export function findHighestVerificationInMajor(verifications, targetVersion) {
  const targetMajor = getVersionMajor(targetVersion);
  if (targetMajor === null) {
    return null;
  }

  const inMajor = verifications.filter(
    (entry) => getVersionMajor(entry.version) === targetMajor
  );

  if (inMajor.length === 0) {
    return null;
  }

  return inMajor.reduce((best, current) => (
    compareVersions(best.version, current.version) > 0 ? current : best
  ));
}

export function groupVerificationsByAppIdAndSortByVersion(verifications) {
  const verificationsByAppId = new Map();

  for (const verification of verifications) {
    const appId = getFirstTagValue(verification, 'i');
    let version = getFirstTagValue(verification, 'version');
    version = version.replace(/^v/i, '');
    
    if (!verificationsByAppId.has(appId)) {
      verificationsByAppId.set(appId, []);
    }
    
    verificationsByAppId.get(appId).push({
      verification,
      version
    });
  }

  // For each appId, sort by version (highest first), then by created_at (descending - newest first)
  for (const [, verifications] of verificationsByAppId) {
    verifications.sort((a, b) => {
      const versionComparison = compareVersions(a.version, b.version);
      if (versionComparison !== 0) {
        return versionComparison;
      }
      return b.verification.created_at - a.verification.created_at;
    });
  }

  return verificationsByAppId;
}

/**
 * Split one app's sorted verifications by the platform tag of their script, so
 * each desktop OS gets the newest script written for it. Verifications tagged
 * "desktop" or "hardware" name no OS. When the newest verification is one of
 * them, its script is the newest for every build, so the app stays one group
 * (Blockstream Green 3.7.0 is tagged "desktop", its Linux scripts are older).
 * When an OS-specific one is newer, the older "desktop" ones are left out;
 * otherwise they would build the same release twice.
 * Each group keeps the input order.
 */
export function groupVerificationsByScriptPlatform(verifications) {
  if (verifications.length > 0
      && !DESKTOP_PLATFORMS.has(getFirstTagValue(verifications[0].verification, 'platform'))) {
    return [verifications];
  }
  const byPlatform = new Map();
  const legacy = [];
  for (const entry of verifications) {
    const platform = getFirstTagValue(entry.verification, 'platform');
    if (!DESKTOP_PLATFORMS.has(platform)) {
      legacy.push(entry);
      continue;
    }
    if (!byPlatform.has(platform)) {
      byPlatform.set(platform, []);
    }
    byPlatform.get(platform).push(entry);
  }
  if (byPlatform.size === 0) {
    return legacy.length > 0 ? [legacy] : [];
  }
  return [...byPlatform.values()];
}

/**
 * Find the first file named `fileName` anywhere under `dir`, traversing
 * subdirectories depth-first. Returns the absolute or relative path to the
 * match (depending on how `dir` was passed) or `null` if no match is found.
 * With `parentDirName`, only a file directly inside a directory of that name
 * matches.
 *
 * Implemented with `fs.readdirSync` instead of shelling out to `find` to avoid
 * shell-injection risk from interpolated paths and to drop a child-process per
 * call. Unreadable subdirectories are skipped, mirroring `find`'s behavior of
 * continuing past per-entry errors. Symlinks are not followed.
 */
export function findFileRecursively(dir, fileName, parentDirName = null) {
  if (!fs.existsSync(dir)) return null;

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isFile() && entry.name === fileName
          && (parentDirName === null || path.basename(current) === parentDirName)) {
        return entryPath;
      }
      if (entry.isDirectory()) {
        stack.push(entryPath);
      }
    }
  }
  return null;
}

export async function fetchAppInfo() {
  try {
    appLog.info(`Fetching app info from ${appInfoURL}...`);
    const response = await fetch(appInfoURL);
    
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    
    const appInfo = await response.json();
    appLog.info('App info fetched successfully');
    return appInfo;
  } catch (error) {
    appLog.error(`Error fetching app info from ${appInfoURL}:`, error);
    throw error;
  }
}

export async function calculateFileHash(file) {
  const arrayBuffer = await file.arrayBuffer();
  return createHash('sha256').update(Buffer.from(arrayBuffer)).digest('hex');
}

export function getFirstTagValue(event, tagName, valueIfNull = '') {
  return event.tags.find(tag => tag[0] === tagName)?.[1] ?? valueIfNull;
}

export function getAppIdsFromVerifications(verifications) {
  return Array.from(new Set(verifications.map(verification => getFirstTagValue(verification.verification, 'i'))));
}

export function getFileAttachmentIDsForVerificationEvent(event) {
  return (event.tags ?? [])
    .filter(tag => tag[0] === 'file-attachment')
    .map(tag => tag[1])
    .filter(id => id?.length === 64);
}

export function isBuildScriptFileEvent(fileEvent) {
  const fileName = getFirstTagValue(fileEvent, 'name');
  const extension = getFirstTagValue(fileEvent, 'extension');
  return (fileName + '.' + extension).endsWith('build.sh');
}

export async function filterVerificationsWithBuildScripts(verifications, { fetchFileEvents = getEventsFromEventIds, newestOnlyAppIds = NEWEST_SCRIPT_ONLY_APP_IDS } = {}) {
  const fileAttachmentIds = [];

  // First we get fileAttachmentIds for all verifications made by
  // trusted verifiers and put them in a verificationsCandidates array
  const verificationsCandidates = [];
  for (const [sha256, verificationEvents] of verifications) {
    for (const verification of verificationEvents) {
      if (verification.pubkey === WS_BOT_NOSTR_PUBKEY_HEX) {
        continue;
      }
      if (!shouldProcessAppId(getFirstTagValue(verification, 'i'))) {
        continue;
      }
      const fileAttachmentIdsForThisVerification = getFileAttachmentIDsForVerificationEvent(verification);
      if (fileAttachmentIdsForThisVerification.length > 0) {
        fileAttachmentIdsForThisVerification.forEach(fileAttachmentId => {
          if (!fileAttachmentIds.includes(fileAttachmentId)) {
            fileAttachmentIds.push(fileAttachmentId);
          }
        });

        verificationsCandidates.push(verification);
      }
    }
  }

  appLog.debug(`verificationsCandidates: ${verificationsCandidates.length}`);
  appLog.debug(`fileAttachmentIds: ${fileAttachmentIds.length}`);

  const fileEvents = await fetchFileEvents(fileAttachmentIds);

  // buildShFileEvents will have key=fileAttachmentId and value=fileEvent
  // of events that are build.sh files for verificationsCandidates
  const buildShFileEvents = new Map();
  for (const fileEvent of fileEvents) {
    if (isBuildScriptFileEvent(fileEvent)) {
      buildShFileEvents.set(fileEvent.id, fileEvent);
    }
  }
  appLog.debug(`buildShFileEvents: ${buildShFileEvents.size}`);

  // We iterate over verificationsCandidates and for each verification,
  // if the verification has a fileAttachmentId that is in buildShFileEvents,
  // we add the fileEvent to verificationsWithBuildShFiles.
  const verificationsWithBuildShFiles = [];
  for (const verification of verificationsCandidates) {
    const fileAttachmentIdsForThisVerification = getFileAttachmentIDsForVerificationEvent(verification);
    for (const fileAttachmentId of fileAttachmentIdsForThisVerification) {
      if (buildShFileEvents.has(fileAttachmentId)) {
        verificationsWithBuildShFiles.push({
          verification: verification,
          buildShFileEvent: buildShFileEvents.get(fileAttachmentId)
        });
      }
    }
  }

  // The relays can leave out file events, and nothing here notices a short
  // answer. For an app without script fallback an older script must not pass
  // for the newest one then: its scripts older than a verification with a
  // missing file are left out. With none left, the app has no script this
  // round, and the next round asks the relays again.
  const returnedIds = new Set(fileEvents.map(fileEvent => fileEvent.id));
  const newestWithMissingFile = new Map();
  for (const verification of verificationsCandidates) {
    const appId = getFirstTagValue(verification, 'i');
    if (newestOnlyAppIds.includes(appId) && getFileAttachmentIDsForVerificationEvent(verification).some(id => !returnedIds.has(id))) {
      newestWithMissingFile.set(appId, Math.max(newestWithMissingFile.get(appId) ?? 0, verification.created_at));
    }
  }
  const kept = verificationsWithBuildShFiles.filter(({ verification }) =>
    verification.created_at >= (newestWithMissingFile.get(getFirstTagValue(verification, 'i')) ?? 0)
  );
  const keptAppIds = new Set(getAppIdsFromVerifications(kept));
  for (const appId of getAppIdsFromVerifications(verificationsWithBuildShFiles)) {
    if (!keptAppIds.has(appId)) {
      appLog.warn(`No script for appId=${appId} this round: the relays did not return a file of its newest verifications, and an older script is not used instead.`);
    }
  }

  return kept;
}

export function filterAssetsWithoutVerification(assets, verifications) {
  const assetsWithoutVerification = [];
  const seenSha256 = new Set();

  for (const asset of assets) {
    const appId = getFirstTagValue(asset, 'i');
    const version = getFirstTagValue(asset, 'version');
    const platform = getFirstTagValue(asset, 'platform');
    const forceRebuild = shouldForceRebuild(appId, version);

    const fileEntries = getAssetFileEntries(asset);
    const allHashes = fileEntries.map(entry => entry.hash);
    const isBundle = isAssetBundleRegistrationKind(asset.kind);
    const isSplitAndroid = !isBundle && platform === 'android' && allHashes.length > 1;

    const sha256 = isBundle ? getAssetBundleDedupKey(asset) : getLegacyAssetLookupHash(asset);

    const isVerified = isBundle
      ? bundleHasFullVerification(asset, verifications)
      : isSplitAndroid
        ? (verifications.has(allHashes[0]) || verifications.has(allHashes[1]))
        : (sha256 && verifications.has(sha256));

    const hasNoVerification = sha256 && !isVerified;
    const shouldInclude = (hasNoVerification || forceRebuild) && sha256 && !seenSha256.has(sha256);

    if (shouldInclude) {
      seenSha256.add(sha256);
      assetsWithoutVerification.push(asset);
    }
  }
  return assetsWithoutVerification;
}

/**
 * Returns true if the script content contains "sudo" (as a word).
 * Scripts with sudo can hang waiting for password input in non-interactive environments.
 */
export function scriptContainsSudo(fileEvent) {
  const fileContent = Buffer.from(fileEvent.content, 'base64').toString('utf8');
  return /\bsudo\b/.test(fileContent);
}

export function saveScriptFromEventMakeExecutable(fileEvent, filePath) {
  const fileContent = Buffer.from(fileEvent.content, 'base64').toString('utf8');
  fs.writeFileSync(filePath, fileContent, 'utf8');
  fs.chmodSync(filePath, 0o755);
}

/**
 * Remove a directory recursively.
 *
 * First tries a normal (non-sudo) deletion via fs.rmSync with retries.
 * If that fails and the directory is under BUILD_DIR,
 * it falls back to a privileged removal via a hardened script (sudo).
 */
export function removeDirectoryRecursive(dir) {
  if (!fs.existsSync(dir)) return;

  // Safety check: never delete arbitrary paths.
  const allowedProdBase = path.resolve(BUILD_DIR);
  const allowedDebugBase = path.resolve(BUILD_DIR_DEBUG);

  const dirResolved = path.resolve(dir);
  const isUnderProdBase = dirResolved === allowedProdBase || dirResolved.startsWith(allowedProdBase + '/');
  const isUnderDebugBase = dirResolved === allowedDebugBase || dirResolved.startsWith(allowedDebugBase + '/');

  if (!isUnderProdBase && !isUnderDebugBase) {
    appLog.error(`Refusing to delete directory outside allowed bases. dir=${dirResolved} allowedProdBase=${allowedProdBase} allowedDebugBase=${allowedDebugBase}`);
    return;
  }

  // Extra safety: avoid deleting the base directories themselves.
  if (dirResolved === allowedProdBase || dirResolved === allowedDebugBase) {
    appLog.error(`Refusing to delete base directories themselves. dir=${dirResolved}`);
    return;
  }

  // 1) First try: user-level deletion (no sudo). Not on a folder a build user
  // could still write (a leftover of another build): fs.rmSync can follow a
  // subfolder swapped for a link mid-delete, into ABS's own files, while the
  // root GNU rm behind safe-rmdir cannot.
  const maxRetries = runsAsBuildUsers() && isUnderProdBase ? 0 : 3;
  let lastErr = null;
  for (let i = 0; i < maxRetries; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      if ((err.code === 'ENOTEMPTY' || err.code === 'EBUSY') && i < maxRetries - 1) {
        const deadline = Date.now() + 500 * (i + 1);
        while (Date.now() < deadline) {}
        continue;
      }
      break;
    }
  }

  // 2) Fallback: privileged removal via sudo + hardened script.
  // Only allow this path-based escalation in production builds.
  if (isUnderProdBase) {
    try {
      // The root-owned copy: the one in this repo is writable by the ABS user.
      const safeScriptPath = SAFE_RMDIR_PATH;
      const sudoResult = spawnSync('sudo', ['-n', safeScriptPath, dir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
      });

      if (sudoResult.status === 0) {
        appLog.info(`sudo safe-rmdir succeeded for ${dir}`);
        return;
      }

      const sudoStderr = sudoResult.stderr ? String(sudoResult.stderr).trim() : '';
      appLog.warn(`sudo safe-rmdir failed for ${dir}${sudoStderr ? ': ' + sudoStderr : ''}`);
    } catch (sudoErr) {
      appLog.warn(`sudo safe-rmdir invocation failed for ${dir}: ${String(sudoErr)}`);
    }
  }

  // If both deletion attempts failed, surface the original error.
  if (lastErr) {
    throw lastErr;
  }
  if (maxRetries === 0) {
    throw new Error(`could not remove ${dir} through safe-rmdir`);
  }
}

export function createCompilationDirectory(buildDir) {
  removeDirectoryRecursive(buildDir);
  fs.mkdirSync(buildDir, { recursive: true });
}

export function getCombinationsFromAppInfo(appInfo, platform, appId) {
  let buildCombinations = [];

  const appInfoFromWS = appInfo?.[platform]?.[appId] || null;
  const buildConfigFromWS = appInfoFromWS?.builds || null;

  if (buildConfigFromWS) {
    for (const buildConfig of buildConfigFromWS) {
      const arch = buildConfig.arch || undefined;
      const types = buildConfig.types;

      if (!types) {
        buildCombinations.push({ architecture: arch, type: undefined, patterns: undefined });
        continue;
      }

      for (const [type, patterns] of Object.entries(types)) {
        buildCombinations.push({ architecture: arch, type: type, patterns: patterns });
      }
    }
    appLog.info(` *** Build combinations for ${appId} (${buildCombinations.length}): ${JSON.stringify(buildCombinations)}`);

    return buildCombinations;

  } else {
    appLog.info(` *** No build combinations found for ${appId}`);
    return null;
  }
}

/**
 * Find the architecture and type for a given file name by matching against patterns in appInfo.
 * @param {Object} appInfo - The app info object
 * @param {string} platform - The platform (e.g., 'android', 'iphone', 'desktop')
 * @param {string} appId - The application ID
 * @param {string} fileName - The file name to match
 * @returns {{ architecture: string|undefined, type: string|undefined }|null} - The matching architecture and type, or null if not found
 */
export function findArchAndTypeForFile(appInfo, platform, appId, fileName) {
  const appInfoFromWS = appInfo?.[platform]?.[appId] || null;
  const buildConfigFromWS = appInfoFromWS?.builds || null;

  if (!buildConfigFromWS) {
    appLog.debug(`No build config found for ${appId} on ${platform}`);
    return null;
  }

  // Collect all arch+type combinations
  const archTypeCombinations = [];
  for (const buildConfig of buildConfigFromWS) {
    const arch = buildConfig.arch || undefined;
    const types = buildConfig.types;

    if (!types) {
      continue;
    }

    for (const type of Object.keys(types)) {
      archTypeCombinations.push({ architecture: arch, type });
    }
  }

  // If there's only one combination, return it directly
  if (archTypeCombinations.length === 1) {
    appLog.debug(`Single arch+type combination found for ${appId} on ${platform}: ${JSON.stringify(archTypeCombinations[0])}`);
    return archTypeCombinations[0];
  }

  for (const buildConfig of buildConfigFromWS) {
    const arch = buildConfig.arch || undefined;
    const types = buildConfig.types;

    if (!types) {
      continue;
    }

    for (const [type, patterns] of Object.entries(types)) {
      for (const pattern of patterns) {
        if (matchPattern(fileName, pattern)) {
          appLog.debug(`Found match for ${fileName}: architecture=${arch}, type=${type} (pattern: ${pattern})`);
          return { architecture: arch, type };
        }
      }
    }
  }

  appLog.debug(`No match found for ${fileName} in ${appId} on ${platform}`);
  return null;
}

/**
 * Match a file name against a glob-like pattern.
 * Supports patterns like "*.tar", "*.tar.gz", "prefix*", etc.
 * @param {string} fileName - The file name to match
 * @param {string} pattern - The glob pattern
 * @returns {boolean} - True if the file name matches the pattern
 */
function matchPattern(fileName, pattern) {
  // Convert glob pattern to regex
  // Escape special regex characters except * and ?
  let regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');

  // Anchor the pattern
  regexPattern = '^' + regexPattern + '$';

  const regex = new RegExp(regexPattern);
  return regex.test(fileName);
}

export function getScriptsToReproduce(verificationsWithBuildShFiles, appId, platform, limit = MAX_SCRIPTS_TO_TRY, newestOnlyAppIds = NEWEST_SCRIPT_ONLY_APP_IDS) {
  // No older script as a fallback for these apps (see config.mjs).
  limit = newestOnlyAppIds.includes(appId) ? 1 : limit;
  const scriptsToReproduce = verificationsWithBuildShFiles
    .filter(verification => (
      getFirstTagValue(verification.verification, 'i') === appId &&
      getFirstTagValue(verification.verification, 'platform') === platform
    ))
    .sort((a, b) => b.verification.created_at - a.verification.created_at);
  const limitedScriptsToReproduce = scriptsToReproduce.slice(0, limit);

  appLog.info(
    `     - found ${scriptsToReproduce.length} scripts to reproduce appId=${appId}, platform=${platform}; ` +
    `keeping ${limitedScriptsToReproduce.length} most recent scripts (max=${limit})`
  );

  return limitedScriptsToReproduce;
}
