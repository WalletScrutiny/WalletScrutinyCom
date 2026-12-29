import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  tally,
  compareVersionNames,
  buildVersionTimeline,
  defaultVersionKey,
  versionKeyOfVerification,
  headlineFor,
  ledeFor,
  fileVerdict,
} from '../../src/build-verifications-model.mjs';
import { renderBuildVerifications } from '../../src/build-verifications.mjs';
import { buildHashVerdictIndex } from '../../src/assets-table-filters.mjs';
import { verificationKind, verificationDraftKind } from '../../src/nostr-constants.mjs';
import { HASH_A, HASH_B, HASH_C, makeEvent } from './fixtures.mjs';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);

function verification({ id = 'v', pubkey = ALICE, status = 'reproducible', created_at = 100, hashes = [HASH_A], kind = verificationKind } = {}) {
  return makeEvent({
    id,
    pubkey,
    kind,
    created_at,
    tags: [['status', status], ...hashes.map(hash => ['x', hash])],
  });
}

function row({ sha256 = HASH_A, version = '1.0.0', attestations = [], files = [{ hash: HASH_A, fileName: 'base.apk' }], hasAssets = true, description = '' } = {}) {
  return {
    sha256,
    items: [],
    summary: { version, identifier: 'com.example', platform: 'android', attestations, files, hasAssets, description },
  };
}

describe('tally', () => {
  test('counts each verdict and names the glass', () => {
    assert.deepEqual(tally([]), { reproducible: 0, notReproducible: 0, failedToBuild: 0, other: 0, cracks: 0, glass: 'frosted' });
    assert.equal(tally([verification()]).glass, 'crystal');
    assert.equal(tally([verification({ status: 'ftbfs' })]).glass, 'cracked');
    assert.equal(tally([verification({ status: 'not_reproducible' })]).glass, 'cracked');
    assert.equal(tally([verification(), verification({ pubkey: BOB, status: 'ftbfs' })]).glass, 'split');
    assert.equal(tally([verification({ status: 'warning' })]).glass, 'frosted');
    assert.equal(tally([verification({ status: 'nosource' })]).other, 1);
  });
});

describe('compareVersionNames', () => {
  test('orders numerically, pre-releases before their release, and ignores a leading v', () => {
    const names = ['13.2.2', '13.2.3-alpha1', '13.2.2-rc1', 'v13.2.1', '13.10.0', '13.2.2-beta1'];
    assert.deepEqual(
      [...names].sort(compareVersionNames),
      ['v13.2.1', '13.2.2-beta1', '13.2.2-rc1', '13.2.2', '13.2.3-alpha1', '13.10.0'],
    );
  });

  test('a number after a dash is a newer build, an edition is not', () => {
    // Verus: the page opened on 1.3.0 although 1.3.0-3 was out
    assert.deepEqual(['1.3.0-3', '1.3.0', '1.3.0-1'].sort(compareVersionNames), ['1.3.0', '1.3.0-1', '1.3.0-3']);
    assert.deepEqual(['7.14.3', '7.14.3-BTC only', '7.14.2'].sort(compareVersionNames), ['7.14.2', '7.14.3-BTC only', '7.14.3']);
  });
});

describe('buildVersionTimeline', () => {
  test('one version per name, oldest first, with every build of it', () => {
    const timeline = buildVersionTimeline([
      row({ version: '2.0.0', sha256: HASH_B, files: [{ hash: HASH_B, fileName: 'base.apk' }], attestations: [verification({ id: 'v2', hashes: [HASH_B] })] }),
      row({ version: '1.0.0', sha256: HASH_A, attestations: [verification({ id: 'v1' })] }),
      row({ version: '1.0.0', sha256: HASH_C, files: [{ hash: HASH_C, fileName: 'base.apk' }], attestations: [verification({ id: 'v3', pubkey: BOB, status: 'ftbfs', hashes: [HASH_C], created_at: 200 })] }),
    ]);
    assert.deepEqual(timeline.map(v => v.name), ['1.0.0', '2.0.0']);
    assert.equal(timeline[0].builds.length, 2);
    assert.deepEqual(timeline[0].verifications.map(v => v.id), ['v3', 'v1']);
    assert.equal(timeline[0].glass, 'split');
    assert.equal(timeline[1].glass, 'crystal');
    assert.equal(defaultVersionKey(timeline), '2.0.0');
  });

  test('opens on the name with the newest result when several names are the same version', () => {
    const opensOn = (...versions) => defaultVersionKey(buildVersionTimeline(versions.map(([version, created_at, kind], i) => row({
      version,
      sha256: [HASH_A, HASH_B][i],
      attestations: created_at ? [verification({ id: version, created_at, kind })] : [],
    }))));
    assert.equal(opensOn(['3.22.0', 100], ['3.22.0-BTC only', 200]), '3.22.0-BTC only');
    assert.equal(opensOn(['3.22.0', 200], ['3.22.0-BTC only', 100]), '3.22.0');
    // registered files or a draft alone are no result
    assert.equal(opensOn(['3.22.0', null], ['3.22.0-BTC only', 100]), '3.22.0-BTC only');
    assert.equal(opensOn(['3.22.0', 200, verificationDraftKind], ['3.22.0-BTC only', 100]), '3.22.0-BTC only');
    assert.equal(opensOn(['3.23.0', null], ['3.22.0', 100]), '3.23.0');
  });

  test('keeps drafts apart from the published tally', () => {
    const timeline = buildVersionTimeline([
      row({ attestations: [verification({ id: 'd', kind: verificationDraftKind, status: 'not_reproducible' })] }),
    ]);
    assert.equal(timeline[0].verifications.length, 0);
    assert.equal(timeline[0].drafts.length, 1);
    assert.equal(timeline[0].glass, 'frosted');
    assert.equal(versionKeyOfVerification(timeline, 'd'), '1.0.0');
    assert.equal(versionKeyOfVerification(timeline, 'nope'), null);
  });

  test('leaves out rows without a version', () => {
    const timeline = buildVersionTimeline([
      row({ version: '' }),
      row({ version: 'v1.2.0' }),
      row({ version: '1.3.0', sha256: HASH_B }),
    ]);
    assert.deepEqual(timeline.map(v => v.name), ['1.2.0', '1.3.0']);
  });

  test('marks alpha, beta and rc versions as prereleases', () => {
    const timeline = buildVersionTimeline([
      row({ version: '13.2.3-alpha1' }),
      row({ version: '2.0.0-BETA', sha256: HASH_B }),
      row({ version: '13.2.3-rc1', sha256: HASH_C }),
      row({ version: '13.2.3', sha256: 'd'.repeat(64) }),
    ]);
    assert.deepEqual(timeline.map(v => [v.name, v.prerelease]), [['2.0.0-BETA', true], ['13.2.3-alpha1', true], ['13.2.3-rc1', true], ['13.2.3', false]]);
  });

  test('splits a pre-release name into base and suffix', () => {
    const timeline = buildVersionTimeline([
      row({ version: '13.2.3-rc1' }),
      row({ version: '2.0.0beta2', sha256: HASH_B }),
      row({ version: '13.2.3', sha256: HASH_C }),
    ]);
    assert.deepEqual(timeline.map(v => [v.base, v.suffix]), [['2.0.0', 'beta2'], ['13.2.3', 'rc1'], ['13.2.3', '']]);
  });

  test('flags a published warning', () => {
    const timeline = buildVersionTimeline([row({ attestations: [verification({ status: 'warning' })] })]);
    assert.equal(timeline[0].hasWarning, true);
    assert.equal(headlineFor(timeline[0]), 'Warning');
  });
});

describe('words', () => {
  const version = attestations => buildVersionTimeline([row({ attestations })])[0];

  test('headline counts verifiers the way the app does', () => {
    assert.equal(headlineFor(version([verification()])), '1 verifier found it reproducible');
    assert.equal(headlineFor(version([verification(), verification({ pubkey: BOB, id: 'b' })])), '2 verifiers found it reproducible');
    assert.equal(headlineFor(version([verification({ status: 'not_reproducible' })])), '1 verifier could not reproduce it');
    assert.equal(headlineFor(version([verification({ status: 'ftbfs' })])), 'The build failed for 1 verifier');
    const again = (status, n, pubkey = ALICE) => Array.from({ length: n }, (_, i) => verification({ id: `${pubkey[0]}${status}${i}`, pubkey, status }));
    assert.equal(headlineFor(version(again('reproducible', 5))), '1 verifier found it reproducible in 5 verifications');
    assert.equal(headlineFor(version([...again('reproducible', 2), ...again('reproducible', 1, BOB)])), '2 verifiers found it reproducible in 3 verifications');
    assert.equal(headlineFor(version([...again('not_reproducible', 2), ...again('ftbfs', 1)])), '1 verifier could not reproduce it in 3 verifications');
    assert.equal(headlineFor(version(again('ftbfs', 2))), 'The build failed for 1 verifier in 2 verifications');
    assert.equal(headlineFor(version([verification(), verification({ pubkey: BOB, id: 'b', status: 'ftbfs' })])), '1 reproducible, 1 failed to build');
    assert.equal(headlineFor(version([verification(), verification({ pubkey: BOB, id: 'b', status: 'not_reproducible' })])), '1 reproducible, 1 not reproducible');
    assert.equal(headlineFor(version([...again('reproducible', 3), ...again('ftbfs', 3, BOB)])), '3 reproducible, 3 failed to build');
    assert.equal(
      headlineFor(version([...again('reproducible', 2), ...again('not_reproducible', 1, BOB), ...again('ftbfs', 2, BOB)])),
      '2 reproducible, 1 not reproducible, 2 failed to build',
    );
    assert.equal(headlineFor(version([])), 'Nobody has tested this build yet');
    assert.equal(headlineFor(version([verification({ status: 'nosource' })])), 'Source not found');
  });

  test('lede names the wallet and version', () => {
    assert.equal(
      ledeFor(version([verification()]), 'ZEUS'),
      'Verifiers built ZEUS 1.0.0 from its public source code and got exactly the app its developer published.',
    );
    assert.equal(ledeFor(version([]), 'ZEUS'), 'Nobody has tested ZEUS 1.0.0 yet.');
    assert.equal(ledeFor(version([verification({ status: 'ftbfs' })]), 'ZEUS'), 'Nobody managed to build ZEUS 1.0.0 from its source code, so it could not be checked.');
    assert.equal(
      ledeFor(version([verification(), verification({ pubkey: BOB, id: 'b', status: 'ftbfs' })]), 'ZEUS'),
      'Some attempts to reproduce ZEUS 1.0.0 succeeded; in others, the build failed.',
    );
    assert.equal(
      ledeFor(version([verification(), verification({ pubkey: BOB, id: 'b', status: 'not_reproducible' })]), 'ZEUS'),
      'Verifiers disagree about ZEUS 1.0.0.',
    );
  });

  test('on iPhone the lede speaks of the App Store copy, not of what the developer published', () => {
    assert.equal(
      ledeFor(version([verification()]), 'Gem', 'iphone'),
      'Verifiers built Gem 1.0.0 from its public source code, and it matches the App Store copy they tested.',
    );
    assert.equal(
      ledeFor(version([verification({ status: 'not_reproducible' })]), 'Gem', 'iphone'),
      'Verifiers built Gem 1.0.0 from its public source code and got a different app than the App Store copy they tested.',
    );
  });
});

describe('files', () => {
  test('a file reproduced anywhere outranks a failure elsewhere', () => {
    const index = buildHashVerdictIndex(new Map([
      [HASH_A, [verification({ id: 'a', status: 'not_reproducible', hashes: [HASH_A, HASH_B] })]],
      [HASH_B, [verification({ id: 'b', pubkey: BOB, hashes: [HASH_B] })]],
    ]));
    assert.equal(fileVerdict(HASH_A, index), 'not_reproducible');
    assert.equal(fileVerdict(HASH_B, index), 'reproducible');
    assert.equal(fileVerdict(HASH_C, index), null);
  });
});

describe('renderBuildVerifications', () => {
  const rowsUpTo = (...versions) => versions.map((version, i) => row({
    sha256: [HASH_A, HASH_B, HASH_C][i],
    version,
    attestations: [verification({ id: `v${i}`, hashes: [[HASH_A, HASH_B, HASH_C][i]] })],
    files: [{ hash: [HASH_A, HASH_B, HASH_C][i], fileName: `app-${version}.apk` }],
  }));
  const paint = (host, rows) => renderBuildVerifications({ host, rows, assetInfo: { verifications: new Map() }, appId: 'com.example', platform: 'android' });
  const pressed = host => host.querySelector('.bv-stone[aria-pressed="true"]')?.dataset.versionKey;

  test('a repaint with newer versions selects the newest one', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const cached = paint(host, rowsUpTo('1.0.0', '1.1.0'));
    assert.equal(pressed(host), cached);
    const fetched = paint(host, rowsUpTo('1.0.0', '1.1.0', '1.2.0'));
    assert.notEqual(fetched, cached, 'the cached newest must not stay selected');
    assert.equal(pressed(host), fetched);
    assert.match(host.querySelector('.bv-selected').dataset.versionKey, /1\.2\.0/);
    host.remove();
  });

  test('a version the visitor picked survives a repaint', () => {
    const host = document.createElement('div');
    document.body.append(host);
    paint(host, rowsUpTo('1.0.0', '1.1.0'));
    const oldest = host.querySelector('.bv-stone');
    oldest.dispatchEvent(new window.Event('click', { bubbles: true }));
    const picked = oldest.dataset.versionKey;
    assert.equal(paint(host, rowsUpTo('1.0.0', '1.1.0', '1.2.0')), picked);
    assert.equal(pressed(host), picked);
    host.remove();
  });
});
