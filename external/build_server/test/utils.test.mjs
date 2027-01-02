import './setup.mjs';
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  toLegacyPlatform,
  platformForBuildArch,
  scriptCoversBuild,
  groupVerificationsByScriptPlatform,
  compareVersions,
  getVersionMajor,
  findHighestVerificationInMajor,
  groupVerificationsByAppIdAndSortByVersion,
  getFirstTagValue,
  getAppIdsFromVerifications,
  getFileAttachmentIDsForVerificationEvent,
  filterAssetsWithoutVerification,
  scriptContainsSudo,
  getCombinationsFromAppInfo,
  findArchAndTypeForFile,
  getScriptsToReproduce,
  isFallbackScript,
  filterVerificationsWithBuildScripts,
  sanitizeFilesystemSegment,
  findFileRecursively,
  calculateFileHash,
  saveScriptFromEventMakeExecutable,
  removeDirectoryRecursive,
  createCompilationDirectory
} from '../utils.mjs';
import { DEBUG_APP_IDS } from '../config/config.mjs';
import { assetBundleRegistrationKind } from '../nostr-constants.mjs';
import {
  getAssetFileEntries,
  pickScriptBinaryEntry,
  bundleHasFullVerification,
  getAssetBundleDedupKey,
} from '../asset-utils.mjs';
import { selectCandidatesBySigner } from '../apk-signer.mjs';

const debugBuildDir = fileURLToPath(new URL('../build_server_build_dir', import.meta.url));
const tempDirs = [];

function makeTempDir(label) {
  const dir = path.join(debugBuildDir, `test-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---- Helpers for building lightweight fixtures ---------------------------

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const TOO_SHORT = 'd'.repeat(32);

function makeEvent({ id = 'evt', pubkey = 'pk', kind, tags = [], created_at = 0, content = '' } = {}) {
  return {
    id,
    pubkey,
    kind,
    tags,
    created_at,
    content,
    // Mirror the tag helper shape used by production code.
    getMatchingTags(name) {
      return this.tags.filter(tag => tag[0] === name);
    }
  };
}

function makeAsset({ appId, platform, version = '1.0.0', hashes = [], fileName, kind }) {
  const tags = [
    ['i', appId],
    ['platform', platform],
    ['version', version],
  ];
  if (kind === assetBundleRegistrationKind) {
    const names = Array.isArray(fileName) ? fileName : hashes.map((_, i) => `file-${i}.bin`);
    hashes.forEach((hash, i) => tags.push(['x', hash, names[i] ?? `file-${i}.bin`]));
    return makeEvent({ kind, tags });
  }
  for (const hash of hashes) tags.push(['x', hash]);
  if (fileName) tags.push(['file-name', fileName]);
  return makeEvent({ tags });
}

function makeVerification({ appId, platform, version, created_at = 0, id = 'v', extraTags = [] }) {
  const tags = [
    ['i', appId],
    ['platform', platform],
    ['version', version],
    ...extraTags
  ];
  return makeEvent({ id, tags, created_at });
}

// ---- sanitizeFilesystemSegment -------------------------------------------

describe('sanitizeFilesystemSegment', () => {
  test('replaces spaces and parentheses in version strings', () => {
    assert.equal(sanitizeFilesystemSegment('1.28.0 (5)'), '1.28.0__5_');
  });

  test('preserves dots and hyphens', () => {
    assert.equal(sanitizeFilesystemSegment('1.2.3-rc1'), '1.2.3-rc1');
  });
});

// ---- platformForBuildArch -------------------------------------------------

describe('platformForBuildArch', () => {
  test('takes the OS from the architecture of a desktop build', () => {
    assert.equal(platformForBuildArch('windows', 'x86_64-linux'), 'linux');
    assert.equal(platformForBuildArch('windows', 'x86_64-linux-gnu'), 'linux');
    assert.equal(platformForBuildArch('linux', 'x86_64-windows'), 'windows');
    assert.equal(platformForBuildArch('linux', 'win64'), 'windows');
    assert.equal(platformForBuildArch('linux', 'arm64-macos'), 'macos');
  });

  test('keeps the platform when the architecture names no OS', () => {
    assert.equal(platformForBuildArch('windows', 'x86_64'), 'windows');
    assert.equal(platformForBuildArch('linux', undefined), 'linux');
  });

  test('leaves non-desktop platforms alone', () => {
    assert.equal(platformForBuildArch('hardware', 'x86_64-linux'), 'hardware');
    assert.equal(platformForBuildArch('android', 'arm64-v8a'), 'android');
  });
});

// ---- toLegacyPlatform ----------------------------------------------------

describe('toLegacyPlatform', () => {
  test('collapses linux/windows/macos to "desktop"', () => {
    assert.equal(toLegacyPlatform('linux'), 'desktop');
    assert.equal(toLegacyPlatform('windows'), 'desktop');
    assert.equal(toLegacyPlatform('macos'), 'desktop');
  });

  test('passes through android, hardware and unknown values', () => {
    assert.equal(toLegacyPlatform('android'), 'android');
    assert.equal(toLegacyPlatform('hardware'), 'hardware');
    assert.equal(toLegacyPlatform('iphone'), 'iphone');
    assert.equal(toLegacyPlatform(undefined), undefined);
  });
});

// ---- compareVersions -----------------------------------------------------

describe('compareVersions', () => {
  test('returns 0 for identical versions', () => {
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  });

  test('returns 1 when b is newer than a', () => {
    assert.equal(compareVersions('1.0.0', '1.0.1'), 1);
    assert.equal(compareVersions('1.0.0', '1.1.0'), 1);
    assert.equal(compareVersions('1.0.0', '2.0.0'), 1);
  });

  test('returns -1 when a is newer than b', () => {
    assert.equal(compareVersions('2.0.0', '1.9.9'), -1);
    assert.equal(compareVersions('1.10.0', '1.9.0'), -1);
  });

  test('strips a leading "v" or "V" prefix', () => {
    assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
    assert.equal(compareVersions('V1.2.3', 'v1.2.4'), 1);
  });

  test('strips path-style version prefixes (refs/tags/...)', () => {
    assert.equal(compareVersions('refs/tags/v1.2.3', '1.2.3'), 0);
    assert.equal(compareVersions('refs/tags/1.0.0', 'refs/tags/2.0.0'), 1);
  });

  // The wallet that uses such versions is named next to them.
  function assertOrder(pairs) {
    for (const [older, newer] of pairs) {
      assert.equal(compareVersions(older, newer), 1, `${older} -> ${newer}`);
      assert.equal(compareVersions(newer, older), -1, `${newer} -> ${older}`);
    }
  }

  function assertSame(pairs) {
    for (const [a, b] of pairs) {
      assert.equal(compareVersions(a, b), 0, `${a} = ${b}`);
      assert.equal(compareVersions(b, a), 0, `${b} = ${a}`);
    }
  }

  test('a number after a dash is a newer build', () => {
    assertOrder([
      ['1.3.0', '1.3.0-1'], // Verus
      ['1.3.0-1', 'v1.3.0-3'],
      ['1.1.1-9', '1.1.1-13'],
      ['1.2.17-6', '1.2.18'],
      ['12.9.0', '12.9.0-3'], // BitPay
      ['0.2-0.1', '0.2-0.2'] // Seedkeeper
    ]);
  });

  test('a fourth number counts', () => {
    assertOrder([
      ['2.0.17', '2.0.17.1'], // Ginger
      ['2.0.17.1', '2.0.17.2'],
      ['2.0.17.2', '2.0.18'],
      ['0.17.0', '0.17.0.1'], // Bitcoin Core
      ['3.23.0.3', '3.23.0.4'] // Mycelium
    ]);
    assertSame([['3.21.0', '3.21.0.0']]);
  });

  test('the date of Bitcoin Knots counts after the numbers', () => {
    assertOrder([
      ['29.3.knots20260507', '29.3.knots20260508'],
      ['29.2.knots20251010', 'v29.2.knots20251110'],
      ['29.5.knots20260508', '29.5.1.knots20260508'],
      ['29.3.knots20260508', '29.4.knots20260210'],
      ['29.3', '29.3.knots20260210']
    ]);
  });

  test('letters and edition names do not count', () => {
    assertSame([
      ['1.5.3', '1.5.3Q'], // Coldcard
      ['6.6.2X', '6.6.2QX'],
      ['7.14.3-BTC only', '7.14.3'], // KeepKey
      ['4.21.0', '4.21.0-btc'], // OneKey
      ['2.0.4-btc', '2.0.4-cypherpunk'], // Keystone
      ['0.8.7-pi4', '0.8.7'], // SeedSigner
      ['0.8.7-pi4', '0.8.7-pi02w'],
      ['26.08.0 - m5stickv', '26.08.0'], // Krux
      ['9.29.0 - Multi', '9.29.0'], // BitBox
      ['9.29.0 - Multi', '9.29.0-Btc-Only'],
      ['0.6.3341 (Multi)', '0.6.3341'], // Cypherock
      ['2.13.0-BTC only (Revision A+B)', '2.13.0'], // Trezor Safe 3
      ['2.13.2 - T2B1', '2.13.2'], // Trezor model names
      ['2.13.2 (T3B1)', '2.13.2'],
      ['7.10.0-base', '7.10.0'],
      ['0.50.1', '0.50.1-FDROID'], // Unstoppable
      ['v2.16.7.bdd9', '2.16.7'], // D'CENT
      ['2.16.7.5dd9', '2.16.7'],
      ['0.9.9-4a', '0.9.9-4'] // Verus
    ]);
    assertOrder([['1.5.2Q', '1.5.3Q'], ['7.14.2', '7.14.3-BTC only']]);
  });

  test('text before the version does not hide the numbers after it', () => {
    assertOrder([['fw-v0.3.3', 'fw-v0.3.4']]); // Portal
  });

  test('a slash inside a label does not hide the version', () => {
    assertSame([['26.08.0 - Yahboom/Cube /Wonder', '26.08.0 - TZT/EmbedFire/K-Pro']]); // Krux
    assertOrder([['26.04.0 - Yahboom/Cube /Wonder', '26.08.0']]);
    assert.equal(getVersionMajor('26.08.0 - Yahboom/Cube /Wonder'), 26);
  });

  test('a test version is older than its final release', () => {
    assertOrder([
      ['16.0rc1', '16.0'], // Liana
      ['2.0.0rc3', '2.0.0'], // Bitcoin Safe
      ['0.6.0a2', '0.6.0'],
      ['fw-v0.3.4b1', 'fw-v0.3.4'], // Portal's prefix
      ['fw-v0.3.4a2', 'fw-v0.3.4'],
      ['release-1.2b1', 'release-1.2'],
      ['4.6.0b1', '4.6.0'], // Electrum
      ['2.5.0-pre1', '2.5.0'], // Specter
      ['7.14.1 - Pre-Release', '7.14.1'], // KeepKey
      ['1.5.0-beta1', '1.5.0'], // Passport Prime
      ['2.4.0-beta-7', '2.4.0'], // Passport
      ['0.0.2-alpha', '0.0.2'], // BitcoinMRE
      ['0.5.2048-test', '0.5.2048'], // Cypherock
      ['1.3.0-3-testnet', '1.3.0-3'], // Verus
      ['29.5.knots20260508rc1', '29.5.knots20260508'], // Bitcoin Knots
      ['29.5.1.knots20260508rc1', '29.5.1.knots20260508'],
      ['29.2.knots20251104rc1', '29.2.knots20251110'],
      ['0.17.0.1rc1', '0.17.0.1'], // Bitcoin Core
      ['13.2.6-rc1', '13.2.6'] // Zeus
    ]);
  });

  test('test versions are ordered among themselves and above the release before', () => {
    assertOrder([
      ['32.2rc1', '32.2rc2'], // Bitcoin Core
      ['0.1.0-beta9', '0.1.0-beta11'], // Kiss Signer
      ['2.0.0-rc9', '2.0.0-rc10'],
      ['13.2.3-alpha1', '13.2.3-rc1'], // Zeus
      ['0.6.0a2', '0.6.0b1'],
      ['15.0', '16.0rc1'],
      ['0.17.0', '0.17.0.1rc1'],
      ['1.3.0-2', '1.3.0-3-testnet'],
      ['1.3.0-2', '1.3.0-3rc1']
    ]);
  });

  test('compares partial versions component-by-component, missing parts default to 0', () => {
    assert.equal(compareVersions('1.2', '1.2.0'), 0);
    assert.equal(compareVersions('1.2', '1.2.1'), 1);
  });
});

// ---- getVersionMajor ---------------------------------------------------

describe('getVersionMajor', () => {
  test('returns the first numeric component', () => {
    assert.equal(getVersionMajor('29.0'), 29);
    assert.equal(getVersionMajor('30.1.2'), 30);
    assert.equal(getVersionMajor('v12.3'), 12);
    assert.equal(getVersionMajor('refs/tags/v29.1'), 29);
  });
});

// ---- findHighestVerificationInMajor ------------------------------------

describe('findHighestVerificationInMajor', () => {
  function makeEntry(version) {
    return { version, verification: { id: version } };
  }

  test('picks the highest verification within the same major line', () => {
    const verifications = [
      makeEntry('30.0'),
      makeEntry('29.0'),
      makeEntry('29.1'),
    ];

    const highest = findHighestVerificationInMajor(verifications, '29.2');
    assert.equal(highest.version, '29.1');
  });

  test('returns null when no verification exists for the target major line', () => {
    const verifications = [makeEntry('29.0'), makeEntry('29.1')];
    assert.equal(findHighestVerificationInMajor(verifications, '30.0'), null);
  });

  test('treats 29.1 as newer than 29.0 within the same major line', () => {
    const verifications = [makeEntry('29.0'), makeEntry('30.0')];
    assert.equal(
      compareVersions(
        findHighestVerificationInMajor(verifications, '29.1').version,
        '29.1'
      ),
      1
    );
  });
});

// ---- groupVerificationsByAppIdAndSortByVersion --------------------------

describe('groupVerificationsByAppIdAndSortByVersion', () => {
  test('puts the highest version first, whatever was published last', () => {
    const versions = ['1.3.0', '1.3.0-3', '1.3.0-3-testnet', '1.3.0-1'];
    const events = versions.map((version, i) => makeEvent({
      created_at: 1000 + i,
      tags: [['i', 'veruswallet'], ['version', version]]
    }));

    const sorted = groupVerificationsByAppIdAndSortByVersion(events).get('veruswallet');
    assert.deepEqual(
      sorted.map((entry) => entry.version),
      ['1.3.0-3', '1.3.0-3-testnet', '1.3.0-1', '1.3.0']
    );
  });
});

// ---- getFirstTagValue ----------------------------------------------------

describe('getFirstTagValue', () => {
  test('returns the first matching tag value', () => {
    const event = makeEvent({ tags: [['x', 'first'], ['x', 'second']] });
    assert.equal(getFirstTagValue(event, 'x'), 'first');
  });

  test('returns the provided default when the tag is missing', () => {
    const event = makeEvent({ tags: [['i', 'foo']] });
    assert.equal(getFirstTagValue(event, 'x'), '');
    assert.equal(getFirstTagValue(event, 'x', null), null);
    assert.equal(getFirstTagValue(event, 'x', 'fallback'), 'fallback');
  });
});

// ---- groupVerificationsByAppIdAndSortByVersion --------------------------

describe('groupVerificationsByAppIdAndSortByVersion', () => {
  test('groups by appId and sorts each group by version desc', () => {
    const verifications = [
      makeVerification({ appId: 'a', platform: 'android', version: '1.0.0', created_at: 10 }),
      makeVerification({ appId: 'a', platform: 'android', version: '2.0.0', created_at: 5 }),
      makeVerification({ appId: 'b', platform: 'linux', version: 'v1.5.0', created_at: 1 }),
    ];

    const grouped = groupVerificationsByAppIdAndSortByVersion(verifications);

    assert.deepEqual([...grouped.keys()].sort(), ['a', 'b']);
    assert.equal(grouped.get('a')[0].version, '2.0.0');
    assert.equal(grouped.get('a')[1].version, '1.0.0');
    // "v" prefix is stripped on the stored .version field.
    assert.equal(grouped.get('b')[0].version, '1.5.0');
  });

  test('breaks version ties by created_at desc', () => {
    const older = makeVerification({ appId: 'a', platform: 'android', version: '1.0.0', created_at: 100, id: 'older' });
    const newer = makeVerification({ appId: 'a', platform: 'android', version: '1.0.0', created_at: 200, id: 'newer' });

    const grouped = groupVerificationsByAppIdAndSortByVersion([older, newer]);

    assert.equal(grouped.get('a')[0].verification.id, 'newer');
    assert.equal(grouped.get('a')[1].verification.id, 'older');
  });
});

// ---- groupVerificationsByScriptPlatform / scriptCoversBuild ------------

describe('groupVerificationsByScriptPlatform', () => {
  const wrap = (v) => ({ verification: v, version: getFirstTagValue(v, 'version') });

  test('gives each desktop OS its own group, newest first', () => {
    // Specter 2.5.0 (GitLab #1054): the newest script was the Windows one,
    // and it was used for the Linux build too.
    const grouped = groupVerificationsByAppIdAndSortByVersion([
      makeVerification({ appId: 'specter', platform: 'linux', version: '2.4.0', created_at: 100, id: 'linux' }),
      makeVerification({ appId: 'specter', platform: 'windows', version: '2.4.0', created_at: 200, id: 'windows' }),
      makeVerification({ appId: 'specter', platform: 'linux', version: '2.3.0', created_at: 300, id: 'old-linux' }),
    ]).get('specter');

    const groups = groupVerificationsByScriptPlatform(grouped);

    assert.deepEqual(groups.map(g => g.map(e => e.verification.id)), [['windows'], ['linux', 'old-linux']]);
  });

  test('drops legacy-tagged scripts when the app has an OS-specific one', () => {
    const groups = groupVerificationsByScriptPlatform([
      wrap(makeVerification({ appId: 'specter', platform: 'linux', version: '2.4.0', id: 'linux' })),
      wrap(makeVerification({ appId: 'specter', platform: 'desktop', version: '2.3.0', id: 'desktop' })),
    ]);

    assert.deepEqual(groups.map(g => g.map(e => e.verification.id)), [['linux']]);
  });

  test('keeps legacy-tagged scripts as one group when nothing else exists', () => {
    const groups = groupVerificationsByScriptPlatform([
      wrap(makeVerification({ appId: 'passport', platform: 'hardware', version: '2.0.0', id: 'new' })),
      wrap(makeVerification({ appId: 'passport', platform: 'hardware', version: '1.0.0', id: 'old' })),
    ]);

    assert.deepEqual(groups.map(g => g.map(e => e.verification.id)), [['new', 'old']]);
  });

  test('keeps the app as one group when its newest verification is tagged "desktop"', () => {
    // Blockstream Green: 3.7.0 was published as "desktop", 3.6.0 as "linux".
    // The 3.6.0 script must not rebuild 3.7.0.
    const grouped = groupVerificationsByAppIdAndSortByVersion([
      makeVerification({ appId: 'blockstreamgreen', platform: 'linux', version: '3.6.0', created_at: 100, id: 'linux-3.6.0' }),
      makeVerification({ appId: 'blockstreamgreen', platform: 'desktop', version: '3.7.0', created_at: 200, id: 'desktop-3.7.0' }),
    ]).get('blockstreamgreen');

    const groups = groupVerificationsByScriptPlatform(grouped);

    assert.deepEqual(groups.map(g => g.map(e => e.verification.id)), [['desktop-3.7.0', 'linux-3.6.0']]);
    assert.equal(findHighestVerificationInMajor(groups[0], '3.7.0').verification.id, 'desktop-3.7.0');
  });

  test('returns no groups for no verifications', () => {
    assert.deepEqual(groupVerificationsByScriptPlatform([]), []);
  });
});

describe('scriptCoversBuild', () => {
  test('a desktop OS script builds only its own OS', () => {
    assert.equal(scriptCoversBuild('windows', 'x86_64-linux-gnu'), false);
    assert.equal(scriptCoversBuild('windows', 'x86_64-windows'), true);
    assert.equal(scriptCoversBuild('linux', 'x86_64-linux-gnu'), true);
    assert.equal(scriptCoversBuild('linux', 'arm64-macos'), false);
  });

  test('an architecture that names no OS goes to the script', () => {
    assert.equal(scriptCoversBuild('windows', 'x86_64'), true);
    assert.equal(scriptCoversBuild('linux', undefined), true);
  });

  test('legacy tags cover every build', () => {
    assert.equal(scriptCoversBuild('desktop', 'x86_64-linux-gnu'), true);
    assert.equal(scriptCoversBuild('hardware', 'x86_64-windows'), true);
  });
});

// ---- getAppIdsFromVerifications ----------------------------------------

describe('getAppIdsFromVerifications', () => {
  test('returns a deduplicated list of appIds', () => {
    const wrapped = [
      { verification: makeVerification({ appId: 'a', platform: 'android', version: '1' }) },
      { verification: makeVerification({ appId: 'b', platform: 'android', version: '1' }) },
      { verification: makeVerification({ appId: 'a', platform: 'android', version: '2' }) },
    ];

    assert.deepEqual(getAppIdsFromVerifications(wrapped).sort(), ['a', 'b']);
  });

  test('returns an empty array when given an empty input', () => {
    assert.deepEqual(getAppIdsFromVerifications([]), []);
  });
});

// ---- getFileAttachmentIDsForVerificationEvent --------------------------

describe('getFileAttachmentIDsForVerificationEvent', () => {
  test('returns only 64-char ids', () => {
    const event = makeEvent({
      tags: [
        ['file-attachment', HASH_A],
        ['file-attachment', TOO_SHORT],
        ['file-attachment', HASH_B],
        ['other', HASH_C]
      ]
    });
    assert.deepEqual(getFileAttachmentIDsForVerificationEvent(event), [HASH_A, HASH_B]);
  });

  test('returns an empty array when no file-attachment tags exist', () => {
    const event = makeEvent({ tags: [['i', 'foo']] });
    assert.deepEqual(getFileAttachmentIDsForVerificationEvent(event), []);
  });
});

// ---- filterAssetsWithoutVerification -----------------------------------

describe('filterAssetsWithoutVerification', () => {
  test('keeps assets whose primary hash is missing from the verifications map', () => {
    const asset = makeAsset({ appId: 'a', platform: 'linux', hashes: [HASH_A] });
    const verifications = new Map();

    assert.deepEqual(
      filterAssetsWithoutVerification([asset], verifications).map(a => a),
      [asset]
    );
  });

  test('skips assets that already have a verification by hash', () => {
    const asset = makeAsset({ appId: 'a', platform: 'linux', hashes: [HASH_A] });
    const verifications = new Map([[HASH_A, [makeVerification({ appId: 'a', platform: 'linux', version: '1' })]]]);

    assert.deepEqual(filterAssetsWithoutVerification([asset], verifications), []);
  });

  test('deduplicates assets sharing the same primary hash', () => {
    const a1 = makeAsset({ appId: 'a', platform: 'linux', hashes: [HASH_A] });
    const a2 = makeAsset({ appId: 'a', platform: 'linux', hashes: [HASH_A] });

    const result = filterAssetsWithoutVerification([a1, a2], new Map());
    assert.equal(result.length, 1);
  });

  test('uses x[1] as primary hash for split Android assets and accepts both indexes as verified', () => {
    const splitAsset = makeAsset({ appId: 'a', platform: 'android', hashes: [HASH_A /* zip */, HASH_B /* apk */] });
    const verifiedByApkHash = new Map([[HASH_B, [makeVerification({ appId: 'a', platform: 'android', version: '1' })]]]);
    const verifiedByZipHash = new Map([[HASH_A, [makeVerification({ appId: 'a', platform: 'android', version: '1' })]]]);

    assert.deepEqual(filterAssetsWithoutVerification([splitAsset], verifiedByApkHash), []);
    assert.deepEqual(filterAssetsWithoutVerification([splitAsset], verifiedByZipHash), []);
  });

  test('honours DEBUG_APP_IDS.forceRebuild', () => {
    const asset = makeAsset({ appId: 'com.example', platform: 'linux', version: '1.2.3', hashes: [HASH_A] });
    const verifications = new Map([[HASH_A, [makeVerification({ appId: 'com.example', platform: 'linux', version: '1.2.3' })]]]);

    DEBUG_APP_IDS.forceRebuild = [{ appId: 'com.example', version: '1.2.3' }];
    try {
      assert.deepEqual(filterAssetsWithoutVerification([asset], verifications), [asset]);
    } finally {
      DEBUG_APP_IDS.forceRebuild = [];
    }
  });

  test('skips assets that have no usable 64-char hash', () => {
    const asset = makeAsset({ appId: 'a', platform: 'linux', hashes: [TOO_SHORT] });
    assert.deepEqual(filterAssetsWithoutVerification([asset], new Map()), []);
  });

  test('bundle is verified only when a verification lists every file hash', () => {
    const bundle = makeEvent({
      kind: assetBundleRegistrationKind,
      tags: [
        ['i', 'a'],
        ['platform', 'linux'],
        ['version', '1.0.0'],
        ['x', HASH_A, 'extra.bin'],
        ['x', HASH_B, 'main.bin'],
      ],
    });
    const partial = new Map([[HASH_B, [makeVerification({
      appId: 'a',
      platform: 'linux',
      version: '1',
      extraTags: [['x', HASH_B]],
    })]]]);
    const full = new Map([[HASH_A, [makeVerification({
      appId: 'a',
      platform: 'linux',
      version: '1',
      extraTags: [['x', HASH_A], ['x', HASH_B]],
    })]]]);

    assert.deepEqual(filterAssetsWithoutVerification([bundle], partial), [bundle]);
    assert.deepEqual(filterAssetsWithoutVerification([bundle], full), []);
  });
});

describe('getAssetFileEntries', () => {
  test('parses bundle x tags with filenames', () => {
    const bundle = makeAsset({
      kind: assetBundleRegistrationKind,
      appId: 'a',
      platform: 'linux',
      hashes: [HASH_A, HASH_B],
      fileName: ['a.apk', 'b.dat'],
    });
    assert.deepEqual(getAssetFileEntries(bundle), [
      { hash: HASH_A, fileName: 'a.apk' },
      { hash: HASH_B, fileName: 'b.dat' },
    ]);
  });
});

describe('pickScriptBinaryEntry', () => {
  test('picks apk by filename regardless of x tag order', () => {
    const bundle = makeEvent({
      kind: assetBundleRegistrationKind,
      tags: [
        ['i', 'a'],
        ['platform', 'android'],
        ['version', '1.0.0'],
        ['x', HASH_A, 'readme.txt'],
        ['x', HASH_B, 'app.apk'],
      ],
    });
    assert.equal(pickScriptBinaryEntry(bundle).hash, HASH_B);
  });
});

describe('getAssetBundleDedupKey', () => {
  test('is stable regardless of x tag order', () => {
    const forward = makeEvent({
      kind: assetBundleRegistrationKind,
      tags: [
        ['x', HASH_A, 'a.bin'],
        ['x', HASH_B, 'b.bin'],
      ],
    });
    const reverse = makeEvent({
      kind: assetBundleRegistrationKind,
      tags: [
        ['x', HASH_B, 'b.bin'],
        ['x', HASH_A, 'a.bin'],
      ],
    });
    assert.equal(getAssetBundleDedupKey(forward), getAssetBundleDedupKey(reverse));
  });
});

// ---- scriptContainsSudo ------------------------------------------------

describe('scriptContainsSudo', () => {
  const asEvent = (text) => ({ content: Buffer.from(text, 'utf8').toString('base64') });

  test('detects sudo as a standalone word', () => {
    assert.equal(scriptContainsSudo(asEvent('#!/bin/bash\nsudo apt update')), true);
    assert.equal(scriptContainsSudo(asEvent('echo done && sudo rm -rf /opt/foo')), true);
  });

  test('does not match sudo as a substring of another word', () => {
    assert.equal(scriptContainsSudo(asEvent('echo sudoku')), false);
    assert.equal(scriptContainsSudo(asEvent('PSEUDOSUDOX=1')), false);
  });

  test('returns false for a script with no sudo at all', () => {
    assert.equal(scriptContainsSudo(asEvent('echo hello world')), false);
  });
});

// ---- getCombinationsFromAppInfo ---------------------------------------

describe('getCombinationsFromAppInfo', () => {
  test('returns one entry per arch/type combination', () => {
    const appInfo = {
      desktop: {
        'com.example': {
          builds: [
            { arch: 'x86_64', types: { release: ['*.tar.gz'], debug: ['*.tar'] } },
            { arch: 'arm64', types: { release: ['*.tar.gz'] } }
          ]
        }
      }
    };
    const combos = getCombinationsFromAppInfo(appInfo, 'desktop', 'com.example');
    assert.equal(combos.length, 3);
    assert.deepEqual(combos[0], { architecture: 'x86_64', type: 'release', patterns: ['*.tar.gz'] });
  });

  test('emits a single combination with undefined type when "types" is missing', () => {
    const appInfo = { desktop: { 'com.example': { builds: [{ arch: 'x86_64' }] } } };
    const combos = getCombinationsFromAppInfo(appInfo, 'desktop', 'com.example');
    assert.deepEqual(combos, [{ architecture: 'x86_64', type: undefined, patterns: undefined }]);
  });

  test('returns null when the app has no builds config', () => {
    assert.equal(getCombinationsFromAppInfo({ desktop: {} }, 'desktop', 'missing'), null);
    assert.equal(getCombinationsFromAppInfo({}, 'desktop', 'missing'), null);
  });
});

// ---- findArchAndTypeForFile -------------------------------------------

describe('findArchAndTypeForFile', () => {
  test('returns the only combination directly when there is just one', () => {
    const appInfo = {
      desktop: {
        'com.example': {
          builds: [{ arch: 'x86_64', types: { release: ['*.tar.gz'] } }]
        }
      }
    };
    assert.deepEqual(
      findArchAndTypeForFile(appInfo, 'desktop', 'com.example', 'whatever.bin'),
      { architecture: 'x86_64', type: 'release' }
    );
  });

  test('disambiguates by glob pattern when multiple combinations exist', () => {
    const appInfo = {
      desktop: {
        'com.example': {
          builds: [
            { arch: 'x86_64', types: { release: ['*-x86_64.tar.gz'], debug: ['*-x86_64.zip'] } },
            { arch: 'arm64', types: { release: ['*-arm64.tar.gz'] } }
          ]
        }
      }
    };
    assert.deepEqual(
      findArchAndTypeForFile(appInfo, 'desktop', 'com.example', 'app-x86_64.zip'),
      { architecture: 'x86_64', type: 'debug' }
    );
    assert.deepEqual(
      findArchAndTypeForFile(appInfo, 'desktop', 'com.example', 'app-arm64.tar.gz'),
      { architecture: 'arm64', type: 'release' }
    );
  });

  test('returns null when no pattern matches', () => {
    const appInfo = {
      desktop: {
        'com.example': {
          builds: [
            { arch: 'x86_64', types: { release: ['*.tar.gz'] } },
            { arch: 'arm64', types: { release: ['*.zip'] } }
          ]
        }
      }
    };
    assert.equal(findArchAndTypeForFile(appInfo, 'desktop', 'com.example', 'app.exe'), null);
  });

  test('returns null when there is no build config at all', () => {
    assert.equal(findArchAndTypeForFile({}, 'desktop', 'missing', 'foo.tar'), null);
  });
});

// ---- getScriptsToReproduce / getNewerScriptToReproduce ----------------

describe('isFallbackScript', () => {
  const candidate = (id, name, signer, content = id) => ({
    verification: makeVerification({ appId: 'a', platform: 'android', version: id, created_at: 1, id: signer }),
    buildShFileEvent: makeEvent({ id, content, tags: [['name', name]] })
  });
  const fallbacks = candidates => candidates.filter(c => isFallbackScript(candidates, c)).map(c => c.buildShFileEvent.id);

  test('is true for every script but the first', () => {
    assert.deepEqual(fallbacks([candidate('v3', 'a-v3'), candidate('v2', 'a-v2'), candidate('v1', 'a-v1')]), ['v2', 'v1']);
  });

  test('is false for the newest script uploaded again or attached twice', () => {
    assert.deepEqual(fallbacks([candidate('v3', 'a-v3', 's', 'new'), candidate('v3-again', 'a-v3', 's', 'new'), candidate('v2', 'a-v2', 's', 'old')]), ['v2']);
    assert.deepEqual(fallbacks([candidate('v3', 'a-v3', 's', ''), candidate('v3', 'a-v3', 's', ''), candidate('v2', 'a-v2', 's', '')]), ['v2']);
  });

  // Green and Unstoppable: the F-Droid files have their own script.
  test('the newest script that fits the signer of the file is not a fallback', async () => {
    const green = [
      candidate('fdroid-new', 'greenfdroid-v0.3.0_build', 'fdroid'),
      candidate('play-new', 'greenandroid-v0.5.1_build', 'play'),
      candidate('fdroid-old', 'greenfdroid-v0.2.7_build', 'fdroid'),
      candidate('play-old', 'greenandroid-v0.4.4_build', 'play'),
    ];
    for (const signer of ['fdroid', 'play']) {
      const selected = await selectCandidatesBySigner(green, signer, async v => v.id, 3);
      assert.deepEqual(selected.map(c => c.buildShFileEvent.id), [`${signer}-new`, `${signer}-old`]);
      assert.deepEqual(fallbacks(selected), [`${signer}-old`]);
    }
  });
});

describe('getScriptsToReproduce', () => {
  function makeCandidate({ appId, platform, version, created_at, id }) {
    return {
      verification: makeVerification({ appId, platform, version, created_at, id }),
      buildShFileEvent: makeEvent({ id: `bs-${id}` })
    };
  }

  test('filters by appId and platform, sorted by created_at desc, limited to 3', () => {
    const candidates = [
      makeCandidate({ appId: 'a', platform: 'linux', version: '1', created_at: 10, id: '1' }),
      makeCandidate({ appId: 'a', platform: 'linux', version: '2', created_at: 30, id: '2' }),
      makeCandidate({ appId: 'a', platform: 'linux', version: '3', created_at: 20, id: '3' }),
      makeCandidate({ appId: 'a', platform: 'linux', version: '4', created_at: 40, id: '4' }),
      makeCandidate({ appId: 'a', platform: 'android', version: '5', created_at: 99, id: 'wrong-platform' }),
      makeCandidate({ appId: 'b', platform: 'linux', version: '6', created_at: 99, id: 'wrong-app' }),
    ];

    const result = getScriptsToReproduce(candidates, 'a', 'linux');
    assert.equal(result.length, 3);
    assert.deepEqual(result.map(r => r.verification.id), ['4', '2', '3']);
  });

  test('takes an explicit limit, e.g. no limit before signer filtering', () => {
    const candidates = [1, 2, 3, 4, 5].map(n =>
      makeCandidate({ appId: 'a', platform: 'android', version: String(n), created_at: n, id: String(n) }));
    assert.equal(getScriptsToReproduce(candidates, 'a', 'android', Infinity).length, 5);
    assert.equal(getScriptsToReproduce(candidates, 'a', 'android', 1)[0].verification.id, '5');
  });

  test('returns an empty array when no candidate matches', () => {
    assert.deepEqual(getScriptsToReproduce([], 'a', 'linux'), []);
  });

  test('keeps only the newest script for an app without script fallback', () => {
    const candidates = ['onekey.classic.1s', 'onekey.pro', 'specter.shield', 'wannabit.io.cosmostaion', 'com.cypherstack.stackwallet', 'onl.coconut.wallet', 'passportb2', 'cash.p.terminal', 'com.tangem.wallet', 'arcbtc.lnbits.hww', 'com.shapeshift.droid_shapeshift', 'a'].flatMap(appId => [1, 2, 3, 4].map(n =>
      makeCandidate({ appId, platform: 'hardware', version: String(n), created_at: n, id: `${appId}-${n}` })));
    // The two OneKey devices, Specter Shield, Cosmostation, Stack Wallet, Coconut Wallet, Passport Core, P.CASH, Tangem, the LNbits hardware wallet and ShapeShift, as config.mjs lists them.
    assert.deepEqual(getScriptsToReproduce(candidates, 'onekey.classic.1s', 'hardware').map(r => r.verification.id), ['onekey.classic.1s-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'onekey.pro', 'hardware').map(r => r.verification.id), ['onekey.pro-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'specter.shield', 'hardware').map(r => r.verification.id), ['specter.shield-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'wannabit.io.cosmostaion', 'hardware').map(r => r.verification.id), ['wannabit.io.cosmostaion-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'com.cypherstack.stackwallet', 'hardware').map(r => r.verification.id), ['com.cypherstack.stackwallet-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'onl.coconut.wallet', 'hardware').map(r => r.verification.id), ['onl.coconut.wallet-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'passportb2', 'hardware').map(r => r.verification.id), ['passportb2-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'cash.p.terminal', 'hardware').map(r => r.verification.id), ['cash.p.terminal-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'com.tangem.wallet', 'hardware').map(r => r.verification.id), ['com.tangem.wallet-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'arcbtc.lnbits.hww', 'hardware').map(r => r.verification.id), ['arcbtc.lnbits.hww-4']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'com.shapeshift.droid_shapeshift', 'hardware').map(r => r.verification.id), ['com.shapeshift.droid_shapeshift-4']);
    // Also when the caller asks for every script.
    assert.equal(getScriptsToReproduce(candidates, 'onekey.pro', 'hardware', Infinity).length, 1);
    // Every other app keeps its three scripts.
    assert.deepEqual(getScriptsToReproduce(candidates, 'a', 'hardware').map(r => r.verification.id), ['a-4', 'a-3', 'a-2']);
    assert.deepEqual(getScriptsToReproduce(candidates, 'a', 'hardware', 3, ['a']).map(r => r.verification.id), ['a-4']);
  });

  test('an app without script fallback keeps every verification with the newest script', async () => {
    const appId = 'com.cypherstack.stackwallet';
    const candidate = (id, created_at, script) => ({
      verification: makeVerification({ appId, platform: 'android', version: id, created_at, id }),
      buildShFileEvent: makeEvent({ id: script })
    });
    // Google Play and GitHub sign with different keys, and one script covers both.
    const signers = { play: 'google', github: 'developer', old: 'developer' };
    const candidates = [candidate('old', 1, 'v1'), candidate('github', 2, 'v2'), candidate('play', 3, 'v2')];
    const kept = getScriptsToReproduce(candidates, appId, 'android', Infinity);
    assert.deepEqual(kept.map(r => r.verification.id), ['play', 'github']);
    for (const signer of ['google', 'developer']) {
      const selected = await selectCandidatesBySigner(kept, signer, async v => signers[v.id], 3);
      assert.deepEqual(selected.map(r => r.buildShFileEvent.id), ['v2']);
    }
    // With a limit, without a signer match, the script comes once.
    assert.deepEqual(getScriptsToReproduce(candidates, appId, 'android').map(r => r.verification.id), ['play']);
  });

  test('the newest script uploaded twice counts as one script, for both signers', async () => {
    const appId = 'com.tangem.wallet';
    const candidate = (id, created_at, script, content) => ({
      verification: makeVerification({ appId, platform: 'android', version: id, created_at, id }),
      buildShFileEvent: makeEvent({ id: script, content })
    });
    // Tangem: v0.6.1 was uploaded with the Google Play result and again with the GitHub one.
    const signers = { play: 'google', github: 'developer', old: 'google' };
    const candidates = [candidate('old', 1, 'v0.5.2', 'old'), candidate('play', 2, 'v0.6.1-play', 'new'), candidate('github', 3, 'v0.6.1-github', 'new')];
    const kept = getScriptsToReproduce(candidates, appId, 'android', Infinity);
    assert.deepEqual(kept.map(r => r.verification.id), ['github', 'play']);
    for (const signer of ['google', 'developer']) {
      const selected = await selectCandidatesBySigner(kept, signer, async v => signers[v.id], 3);
      assert.deepEqual(selected.map(r => r.buildShFileEvent.id), ['v0.6.1-github']);
    }
    // Two different scripts without content are not the same script.
    const empty = [candidate('play', 2, 'v1', ''), candidate('github', 3, 'v2', '')];
    assert.deepEqual(getScriptsToReproduce(empty, appId, 'android', Infinity).map(r => r.verification.id), ['github']);
    // An app with script fallback keeps both uploads.
    assert.deepEqual(getScriptsToReproduce(candidates, appId, 'android', Infinity, []).map(r => r.buildShFileEvent.id), ['v0.6.1-github', 'v0.6.1-play', 'v0.5.2']);
  });
});

describe('filterVerificationsWithBuildScripts', () => {
  const fileId = n => String(n).repeat(64);
  // Verification n attaches script n; `extraFiles` adds attachments to the newest one.
  const scripts = async (appId, returned, extraFiles = []) => {
    const verifications = [1, 2, 3].map(n => ({
      id: `${appId}-${n}`, pubkey: 'p', created_at: n,
      tags: [['i', appId], ['platform', 'hardware'], ['file-attachment', fileId(n)],
        ...(n === 3 ? extraFiles.map(file => ['file-attachment', fileId(file)]) : [])]
    }));
    const found = await filterVerificationsWithBuildScripts(
      new Map([['h', verifications]]),
      { fetchFileEvents: async () => returned.map(n => ({ id: fileId(n), tags: [['name', `v${n}_build`], ['extension', 'sh']] })) }
    );
    return getScriptsToReproduce(found, appId, 'hardware').map(r => r.verification.id);
  };

  test('an older script does not pass for the newest when the relays leave out a file', async () => {
    for (const appId of ['onekey.classic.1s', 'onekey.pro', 'specter.shield', 'wannabit.io.cosmostaion', 'com.cypherstack.stackwallet', 'onl.coconut.wallet', 'passportb2', 'cash.p.terminal', 'com.tangem.wallet', 'arcbtc.lnbits.hww', 'com.shapeshift.droid_shapeshift']) {
      assert.deepEqual(await scripts(appId, [1, 2, 3]), [`${appId}-3`]);
      // The newest script is missing: no script this round, not the one before it.
      assert.deepEqual(await scripts(appId, [1, 2]), []);
      assert.deepEqual(await scripts(appId, []), []);
      // A file missing from an older verification does not hold back the newest script.
      assert.deepEqual(await scripts(appId, [2, 3]), [`${appId}-3`]);
      assert.deepEqual(await scripts(appId, [1, 3]), [`${appId}-3`]);
      // Nor does another file missing from the newest verification, when its script came.
      assert.deepEqual(await scripts(appId, [1, 2, 3], [7]), [`${appId}-3`]);
      assert.deepEqual(await scripts(appId, [1, 2], [7]), []);
    }
    // Every other app takes what the relays return.
    assert.deepEqual(await scripts('a', [1, 2, 3]), ['a-3', 'a-2', 'a-1']);
    assert.deepEqual(await scripts('a', [1, 2]), ['a-2', 'a-1']);
    assert.deepEqual(await scripts('a', [1, 2], [7]), ['a-2', 'a-1']);
  });
});

// ---- findFileRecursively -------------------------------------------------

describe('findFileRecursively', () => {
  test('returns null when the directory does not exist', () => {
    assert.equal(findFileRecursively('/nonexistent/path/for/tests', 'foo.txt'), null);
  });

  test('finds a file in a nested subdirectory', () => {
    const root = makeTempDir('find-file');
    const nested = path.join(root, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const target = path.join(nested, 'COMPARISON_RESULTS.yaml');
    fs.writeFileSync(target, 'verdict: reproducible\n');

    assert.equal(findFileRecursively(root, 'COMPARISON_RESULTS.yaml'), target);
    assert.equal(findFileRecursively(root, 'missing.yaml'), null);
  });
});

// ---- calculateFileHash ---------------------------------------------------

describe('calculateFileHash', () => {
  test('returns the SHA-256 hex digest of the file contents', async () => {
    const file = new File(['hello build server'], 'sample.txt', { type: 'text/plain' });
    const hash = await calculateFileHash(file);
    assert.equal(hash, '09034d0dcabb7c9ed525938a367580431837458d5c49b67b8a25101cc5f85526');
  });
});

// ---- saveScriptFromEventMakeExecutable -----------------------------------

describe('saveScriptFromEventMakeExecutable', () => {
  test('writes decoded script content and marks the file executable', () => {
    const dir = makeTempDir('save-script');
    const filePath = path.join(dir, 'build.sh');
    const scriptText = '#!/bin/bash\necho reproducible\n';
    const fileEvent = { content: Buffer.from(scriptText, 'utf8').toString('base64') };

    saveScriptFromEventMakeExecutable(fileEvent, filePath);

    assert.equal(fs.readFileSync(filePath, 'utf8'), scriptText);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o755);
  });
});

// ---- removeDirectoryRecursive / createCompilationDirectory ---------------

describe('removeDirectoryRecursive', () => {
  test('refuses to delete paths outside the allowed build directories', () => {
    const outsideDir = path.join('/tmp', `build-server-outside-${Date.now()}`);
    fs.mkdirSync(outsideDir, { recursive: true });
    try {
      removeDirectoryRecursive(outsideDir);
      assert.ok(fs.existsSync(outsideDir));
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('refuses to delete the debug build base directory itself', () => {
    removeDirectoryRecursive(debugBuildDir);
    assert.ok(fs.existsSync(debugBuildDir));
  });

  test('deletes a nested directory under the debug build base', () => {
    const dir = makeTempDir('remove');
    const nested = path.join(dir, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'artifact.bin'), 'data');

    removeDirectoryRecursive(nested);

    assert.equal(fs.existsSync(nested), false);
    assert.ok(fs.existsSync(dir));
  });
});

describe('createCompilationDirectory', () => {
  test('replaces an existing directory with a fresh empty one', () => {
    const dir = makeTempDir('compile');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'stale');

    createCompilationDirectory(dir);

    assert.ok(fs.existsSync(dir));
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});
