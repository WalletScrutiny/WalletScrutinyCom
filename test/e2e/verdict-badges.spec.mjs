/**
 * Verdict badges in the text of a page (_includes/verdictBadge.html) show their
 * data-text. A verdict that is empty or unknown leaves an empty circle (#1075).
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { test, expect } from './relay-fixture.mjs';

test('no page of the site has a verdict badge without text', async () => {
  const pages = (await readdir('_site', { recursive: true })).filter((name) => name.endsWith('.html'));
  let badges = 0;
  const broken = [];
  for (const page of pages) {
    const texts = [...(await readFile(join('_site', page), 'utf8')).matchAll(/<span class="stamp-[^>]*? data-text="([^"]*)"/g)];
    badges += texts.length;
    if (texts.some(([, text]) => text.trim() === '')) broken.push(page);
  }
  expect(badges).toBeGreaterThan(0);
  expect(broken).toEqual([]);
});
