import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { oldestFirst, oldestResultFirst } from '../../src/version-order.mjs';
import { buildVerificationIndex, getReproducibilityHistory } from '../../scripts/nostrVerificationIndex.mjs';

// More version shapes are in external/build_server/test/utils.test.mjs, which uses the same order.
describe('oldestFirst', () => {
  test('sorts real version names, whatever the input order', () => {
    for (const sorted of [
      ['1.3.0', '1.3.0-2', '1.3.0-3', '1.3.0-10'], // Verus
      ['29.3.knots20260507', '29.3.knots20260508', '29.3.1.knots20260508'], // Bitcoin Knots
      ['2.0.0rc3', '2.0.0'], // Bitcoin Safe
      ['4.6.0b1', '4.6.0'], // Electrum
      ['9.26.3', '9.26.4 - Multi', '9.26.5 - Multi', '9.27.0 - BTC'], // BitBox02
      ['v1.2.3', '1.2.4', 'v2.0.0'],
    ]) {
      assert.deepEqual([...sorted].sort(oldestFirst), sorted);
      assert.deepEqual([...sorted].reverse().sort(oldestFirst), sorted);
    }
  });

  test('a label makes no version newer or older', () => {
    assert.equal(oldestFirst('9.29.0 - Multi', '9.29.0 - BTC'), 0);
    assert.equal(oldestFirst('2.13.2 - T2B1', '2.13.2'), 0);
    assert.equal(oldestFirst('fw-v2.13.2 - T2B1', 'fw-v2.13.2'), 0);
  });

  test('a test version comes before its release, also after a prefix', () => {
    for (const [testVersion, release] of [
      ['fw-v0.3.4b1', 'fw-v0.3.4'],
      ['release-1.2b1', 'release-1.2'],
      ['fw-v0.3.4a2', 'fw-v0.3.4'],
      ['fw-v0.3.4rc1', 'fw-v0.3.4'],
      ['fw-v0.3.4-beta1', 'fw-v0.3.4'],
      ['v0.3.4b1', 'v0.3.4'],
      ['refs/tags/v0.3.4b1', 'refs/tags/v0.3.4'],
    ]) {
      assert.equal(oldestFirst(testVersion, release), -1, testVersion);
      assert.equal(oldestFirst(release, testVersion), 1, testVersion);
    }
  });
});

describe('oldestResultFirst', () => {
  const names = entries => [...entries].sort(oldestResultFirst).map(entry => entry.version);

  test('among names of the same version, the newest result comes last', () => {
    const bare = resultAt => ({ version: '3.22.0', resultAt });
    const label = resultAt => ({ version: '3.22.0-BTC only', resultAt });
    assert.deepEqual(names([label(200), bare(100)]), ['3.22.0', '3.22.0-BTC only']);
    assert.deepEqual(names([bare(200), label(100)]), ['3.22.0-BTC only', '3.22.0']);
  });

  test('a name without a result comes before one with a result', () => {
    assert.deepEqual(names([{ version: '3.22.0' }, { version: '3.22.0-BTC only', resultAt: 1 }]), ['3.22.0', '3.22.0-BTC only']);
    assert.deepEqual(names([{ version: '3.22.0-BTC only' }, { version: '3.22.0', resultAt: 1 }]), ['3.22.0-BTC only', '3.22.0']);
  });

  test('a newer version stays newer, whatever the dates', () => {
    assert.deepEqual(names([{ version: '3.22.0' }, { version: '3.21.0', resultAt: 500 }]), ['3.21.0', '3.22.0']);
  });
});

test('social card squares follow the version order', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-card-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const dir = path.join(root, 'backup', 'nostr-verification-events', '30301');
  fs.mkdirSync(dir, { recursive: true });
  const add = (version, status) => fs.writeFileSync(path.join(dir, `${version}.json`), JSON.stringify({
    created_at: 1,
    tags: [['client', 'WalletScrutiny.com'], ['i', 'bitBox2'], ['platform', 'hardware'], ['version', version], ['status', status]],
  }));
  add('9.26.5 - Multi', 'reproducible');
  add('9.26.3', 'not_reproducible');
  add('9.26.1 - Multi', 'ftbfs');

  const history = getReproducibilityHistory(buildVerificationIndex(root), 'bitBox2', 'hardware');
  assert.deepEqual(history, ['ftbfs', 'not_reproducible', 'reproducible']);
});
