import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { mobileLinkBadges } from '../../scripts/mobileWalletStore.mjs';
import * as yaml from '../../scripts/yamlCompat.mjs';

const android = (verdict, meta) => ({ android: { appId: 'a', verdict, meta } });
const iphone = (verdict, meta) => ({ iphone: { appId: 'i', verdict, meta } });

test('one platform: its verdict and status without the platform name', () => {
  assert.deepEqual(mobileLinkBadges(android('custodial', 'ok')), { badges: ['custodial'], platformBadges: [] });
  assert.deepEqual(mobileLinkBadges(iphone('nosource', 'removed')), { badges: ['nosource', 'removed'], platformBadges: [] });
  assert.deepEqual(mobileLinkBadges({ iphone: { idd: 1, verdict: 'wip' } }), { badges: ['wip'], platformBadges: [] });
});

test('the same on both platforms shows once', () => {
  const mobile = { ...android('custodial', 'stale'), ...iphone('custodial', 'stale') };
  assert.deepEqual(mobileLinkBadges(mobile), { badges: ['custodial', 'stale'], platformBadges: [] });
});

test('a status that only one platform has names that platform', () => {
  assert.deepEqual(mobileLinkBadges({ ...android('custodial', 'ok'), ...iphone('custodial', 'removed') }), {
    badges: ['custodial'],
    platformBadges: [{ platform: 'iPhone', badges: ['removed'] }],
  });
});

test('different verdicts show per platform, next to a shared status', () => {
  assert.deepEqual(mobileLinkBadges({ ...android('nosource', 'removed'), ...iphone('wip', 'removed') }), {
    badges: ['removed'],
    platformBadges: [
      { platform: 'Android', badges: ['nosource'] },
      { platform: 'iPhone', badges: ['wip'] },
    ],
  });
});

test('no verdict: no badge', () => {
  assert.deepEqual(mobileLinkBadges(android('', 'ok')), { badges: [], platformBadges: [] });
  assert.deepEqual(mobileLinkBadges({}), { badges: [], platformBadges: [] });
});

// verdictBadge.html takes the text from _data/verdicts/<key>.yml, so a key
// without that file or without `short` would be an empty badge. A page without
// any verdict may exist: it has no badge (#1075).
test('every badge of a mobile page has a text', () => {
  const texts = new Map();
  const hasText = (key) => {
    if (!texts.has(key)) {
      const file = `_data/verdicts/${key}.yml`;
      texts.set(key, existsSync(file) && Boolean(yaml.load(readFileSync(file, 'utf8')).short));
    }
    return texts.get(key);
  };
  const broken = [];
  for (const file of readdirSync('_mobile').filter((name) => name.endsWith('.md'))) {
    const frontMatter = readFileSync(`_mobile/${file}`, 'utf8').match(/^---\n([\s\S]*?)\n---/)[1];
    const { badges, platformBadges } = mobileLinkBadges(yaml.load(frontMatter));
    const keys = [...badges, ...platformBadges.flatMap((entry) => entry.badges)];
    if (!keys.every(hasText)) broken.push(`${file}: ${keys.join(', ')}`);
  }
  assert.deepEqual(broken, []);
});
