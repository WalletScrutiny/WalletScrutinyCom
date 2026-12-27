import { test } from 'node:test';
import assert from 'node:assert/strict';

import { compareElectrumTags } from '../../scripts/refresh_common.mjs';

test('an Electrum beta comes after its final release', () => {
  const tags = ['4.5.8', '4.6.0b1', '4.6.0', '4.6.0b0', '4.10.0', '4.6.1'];
  assert.deepEqual(
    tags.sort(compareElectrumTags),
    ['4.10.0', '4.6.1', '4.6.0', '4.6.0b1', '4.6.0b0', '4.5.8']
  );
});

test('a beta of the next release comes before the current release', () => {
  assert.deepEqual(['4.5.8', '4.6.0b1'].sort(compareElectrumTags), ['4.6.0b1', '4.5.8']);
});
