import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  shortenNpub,
  getAppInfoFromEventInfo,
  getMaxAssetVersion,
  getLastVerificationStatusForAppId,
  getWeightForAppFromAssetInformation,
  isSamePlatform,
  getFileAttachmentIDsForVerificationEvent,
  showSiteAdminMenuItems,
} from '../../src/verifications_utils.mjs';
import {
  assetRegistrationKind,
  siteAdminPubkeys,
  verificationKind,
} from '../../src/nostr-constants.mjs';
import { HASH_A, HASH_B, HASH_C, makeAsset, makeEvent, makeVerification } from './fixtures.mjs';

const ATTACHMENT_ID_A = 'a'.repeat(64);
const ATTACHMENT_ID_B = 'b'.repeat(64);

describe('shortenNpub', () => {
  test('returns short values unchanged', () => {
    assert.equal(shortenNpub('npub1short'), 'npub1short');
    assert.equal(shortenNpub(null), null);
    assert.equal(shortenNpub(''), '');
  });

  test('truncates long npubs with ellipsis', () => {
    const npub = 'npub1' + 'x'.repeat(50);
    const shortened = shortenNpub(npub);
    assert.match(shortened, /^npub1.{0,6}….{6}$/);
    assert.ok(shortened.length < npub.length);
    assert.equal(shortened.slice(0, 10), npub.slice(0, 10));
    assert.equal(shortened.slice(-6), npub.slice(-6));
  });
});

describe('getFileAttachmentIDsForVerificationEvent', () => {
  test('returns 64-character attachment event ids', () => {
    const event = makeEvent({
      tags: [
        ['file-attachment', ATTACHMENT_ID_A],
        ['file-attachment', ATTACHMENT_ID_B],
        ['file-attachment', 'too-short'],
        ['file-attachment', ''],
      ],
    });
    assert.deepEqual(getFileAttachmentIDsForVerificationEvent(event), [
      ATTACHMENT_ID_A,
      ATTACHMENT_ID_B,
    ]);
  });

  test('returns empty array when no attachment tags exist', () => {
    const event = makeEvent({ tags: [['status', 'reproducible']] });
    assert.deepEqual(getFileAttachmentIDsForVerificationEvent(event), []);
  });
});

describe('getAppInfoFromEventInfo', () => {
  test('parses asset registration events', () => {
    const event = makeEvent({
      kind: assetRegistrationKind,
      created_at: 1_700_000_000,
      content: 'Signed APK for review',
      tags: [
        ['i', 'com.example.wallet'],
        ['version', '3.1.0'],
        ['platform', 'android'],
        ['x', HASH_A],
        ['file-name', 'base.apk'],
      ],
    });

    const info = getAppInfoFromEventInfo(event);
    assert.equal(info.isAsset, true);
    assert.equal(info.appId, 'com.example.wallet');
    assert.equal(info.version, '3.1.0');
    assert.equal(info.platform, 'android');
    assert.equal(info.content, 'Signed APK for review');
    assert.equal(info.description, '');
    assert.equal(info.status, '');
    assert.deepEqual(info.appHashes, [HASH_A]);
    assert.equal(info.assetFiles[0].fileName, 'base.apk');
  });

  test('parses verification events with JSON content', () => {
    const event = makeEvent({
      kind: verificationKind,
      created_at: 1_700_000_100,
      content: JSON.stringify({
        description: 'Build verified',
        content: '<p>Reproduced successfully</p>',
      }),
      tags: [
        ['i', 'com.example.wallet'],
        ['version', '3.1.0'],
        ['platform', 'android'],
        ['status', 'reproducible'],
        ['x', HASH_A],
        ['issue-tracker-url', 'https://github.com/org/repo/issues/1'],
      ],
    });

    const info = getAppInfoFromEventInfo(event);
    assert.equal(info.isAsset, false);
    assert.equal(info.description, 'Build verified');
    assert.equal(info.content, '<p>Reproduced successfully</p>');
    assert.equal(info.status, 'reproducible');
    assert.equal(info.url, '');
  });
});

function makeAssetInfo({ verifications = [], assets = [] } = {}) {
  const verificationsMap = new Map();
  const assetsMap = new Map();

  for (const entry of verifications) {
    const hash = entry.tags.find(t => t[0] === 'x')?.[1] || HASH_A;
    if (!verificationsMap.has(hash)) {
      verificationsMap.set(hash, []);
    }
    verificationsMap.get(hash).push(entry);
  }

  for (const entry of assets) {
    const hash = entry.tags.find(t => t[0] === 'x')?.[1] || HASH_B;
    if (!assetsMap.has(hash)) {
      assetsMap.set(hash, []);
    }
    assetsMap.get(hash).push(entry);
  }

  return { verifications: verificationsMap, assets: assetsMap };
}

describe('getMaxAssetVersion', () => {
  test('throws when verifications map is missing', () => {
    assert.throws(
      () => getMaxAssetVersion({ assets: new Map() }),
      /verifications is not defined/,
    );
  });

  test('picks highest semantic version across assets and verifications', () => {
    const info = makeAssetInfo({
      assets: [
        makeEvent({
          kind: assetRegistrationKind,
          created_at: 100,
          tags: [['i', 'com.app'], ['version', '1.9.0'], ['x', HASH_A]],
        }),
      ],
      verifications: [
        makeVerification({
          appId: 'com.app',
          platform: 'android',
          version: '2.0.0',
          created_at: 200,
          extraTags: [['status', 'not_reproducible'], ['x', HASH_A]],
        }),
        makeVerification({
          appId: 'com.app',
          platform: 'android',
          version: '1.10.0',
          created_at: 150,
          extraTags: [['status', 'reproducible'], ['x', HASH_B]],
        }),
      ],
    });

    const result = getMaxAssetVersion(info);
    assert.equal(result.lastVersion, '2.0.0');
    assert.equal(result.lastVerifiedVersion, '1.10.0');
    assert.ok(result.lastVersionDate);
    assert.ok(result.lastVerifiedVersionDate);
  });

  test('names the version by its newest result; a registered file is no result', () => {
    const result = (version, status, created_at, hash) => makeVerification({
      appId: 'com.app', platform: 'hardware', version, created_at, extraTags: [['status', status], ['x', hash]],
    });
    const file = makeEvent({
      kind: assetRegistrationKind, created_at: 900, tags: [['i', 'com.app'], ['version', '3.22.0 - Files'], ['x', HASH_C]],
    });
    const newest = getMaxAssetVersion(makeAssetInfo({
      verifications: [result('3.22.0', 'reproducible', 100, HASH_A), result('3.22.0-BTC only', 'not_reproducible', 200, HASH_B)],
      assets: [file],
    }));
    assert.equal(newest.lastVersion, '3.22.0-BTC only');
    assert.equal(newest.lastVerifiedVersion, '3.22.0');
  });

  test('names the reproduced version by its newest reproducible result, whatever is read first', () => {
    const result = (version, created_at, hash) => makeVerification({
      appId: 'com.app', platform: 'hardware', version, created_at, extraTags: [['status', 'reproducible'], ['x', hash]],
    });
    const universal = result('2.13.1-Universal', 100, HASH_A);
    const btcOnly = result('2.13.1-BTC only', 200, HASH_B);
    for (const verifications of [[universal, btcOnly], [btcOnly, universal]]) {
      const newest = getMaxAssetVersion(makeAssetInfo({ verifications }));
      assert.equal(newest.lastVerifiedVersion, '2.13.1-BTC only');
      assert.equal(newest.lastVersion, '2.13.1-BTC only');
    }
  });

  test('filters by app id when provided', () => {
    const info = makeAssetInfo({
      verifications: [
        makeVerification({
          appId: 'com.keep',
          platform: 'android',
          version: '9.0.0',
          created_at: 300,
          extraTags: [['status', 'reproducible'], ['x', HASH_A]],
        }),
        makeVerification({
          appId: 'com.ignore',
          platform: 'android',
          version: '99.0.0',
          created_at: 400,
          extraTags: [['status', 'reproducible'], ['x', HASH_B]],
        }),
      ],
    });

    const result = getMaxAssetVersion(info, 'com.keep');
    assert.equal(result.lastVersion, '9.0.0');
    assert.equal(result.lastVerifiedVersion, '9.0.0');
  });

  test('returns null versions when no matching events exist', () => {
    const info = makeAssetInfo();
    const result = getMaxAssetVersion(info, 'com.missing');
    assert.equal(result.lastVersion, null);
    assert.equal(result.lastVerifiedVersion, null);
    assert.equal(result.lastVersionDate, null);
    assert.equal(result.lastVerifiedVersionDate, null);
  });

  test('filters by platform when provided', () => {
    const info = makeAssetInfo({
      verifications: [
        makeVerification({
          appId: 'com.app',
          platform: 'android',
          version: '8.0.1',
          created_at: 300,
          extraTags: [['status', 'reproducible'], ['x', HASH_A]],
        }),
        makeVerification({
          appId: 'com.app',
          platform: 'iphone',
          version: '2.0.0',
          created_at: 200,
          extraTags: [['status', 'reproducible'], ['x', HASH_B]],
        }),
      ],
    });

    const android = getMaxAssetVersion(info, 'com.app', 'android');
    assert.equal(android.lastVersion, '8.0.1');
    assert.equal(android.lastVerifiedVersion, '8.0.1');

    const iphone = getMaxAssetVersion(info, 'com.app', 'iphone');
    assert.equal(iphone.lastVersion, '2.0.0');
    assert.equal(iphone.lastVerifiedVersion, '2.0.0');
  });

  test('reports nothing for a platform that shares its app id but has no events', () => {
    // BlueWallet: android and iphone both use appId io.bluewallet.bluewallet,
    // and only android has ever been verified.
    const info = makeAssetInfo({
      verifications: [
        makeVerification({
          appId: 'io.bluewallet.bluewallet',
          platform: 'android',
          version: '8.0.1',
          created_at: 300,
          extraTags: [['status', 'reproducible'], ['x', HASH_A]],
        }),
      ],
      assets: [
        makeEvent({
          kind: assetRegistrationKind,
          created_at: 310,
          tags: [
            ['i', 'io.bluewallet.bluewallet'],
            ['version', '8.0.1'],
            ['platform', 'android'],
            ['x', HASH_B],
          ],
        }),
      ],
    });

    const result = getMaxAssetVersion(info, 'io.bluewallet.bluewallet', 'iphone');
    assert.equal(result.lastVersion, null);
    assert.equal(result.lastVerifiedVersion, null);
  });

  test('a desktop page collects linux, windows, macos and desktop events', () => {
    const info = makeAssetInfo({
      verifications: [
        makeVerification({
          appId: 'com.app',
          platform: 'linux',
          version: '1.0.0',
          created_at: 100,
          extraTags: [['status', 'reproducible'], ['x', HASH_A]],
        }),
        makeVerification({
          appId: 'com.app',
          platform: 'desktop',
          version: '1.4.0',
          created_at: 200,
          extraTags: [['status', 'reproducible'], ['x', HASH_B]],
        }),
        makeVerification({
          appId: 'com.app',
          platform: 'android',
          version: '9.0.0',
          created_at: 300,
          extraTags: [['status', 'reproducible'], ['x', HASH_C]],
        }),
      ],
    });

    const result = getMaxAssetVersion(info, 'com.app', 'desktop');
    assert.equal(result.lastVersion, '1.4.0');
    assert.equal(result.lastVerifiedVersion, '1.4.0');
  });
});

describe('getLastVerificationStatusForAppId', () => {
  const info = makeAssetInfo({
    verifications: [
      makeVerification({
        appId: 'com.app',
        platform: 'android',
        version: '1.2.0',
        extraTags: [['status', 'reproducible'], ['x', HASH_A]],
      }),
      makeVerification({
        appId: 'com.app',
        platform: 'android',
        version: '1.10.0',
        extraTags: [['status', 'not_reproducible'], ['x', HASH_B]],
      }),
      makeVerification({
        appId: 'com.app',
        platform: 'iphone',
        version: '3.0.0',
        extraTags: [['status', 'reproducible'], ['x', HASH_C]],
      }),
      makeVerification({
        appId: 'com.other',
        platform: 'android',
        version: '9.0.0',
        extraTags: [['status', 'reproducible'], ['x', HASH_C]],
      }),
    ],
  });

  test('returns the status of the highest version for the app and platform', () => {
    assert.equal(getLastVerificationStatusForAppId('com.app', 'android', info), 'not_reproducible');
    assert.equal(getLastVerificationStatusForAppId('com.app', 'iphone', info), 'reproducible');
  });

  test('a build number or a label does not hide the newest version', () => {
    const statusOf = versions => getLastVerificationStatusForAppId('com.app', 'desktop', makeAssetInfo({
      verifications: versions.map(([version, status]) => makeVerification({
        appId: 'com.app', platform: 'linux', version, extraTags: [['status', status], ['x', HASH_A]],
      })),
    }));
    assert.equal(statusOf([['1.3.0-1', 'not_reproducible'], ['1.3.0-3', 'reproducible']]), 'reproducible');
    assert.equal(statusOf([['9.26.3', 'not_reproducible'], ['9.26.5 - Multi', 'reproducible']]), 'reproducible');
  });

  test('the newest result wins when several names are the same version, whatever is read first', () => {
    const bare = created_at => makeVerification({
      appId: 'com.app', platform: 'hardware', version: '3.22.0', created_at, extraTags: [['status', 'reproducible'], ['x', HASH_A]],
    });
    const label = created_at => makeVerification({
      appId: 'com.app', platform: 'hardware', version: '3.22.0-BTC only', created_at, extraTags: [['status', 'not_reproducible'], ['x', HASH_B]],
    });
    const statusOf = verifications => getLastVerificationStatusForAppId('com.app', 'hardware', makeAssetInfo({ verifications }));
    assert.equal(statusOf([bare(100), label(200)]), 'not_reproducible');
    assert.equal(statusOf([label(200), bare(100)]), 'not_reproducible');
    assert.equal(statusOf([bare(200), label(100)]), 'reproducible');
    assert.equal(statusOf([label(100), bare(200)]), 'reproducible');
  });

  test('returns null without a matching verification', () => {
    assert.equal(getLastVerificationStatusForAppId('com.app', 'desktop', info), null);
    assert.equal(getLastVerificationStatusForAppId('com.missing', 'android', info), null);
  });

  test('sees verifications added to the same object', () => {
    const growing = makeAssetInfo();
    assert.equal(getLastVerificationStatusForAppId('com.app', 'android', growing), null);
    growing.verifications.set(HASH_A, [
      makeVerification({ appId: 'com.app', platform: 'android', version: '1.0.0', extraTags: [['status', 'reproducible']] }),
    ]);
    assert.equal(getLastVerificationStatusForAppId('com.app', 'android', growing), 'reproducible');
  });
});

describe('getWeightForAppFromAssetInformation', () => {
  test('weights reproducible verifications and whether the latest version is verified', () => {
    const info = makeAssetInfo({
      verifications: [
        makeVerification({ appId: 'com.app', platform: 'android', version: '1.0.0', extraTags: [['status', 'reproducible'], ['x', HASH_A]] }),
        makeVerification({ appId: 'com.app', platform: 'android', version: '2.0.0', extraTags: [['status', 'reproducible'], ['x', HASH_B]] }),
        makeVerification({ appId: 'com.app', platform: 'android', version: '2.0.0', extraTags: [['status', 'not_reproducible'], ['x', HASH_B]] }),
        makeVerification({ appId: 'com.other', platform: 'android', version: '5.0.0', extraTags: [['status', 'not_reproducible'], ['x', HASH_C]] }),
      ],
    });

    assert.deepEqual(getWeightForAppFromAssetInformation('com.app', info), { weight: 2 / 3, lastVersionVerified: 1 });
    assert.deepEqual(getWeightForAppFromAssetInformation('com.other', info), { weight: 0, lastVersionVerified: -1 });
    assert.deepEqual(getWeightForAppFromAssetInformation('com.missing', info), { weight: 0, lastVersionVerified: -1 });
  });

  test('a newer unverified asset release makes the latest version unverified', () => {
    const info = makeAssetInfo({
      verifications: [
        makeVerification({ appId: 'com.app', platform: 'android', version: '1.0.0', extraTags: [['status', 'reproducible'], ['x', HASH_A]] }),
      ],
      assets: [
        makeAsset({ appId: 'com.app', platform: 'android', version: '1.1.0', hashes: [HASH_B], kind: assetRegistrationKind }),
      ],
    });

    assert.deepEqual(getWeightForAppFromAssetInformation('com.app', info), { weight: 1, lastVersionVerified: -1 });
  });
});

describe('isSamePlatform', () => {
  test('matches identical platforms, including desktop itself', () => {
    assert.equal(isSamePlatform('android', 'android'), true);
    assert.equal(isSamePlatform('desktop', 'desktop'), true);
    assert.equal(isSamePlatform('hardware', 'hardware'), true);
  });

  test('maps desktop onto the concrete desktop platforms', () => {
    assert.equal(isSamePlatform('desktop', 'linux'), true);
    assert.equal(isSamePlatform('desktop', 'windows'), true);
    assert.equal(isSamePlatform('desktop', 'macos'), true);
    assert.equal(isSamePlatform('desktop', 'android'), false);
  });

  test('does not match across platforms or a missing tag', () => {
    assert.equal(isSamePlatform('iphone', 'android'), false);
    assert.equal(isSamePlatform('linux', 'desktop'), false);
    assert.equal(isSamePlatform('android', undefined), false);
  });
});

describe('showSiteAdminMenuItems', () => {
  function masthead() {
    const root = document.createElement('ul');
    root.innerHTML = '<li data-site-admin-only style="display: none;"><a href="/opinions/">Opinions</a></li>'
      + '<li><a href="/about/">About</a></li>';
    return root;
  }

  test('shows the admin items for a site admin only', () => {
    const forAdmin = masthead();
    assert.equal(showSiteAdminMenuItems(siteAdminPubkeys[0], forAdmin), true);
    assert.equal(forAdmin.querySelector('[data-site-admin-only]').style.display, '');

    for (const pubkey of ['ab'.repeat(32), null, undefined]) {
      const forOther = masthead();
      assert.equal(showSiteAdminMenuItems(pubkey, forOther), false);
      assert.equal(forOther.querySelector('[data-site-admin-only]').style.display, 'none');
    }
  });
});
