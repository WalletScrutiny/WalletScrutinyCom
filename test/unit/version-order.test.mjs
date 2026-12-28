import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { oldestFirst } from '../../src/version-order.mjs';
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
