// The wallet page's "Build Verifications" section, worked out from the assets table's rows and
// nothing else, so the renderer only draws it. Mirrors the Android app's wallet page
// (GlassModel.kt): one stone per version, and for the picked version who tested it and which
// files each build of it has.
//
// A row is one build: one file set (bundle or single file) with every asset registration and
// verification naming it. A version can have several builds (a Play upload and an F-Droid one,
// two language splits, a re-upload with a new base.apk). The website knows nothing about what
// the reader has installed, so unlike the app no build is "yours".

import { verificationDraftKind } from './nostr-constants.mjs';
import { getFirstTagValue, getStatusText } from './verifications_common.mjs';

// The digits of a version: "android-v2.8.4" -> "2.8.4", "v1.4.0-beta1" -> "1.4.0-beta1".
export function versionCore(s) {
  const m = String(s || '').match(/\d+(?:\.\d+)*(?:[-+.][0-9A-Za-z.]+)?/);
  return m ? m[0] : '';
}

// True when the export says this release is the one a listing's verified
// version resolved to (`reproducedFor[].version`, external/source_analysis/export.mjs).
export function releaseNamesVersion(release, version) {
  return Boolean(version) && Array.isArray(release?.reproducedFor) && release.reproducedFor.some(l => l.version === version);
}

// The analysed release (of an app file of the source analysis export) for a
// version picked in "Every version", or null when none was analysed. The release
// the export names for that version wins ("3.21.0-BTC only" -> v3.21.0-btc).
// Otherwise the version digits must agree; a plain version ("1.4.0") also
// takes a tag with a suffix (v1.4.0-android), and a build variant of it
// ("0.8.7-pi4") takes the plain release, but a picked beta never shows the
// final release.
export function releaseForVersion(app, version) {
  const releases = Array.isArray(app?.releases) ? app.releases : [];
  const named = releases.find(r => releaseNamesVersion(r, version));
  if (named) return named;
  const core = versionCore(version);
  if (!core) return null;
  const [base, suffix] = core.split(/[-+](.*)/);
  return releases.find(r => versionCore(r.ref) === core)
    || (suffix === undefined ? releases.find(r => versionCore(r.ref).split(/[-+]/)[0] === core) : null)
    || (suffix && !PRE_RELEASE.test(suffix) ? releases.find(r => versionCore(r.ref) === base) : null)
    || null;
}

// A version suffix that marks a pre-release rather than a build variant.
const PRE_RELEASE = /^(?:alpha|beta|rc|pre|preview|dev|snapshot|nightly|canary|test|a|b)(?![a-z])/i;

/** A verifier's verdict, the way the app counts it: reproduced, not reproduced, could not build, or something else. */
export function statusGroup(status) {
  switch (status) {
    case 'reproducible':
      return 'reproducible';
    case 'not_reproducible':
      return 'notReproducible';
    case 'ftbfs':
      return 'failedToBuild';
    default:
      return 'other';
  }
}

/** Published verifications counted per verdict, plus the glass they add up to. */
export function tally(verifications) {
  const counts = { reproducible: 0, notReproducible: 0, failedToBuild: 0, other: 0 };
  for (const verification of verifications) {
    counts[statusGroup(getFirstTagValue(verification, 'status'))] += 1;
  }
  const cracks = counts.notReproducible + counts.failedToBuild;
  let glass = 'frosted';
  if (counts.reproducible > 0 && cracks > 0) {
    glass = 'split';
  } else if (counts.reproducible > 0) {
    glass = 'crystal';
  } else if (cracks > 0) {
    glass = 'cracked';
  }
  return { ...counts, cracks, glass };
}

export function normalizeVersionName(version) {
  return String(version ?? '').trim().replace(/^[vV](?=\d)/, '');
}

/**
 * Oldest first. Numeric parts decide; on a tie a pre-release ("13.2.2-rc1") comes before
 * the release it precedes ("13.2.2"), and two pre-releases sort by name.
 */
export function compareVersionNames(a, b) {
  const na = normalizeVersionName(a);
  const nb = normalizeVersionName(b);
  const partsA = na.split('.').map(part => parseInt(part, 10) || 0);
  const partsB = nb.split('.').map(part => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const diff = (partsA[i] || 0) - (partsB[i] || 0);
    if (diff !== 0) {
      return diff;
    }
  }
  const preA = /[-+]/.test(na);
  const preB = /[-+]/.test(nb);
  if (preA !== preB) {
    return preA ? -1 : 1;
  }
  return na.localeCompare(nb);
}

function isDraft(event) {
  return event?.kind === verificationDraftKind;
}

/**
 * Every version of the wallet, oldest first, each with its builds and the verifications of
 * them. Rows without a version tag have no place on a timeline and are left out.
 *
 * @param {Array<{ sha256: string, summary: object }>} rows the assets table's rows, each with
 *   the `summary` paintMainAssetsTable attaches
 * @param {string[]} analysedRefs the release tags the source analysis checked (src/dependencies-panel.mjs).
 *   A tag no version above matches gets a version of its own, with no builds, so its
 *   dependencies can be picked before anybody sends the version in.
 */
export function buildVersionTimeline(rows, analysedRefs = []) {
  const byName = new Map();
  for (const row of rows || []) {
    const summary = row?.summary;
    if (!summary) {
      continue;
    }
    const name = normalizeVersionName(summary.version);
    if (!name) {
      continue;
    }
    let version = byName.get(name);
    if (!version) {
      version = { name, key: name, builds: [], verifications: [], drafts: [] };
      byName.set(name, version);
    }
    const published = [];
    const drafts = [];
    for (const attestation of summary.attestations || []) {
      (isDraft(attestation) ? drafts : published).push(attestation);
    }
    published.sort((a, b) => b.created_at - a.created_at);
    version.builds.push({
      sha256: row.sha256 || '',
      files: summary.files || [],
      description: summary.description || '',
      hasAssets: Boolean(summary.hasAssets),
      verifications: published,
      drafts,
      identifier: summary.identifier || '',
      platform: summary.platform || '',
    });
    version.verifications.push(...published);
    version.drafts.push(...drafts);
  }

  for (const ref of analysedRefs || []) {
    const name = versionCore(ref);
    if (!name || [...byName.values()].some(v => releaseForVersion({ releases: [{ ref }] }, v.name))) {
      continue;
    }
    byName.set(name, { name, key: name, builds: [], verifications: [], drafts: [], analysedOnly: true });
  }

  const timeline = [...byName.values()];
  for (const version of timeline) {
    version.verifications.sort((a, b) => b.created_at - a.created_at);
    version.tally = tally(version.verifications);
    version.glass = version.tally.glass;
    version.hasWarning = version.verifications.some(v => getFirstTagValue(v, 'status') === 'warning');
    version.prerelease = /alpha|beta|-rc/i.test(version.name);
    Object.assign(version, splitVersionName(version.name));
  }
  timeline.sort((a, b) => compareVersionNames(a.name, b.name));
  return timeline;
}

/**
 * "13.2.0-rc1" -> { base: "13.2.0", suffix: "rc1" }; a release has an empty suffix. The
 * suffix starts at the first "-" or "+", or at the alpha/beta/rc word when there is no
 * separator ("2.0.0beta").
 */
export function splitVersionName(name) {
  const match = /^(.*?)(?:[-+]|(?=alpha|beta|rc\d))(.*)$/i.exec(name);
  if (!match || !/alpha|beta|rc/i.test(match[2])) {
    return { base: name, suffix: '' };
  }
  return { base: match[1], suffix: match[2] };
}

/**
 * The version the section opens on: the newest one somebody sent in, so the analysed
 * releases arriving later do not move the pick; the newest analysed one when nobody did.
 */
export function defaultVersionKey(timeline) {
  const sent = timeline.filter(v => !v.analysedOnly);
  const pool = sent.length ? sent : timeline;
  return pool.length ? pool[pool.length - 1].key : null;
}

/** The version holding the verification [eventId], or null. */
export function versionKeyOfVerification(timeline, eventId) {
  if (!eventId) {
    return null;
  }
  const match = timeline.find(version =>
    version.verifications.some(v => v.id === eventId) || version.drafts.some(v => v.id === eventId));
  return match ? match.key : null;
}

function plural(count, singular, pluralWord = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/**
 * "2 verifiers", or "1 verifier ... in 5 verifications" when somebody verified more than once:
 * the tally counts verifications, and one verifier re-running the build is not five people.
 */
function verifiersOf(version, groups) {
  const matching = version.verifications.filter(v => groups.includes(statusGroup(getFirstTagValue(v, 'status'))));
  const verifiers = new Set(matching.map(v => v.pubkey)).size;
  return {
    who: plural(verifiers, 'verifier'),
    times: verifiers === matching.length ? '' : ` in ${plural(matching.length, 'verification')}`,
  };
}

/** The big line above the rows: what the verifications of a version add up to. */
export function headlineFor(version) {
  const t = version.tally;
  switch (version.glass) {
    case 'crystal': {
      const { who, times } = verifiersOf(version, ['reproducible']);
      return `${who} found it reproducible${times}`;
    }
    case 'cracked': {
      if (t.notReproducible > 0) {
        const { who, times } = verifiersOf(version, ['notReproducible', 'failedToBuild']);
        return `${who} could not reproduce it${times}`;
      }
      const { who, times } = verifiersOf(version, ['failedToBuild']);
      return `The build failed for ${who}${times}`;
    }
    case 'split': {
      // A failed build is no verdict on the app, so it is counted on its own, never as "not reproducible".
      const parts = [`${t.reproducible} reproducible`];
      if (t.notReproducible > 0) {
        parts.push(`${t.notReproducible} not reproducible`);
      }
      if (t.failedToBuild > 0) {
        parts.push(`${t.failedToBuild} failed to build`);
      }
      return parts.join(', ');
    }
    default:
      return version.verifications.length
        ? getStatusText(getFirstTagValue(version.verifications[0], 'status'), true)
        : 'Nobody has tested this build yet';
  }
}

/** The sentence under the headline. */
export function ledeFor(version, walletTitle) {
  const subject = `${walletTitle} ${version.name}`.trim();
  const t = version.tally;
  switch (version.glass) {
    case 'crystal':
      return `Verifiers built ${subject} from its public source code and got exactly the app its developer published.`;
    case 'cracked':
      return t.notReproducible > 0
        ? `Verifiers built ${subject} from its public source code and got a different app than the one its developer published.`
        : `Nobody managed to build ${subject} from its source code, so it could not be checked.`;
    case 'split':
      return t.notReproducible > 0
        ? `Verifiers disagree about ${subject}.`
        : `Some attempts to reproduce ${subject} succeeded; in others, the build failed.`;
    default:
      return version.verifications.length
        ? `Verifiers could not check ${subject}.`
        : `Nobody has tested ${subject} yet.`;
  }
}

/**
 * What a file's mark says, from every published verification of the wallet: a reproducible
 * set vouches for each file in it, a not-reproducible set only says some file in it differed,
 * so a file that reproduced anywhere outranks a failure elsewhere (same rule as the table's
 * hash hints).
 *
 * @param {Map<string, { reproducible: boolean, notReproducible: boolean }>} hashVerdictIndex
 */
export function fileVerdict(hash, hashVerdictIndex) {
  const verdicts = hashVerdictIndex?.get(hash);
  if (!verdicts) {
    return null;
  }
  return verdicts.reproducible ? 'reproducible' : 'not_reproducible';
}
