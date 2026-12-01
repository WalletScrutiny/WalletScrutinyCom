import './setup.mjs';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { hasExtension } from '../../src/nip07.mjs';
import { detectIdentity, getPubkey } from '../../src/opinions/auth.mjs';

// Its own file: the answer of hasExtension() is remembered for the whole page
// (here: the test process), so a missing extension cannot share one with a present one.
describe('without a Nostr extension', () => {
  test('there is no extension and no identity', async () => {
    delete window.nostr;
    assert.equal(await hasExtension(), false);
    assert.equal(await detectIdentity(), null);
    assert.equal(getPubkey(), null);
  });

  test('an extension that shows up after the wait is found by the next call', async () => {
    assert.equal(await hasExtension(), false);
    window.nostr = { getPublicKey: async () => 'a'.repeat(64) };
    try {
      assert.equal(await hasExtension(), true);
    } finally {
      delete window.nostr;
    }
  });
});
