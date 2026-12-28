import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { paintMainAssetsTable } from '../../src/assets-table-paint.mjs';
import { makeVerification } from './fixtures.mjs';

// The versions in the order the wallet page's table lists them. The newest results
// come first in [versions], so an order by date does not pass for one by version.
function paintedVersions(versions) {
  const host = document.createElement('div');
  host.id = 'orderTest';
  document.body.replaceChildren(host);
  const verifications = new Map(versions.map((version, i) => {
    const hash = String(i).repeat(64);
    return [hash, [makeVerification({
      id: `v${i}`, appId: 'com.app', platform: 'linux', version, created_at: 1000 - i, extraTags: [['status', 'reproducible'], ['x', hash]],
    })]];
  }));
  paintMainAssetsTable({
    assetInfo: { verifications, draftVerifications: new Map(), assets: new Map() },
    htmlElementId: 'orderTest',
    sortByVersion: true,
    appPlatform: 'desktop',
    hideConfig: { wallet: true },
    showOnlyRows: 100,
  });
  return [...host.querySelectorAll('tbody tr')].map(row => row.querySelector('td').firstChild.textContent);
}

describe('order of the wallet page table', () => {
  test('newest version first, a number after a dash is a newer build', () => {
    const verus = ['1.3.0-3', '1.3.0-1', '1.3.0', '1.2.9'];
    assert.deepEqual(paintedVersions(verus), verus);
    assert.deepEqual(paintedVersions([...verus].reverse()), verus);
    const sparrow = ['2.4.0', '2.3.0-1', '2.3.0'];
    assert.deepEqual(paintedVersions(sparrow), sparrow);
    assert.deepEqual(paintedVersions([...sparrow].reverse()), sparrow);
  });

  test('names with VARY stay together at the top, in version order', () => {
    const sorted = ['1.3.0-3 - VARY', '1.3.0 - VARY', '2.0.0', '1.3.0-1'];
    assert.deepEqual(paintedVersions(sorted), sorted);
    assert.deepEqual(paintedVersions([...sorted].reverse()), sorted);
  });
});
