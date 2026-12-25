import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchOneKeyVersion } from '../../scripts/refreshHardware.mjs';

// Answers the tag list and the commit lookup of the GitHub API.
function withTags(names, run) {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const { pathname } = new URL(url);
    const data = pathname.endsWith('/tags')
      ? names.map(name => ({ name, commit: { sha: `sha-${name}` } }))
      : { commit: { committer: { date: '2026-06-26T10:00:00Z' }, message: '', author: { name: '' } } };
    return new Response(JSON.stringify(data));
  };
  return run().finally(() => { globalThis.fetch = savedFetch; });
}

// OneKey tags the Bitcoin-only edition of a version as v4.21.0-btc. The page
// covers both editions, so its version is the plain one, in any tag order.
test('fetchOneKeyVersion ignores the Bitcoin-only tags of the OneKey Pro', async () => {
  for (const names of [
    ['v4.21.0', 'v4.21.0-btc', 'v4.20.0', 'v4.20.0-btc', 'bootloader-v2.8.4'],
    ['v4.20.0-btc', 'v4.20.0', 'v4.21.0-btc', 'v4.21.0']
  ]) {
    await withTags(names, async () => {
      assert.deepEqual(await fetchOneKeyVersion('pro', 'OneKeyHQ/firmware-pro'), { version: 'v4.21.0', date: '2026-06-26' });
    });
  }
});

test('fetchOneKeyVersion still finds the prefixed tags of the other models', async () => {
  await withTags(['touch/v4.12.0', 'touch/v4.11.0', 'mini/v3.10.0', 'classic/v3.12.0'], async () => {
    for (const [model, version] of [['touch', 'v4.12.0'], ['mini', 'v3.10.0'], ['classic', 'v3.12.0']]) {
      assert.equal((await fetchOneKeyVersion(model, 'OneKeyHQ/firmware')).version, version);
    }
  });
});
