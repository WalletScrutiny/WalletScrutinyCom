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

test('no link to a wallet breaks its paragraph or adds text of its own', async () => {
  const pages = (await readdir('_site', { recursive: true })).filter((name) => name.endsWith('.html'));
  let links = 0;
  const broken = [];
  for (const page of pages) {
    const html = await readFile(join('_site', page), 'utf8');
    links += html.split('class="wallet-link').length - 1;
    // A colon after the link must not become a definition list (#1077).
    const list = /<dt>(?:(?!<\/dt>).)*class="wallet-link/s.test(html);
    // Platform names are attributes: text would be in the page's description.
    const name = /wallet-link__platform"[^>]*>[^<]/.test(html);
    if (list || name) broken.push(page);
  }
  expect(links).toBeGreaterThan(0);
  expect(broken).toEqual([]);
});
