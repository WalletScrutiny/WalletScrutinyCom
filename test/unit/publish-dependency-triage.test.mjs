import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools';

import { publishStatement } from '../../scripts/publish-dependency-triage.mjs';
import { startFakeRelay, unreachableRelayUrl } from '../../external/source_analysis/test/fixtures/fake-relay.mjs';

const fields = { vulns: ['GHSA-1'], pkg: 'npm:blib', status: 'fixed' };
const quiet = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l), warn: (l) => lines.push(l) };
};

// Local relays only (#1052). nostr-tools before 2.25 settles the publish to a
// relay it cannot reach as fulfilled with "connection failure: …", which is
// no acceptance; these tests fail with the old check on 2.23.8.
describe('publishStatement', () => {
  test('a relay that stores the statement accepts it', async () => {
    const relay = await startFakeRelay();
    try {
      const log = quiet();
      const r = await publishStatement(fields, { secretKey: generateSecretKey(), relays: [relay.url], timeoutMs: 2000, log });
      assert.deepEqual(r.accepted, [relay.url]);
      assert.deepEqual(r.rejected, []);
      assert.equal(relay.events[0].id, r.event.id);
    } finally { await relay.close(); }
  });

  test('a relay that cannot be reached is rejected, not accepted, while another one takes it', async () => {
    const relay = await startFakeRelay();
    const down = await unreachableRelayUrl();
    try {
      const log = quiet();
      const r = await publishStatement(fields, { secretKey: generateSecretKey(), relays: [down, relay.url], timeoutMs: 2000, log });
      assert.deepEqual(r.accepted, [relay.url]);
      assert.equal(r.rejected.length, 1);
      assert.match(r.rejected[0], new RegExp(`^${down}: connection failure`));
      assert.ok(log.lines.some(l => l.includes('accepted by 1 of 2 relay(s)')), log.lines.join('\n'));
    } finally { await relay.close(); }
  });

  test('with every relay down or refusing, no relay accepted the statement', async () => {
    const refusing = await startFakeRelay({ accept: false });
    try {
      const relays = [await unreachableRelayUrl(), await unreachableRelayUrl(), refusing.url];
      await assert.rejects(
        publishStatement(fields, { secretKey: generateSecretKey(), relays, timeoutMs: 2000, log: quiet() }),
        /no relay accepted the statement/,
      );
    } finally { await refusing.close(); }
  });
});
