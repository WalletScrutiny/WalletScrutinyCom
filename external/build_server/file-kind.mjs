// Which board, edition or file type a file is, so a regression alert compares
// it with the last result of the same kind, not with a result of another file
// of the app (GitLab #1082).
//
// A published result has no field for this. It is worked out from the file
// name and the page's `builds` patterns; an Android page has none, there only
// split APKs and a single APK are told apart. Names come from the result
// itself and from the asset registrations of its hashes. An ABS result without
// any name has its architecture and type in the description.
//
// Whatever is not clear gives null, and the alert then compares with the
// result whose script ran, as it did before: no name that matches a pattern,
// names that point to different kinds, or types that share a pattern (all
// three Keystone 3 Pro editions are called keystone3.bin). A Google Play and a
// GitHub APK that are both one file count as the same kind.
//
// A release ABS found itself has no registered file, but its build is one board
// and type of the page, so there the kind is known. With a shared pattern it
// only names the edition in the alert: no earlier result is sure to be of it.

import { getAssetFileEntries } from './asset-utils.mjs';
import { verificationHashes } from './apk-signer.mjs';
import { appLog } from './logger.mjs';
import { compareVersions, getFirstTagValue, matchPattern, toLegacyPlatform } from './utils.mjs';

export const SPLIT_APKS = 'split APKs';
export const SINGLE_APK = 'single APK';

const COMPARABLE_STATUSES = ['reproducible', 'not_reproducible', 'ftbfs'];
const ABS_DESCRIPTION = /^Automatic verification by WalletScrutiny Build Server (.+)$/;
const SPLIT_SET_NAME = /^(base\.apk|split_.*\.apk|.*-split-set\.zip)$/i;

const stripV = version => (version ?? '').replace(/^v/i, '');

/** hash -> { names, inSet }: what the asset registrations say about a file. */
export function registeredFiles(assets) {
  const files = new Map();
  for (const asset of assets) {
    const entries = getAssetFileEntries(asset);
    for (const { hash, fileName } of entries) {
      if (!files.has(hash)) files.set(hash, { names: new Set(), inSet: false });
      const file = files.get(hash);
      if (fileName) file.names.add(fileName);
      if (entries.length > 1) file.inSet = true;
    }
  }
  return files;
}

const kindLabel = (arch, type) => [arch, type].filter(Boolean).join(' / ');

// [{ label, patterns }] in page order, without the types that share a pattern
// with another one: their file names say nothing.
function namedKinds(appInfo, platform, appId) {
  const kinds = (appInfo?.[platform]?.[appId]?.builds ?? []).flatMap(({ arch, types }) =>
    Object.entries(types ?? {}).map(([type, patterns]) => ({ label: kindLabel(arch, type), patterns: patterns ?? [] })));
  return kinds.map(kind => ({
    ...kind,
    shared: kinds.some(other => other !== kind && other.patterns.some(pattern => kind.patterns.includes(pattern)))
  }));
}

function apkKind(hashes, names, registered) {
  const files = hashes.map(hash => registered.get(hash)).filter(Boolean);
  if (files.some(file => file.inSet)) return SPLIT_APKS;
  if (hashes.length > 1) return names.some(name => SPLIT_SET_NAME.test(name)) ? SPLIT_APKS : null;
  if (files.length) return SINGLE_APK;
  // One hash nobody registered: base.apk may be all that was named of a split set.
  return names.some(name => /\.apk$/i.test(name)) && !names.some(name => SPLIT_SET_NAME.test(name)) ? SINGLE_APK : null;
}

/**
 * Kind of the file(s) with these hashes and names, or null when it is not clear.
 * `description` is the one of a published result.
 */
export function fileKind({ appInfo, appId, platform, hashes, names = [], description = '', registered = new Map() }) {
  const known = [...names, ...hashes.flatMap(hash => [...(registered.get(hash)?.names ?? [])])].filter(Boolean);
  // Some results published by hand have the file name as their description.
  if (/^\S+\.\w+$/.test(description)) known.push(description);
  const legacyPlatform = toLegacyPlatform(platform);
  if (legacyPlatform === 'android') return apkKind(hashes, known, registered);

  const kinds = namedKinds(appInfo, legacyPlatform, appId);
  const byAbs = known.length ? null : ABS_DESCRIPTION.exec(description)?.[1];
  const found = new Set(byAbs
    ? kinds.filter(({ label }) => label === byAbs)
    : known.map(name => kinds.find(({ patterns }) => patterns.some(pattern => matchPattern(name, pattern)))).filter(Boolean));
  const [kind] = found;
  return found.size === 1 && !kind.shared ? kind.label : null;
}

function descriptionOf(verification) {
  try {
    return String(JSON.parse(verification.content).description ?? '').trim();
  } catch {
    return '';
  }
}

const slim = ({ id, created_at, tags }) => ({ id, created_at, tags: tags.filter(([name]) => ['version', 'status', 'x'].includes(name)) });

function describeFile({ verifications, appInfo, appId, platform, entries = [], build = null, registered }) {
  const main = entries.find(({ fileName }) => /^base\.apk$/i.test(fileName ?? '')) ?? [...entries].sort((a, b) => a.hash.localeCompare(b.hash))[0];
  const kind = build
    ? kindLabel(build.architecture, build.type) || null
    : fileKind({ appInfo, appId, platform, hashes: entries.map(({ hash }) => hash), names: entries.map(({ fileName }) => fileName), registered });
  const ofKind = [];
  const unclear = [];
  for (const verification of kind === null ? [] : verifications) {
    if (getFirstTagValue(verification, 'i') !== appId) continue;
    if (toLegacyPlatform(getFirstTagValue(verification, 'platform')) !== toLegacyPlatform(platform)) continue;
    if (!COMPARABLE_STATUSES.includes(getFirstTagValue(verification, 'status'))) continue;
    const resultKind = fileKind({
      appInfo,
      appId,
      platform,
      hashes: verificationHashes(verification),
      names: verification.tags.filter(tag => tag[0] === 'x').map(tag => tag[2]),
      description: descriptionOf(verification),
      registered
    });
    if (resultKind === kind) ofKind.push(slim(verification));
    else if (resultKind === null) unclear.push(slim(verification));
  }
  return {
    fileName: main?.fileName ?? null,
    fileKey: main?.hash ?? '',
    fileKind: kind,
    ofKind,
    unclear
  };
}

/**
 * What a regression alert needs to know about one file: its name, a key that
 * tells it from the other files of the version, its kind, and the app's results
 * of that kind and of an unclear one. The file is given by its `entries`, or by
 * its `build` ({ architecture, type }) when none is registered: the alert then
 * takes the hash the script reports as the key. Plain data, as a result whose
 * recording upload failed is kept as JSON and published in a later round. An
 * error is logged and gives null: an alert must not stop a round.
 */
export function alertFileFor(input) {
  try {
    return describeFile(input);
  } catch (error) {
    appLog.error(`[REGRESSION_ALERT] ${input.appId}: kind of its file not worked out, compared with the script's result: ${error?.message ?? error}`);
    return null;
  }
}

const versionOf = result => stripV(getFirstTagValue(result, 'version'));
const isNewer = (version, than) => compareVersions(than, version) > 0;

/**
 * The result of the same kind to compare `version` of this file with: of the
 * highest earlier version, the newest one. An ftbfs is passed over: nothing
 * regresses from it, so a script that stays broken would go quiet after its
 * first alert. Null, which means the result whose script ran, when
 * - there is no such result,
 * - this version or a newer one of this kind has a result already (an old
 *   version built later is no regression),
 * - a result of an unclear kind is newer than the one found, or
 * - two files of the version found have different results.
 */
export function lastResultOfKind({ ofKind = [], unclear = [] } = {}, version) {
  const target = stripV(version);
  const numbered = results => results.filter(result => /^\d/.test(versionOf(result)));
  if (!/^\d/.test(target)) return null;
  if (numbered(ofKind).some(result => !isNewer(target, versionOf(result)))) return null;

  const built = results => numbered(results).filter(result => getFirstTagValue(result, 'status') !== 'ftbfs');
  const candidates = built(ofKind);
  const highest = candidates.filter(result => !candidates.some(other => isNewer(versionOf(other), versionOf(result))));
  if (!highest.length) return null;
  if (built(unclear).some(result => isNewer(versionOf(result), versionOf(highest[0])) && isNewer(target, versionOf(result)))) return null;

  highest.sort((a, b) => a.created_at - b.created_at);
  const statusPerFile = new Map(highest.map(result => [verificationHashes(result).sort().join(), getFirstTagValue(result, 'status')]));
  return new Set(statusPerFile.values()).size === 1 ? highest.at(-1) : null;
}
