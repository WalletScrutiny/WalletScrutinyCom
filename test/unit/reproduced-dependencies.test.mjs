import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { dependencyRows, registryUrl } from '../../src/reproduced-dependencies-model.mjs';

const NOW = Date.UTC(2026, 10, 20) / 1000;
const feed = (rows) => ({ schema: 1, claimant: 'ws', rows });
const row = (name, version, result, date = '2026-11-20', extra = {}) => ({ ecosystem: 'npm', name, version, result, date, ...extra });

describe('dependencyRows', () => {
  test('versions newest first, more wallets first on a day; a row with no verdict is not listed or counted', () => {
    const r = dependencyRows(feed([
      row('a', '1.0.0', 'reproduced', '2026-11-18', { wallets: 9 }),
      row('b', '1.0.0', 'reproduced', '2026-11-20', { wallets: 2 }),
      row('c', '1.0.0', 'reproduced', '2026-11-20', { wallets: 8 }),
      row('d', '1.0.0', 'failed'),
      row('e', '1.0.0', 'skipped'),
    ]), NOW);
    assert.deepEqual(r.rows.map(x => x.name), ['c', 'b', 'a']);
    assert.deepEqual(r.summary, { reproduced: 3, packages: 3, recent: 3, verdicts: { reproduced: 3, almost: 0, 'not-reproducible': 0, 'unknown-command': 0, 'unknown-no-output': 0, 'unknown-unsupported': 0 } });
  });

  test('every version tried is listed and counted under its verdict; the lead counts only the reproduced', () => {
    const r = dependencyRows(feed([
      row('a', '1.0.0', 'reproduced'),
      row('b', '1.0.0', 'failed', '2026-11-20', { verdict: 'not-reproducible' }),
      row('c', '1.0.0', 'failed', '2026-11-20', { verdict: 'almost' }),
      row('d', '1.0.0', 'failed', '2026-11-20', { verdict: 'unknown-command' }),
      row('e', '1.0.0', 'failed', '2026-11-20', { verdict: 'unknown-no-output' }),
      row('f', '1.0.0', 'unsupported', '2026-11-20', { verdict: 'unknown-unsupported' }),
      row('g', '1.0.0', 'failed', '2026-11-20', { verdict: 'constructor' }),
    ]), NOW);
    assert.deepEqual(r.rows.map(x => `${x.name} ${x.verdict}`), ['a reproduced', 'b not-reproducible', 'c almost', 'd unknown-command', 'e unknown-no-output', 'f unknown-unsupported']);
    assert.deepEqual(r.summary.verdicts, { reproduced: 1, almost: 1, 'not-reproducible': 1, 'unknown-command': 1, 'unknown-no-output': 1, 'unknown-unsupported': 1 });
    assert.deepEqual([r.summary.reproduced, r.summary.packages, r.summary.recent], [1, 1, 1]);
  });

  test('a feed with rows for what got nowhere is counted from them, not again from notCompared', () => {
    const r = dependencyRows({ ...feed([row('e', '1.0.0', 'failed', '2026-11-20', { verdict: 'unknown-no-output' })]),
      notCompared: { 'unknown-no-output': 1, 'unknown-unsupported': 4 } }, NOW);
    assert.equal(r.summary.verdicts['unknown-no-output'], 1);
    assert.equal(r.summary.verdicts['unknown-unsupported'], 4, 'an older feed only has the count');
  });

  test('versions of one package count once as a package; old rows are not "recent"', () => {
    const r = dependencyRows(feed([row('a', '1', 'reproduced', '2026-09-01'), row('a', '2', 'reproduced', '2026-11-19')]), NOW);
    assert.deepEqual([r.summary.packages, r.summary.reproduced, r.summary.recent], [1, 2, 1]);
  });

  test('a missing wallet count is null; a registry page is linked for npm, cargo, pip and Maven artifacts; odd rows are skipped', () => {
    const r = dependencyRows(feed([row('@scope/x', '1.0.0+b', 'reproduced'), { ecosystem: 'npm', result: 'reproduced' }, null]), NOW);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].wallets, null);
    assert.equal(r.rows[0].url, 'https://www.npmjs.com/package/@scope/x/v/1.0.0%2Bb');
    assert.equal(registryUrl('cargo', 'serde', '1.0.0+b'), 'https://crates.io/crates/serde/1.0.0%2Bb');
    assert.equal(registryUrl('pip', 'ruamel.yaml', '1.0.0+b'), 'https://pypi.org/project/ruamel.yaml/1.0.0%2Bb/');
    assert.equal(registryUrl('gradle', 'com.example:x', '1.0.0@aar'), 'https://mvnrepository.com/artifact/com.example/x/1.0.0');
    assert.equal(registryUrl('gradle', 'not-a-maven-name', '1.0.0'), null);
    assert.equal(registryUrl('maven', 'com.example:x', '1.0.0'), null);
  });

  test('a file that is not the expected shape gives null, so the tab says it could not be read', () => {
    assert.equal(dependencyRows({ schema: 2, rows: [] }), null);
    assert.equal(dependencyRows({ schema: 1 }), null);
    assert.equal(dependencyRows(null), null);
  });
});

describe('the Dependencies tab', () => {
  function page() {
    document.body.innerHTML = `
      <button data-reproduced-tab="wallets" aria-selected="true"></button>
      <button data-reproduced-tab="dependencies" aria-selected="false"></button>
      <div id="reproduced-panel-wallets"></div>
      <div id="reproduced-panel-dependencies" hidden><div id="reproducedDependencies"></div></div>`;
  }

  test('a failed read says so and can be tried again; then the list, a month heading and the wallet count show', async () => {
    const { loadDependencies, renderDependencies } = await import('../../src/reproduced-wallets.mjs');
    page();
    await loadDependencies(async () => ({ ok: false, status: 500 }));
    assert.match(document.getElementById('reproducedDependencies').textContent, /could not be read/);
    await loadDependencies(async () => ({ ok: true, status: 200, json: async () => feed([
      row('<img src=x onerror=alert(1)>', '1.0.0', 'reproduced', '2026-11-20', { wallets: 8 }),
      row('lodash', '4.17.21', 'reproduced', '2026-10-30', { wallets: 1 }),
      row('bad', '1', 'failed'),
    ]) }));
    const root = document.getElementById('reproducedDependencies');
    assert.equal(root.querySelectorAll('li').length, 2);
    assert.equal(root.querySelector('img'), null, 'a package name is text, never markup');
    assert.match(root.textContent, /2 versions of 2 packages rebuilt from source/);
    assert.doesNotMatch(root.textContent, /did not rebuild|failed|bad/, 'a version our build did not reproduce is not listed');
    assert.deepEqual([...root.querySelectorAll('.reproduced__verdict')].map(b => b.textContent), ['Reproduced', 'Reproduced'], 'each row shows its verdict');
    assert.match(root.textContent, /used by 8 wallets/);
    assert.match(root.textContent, /used by 1 wallet\b/);
    assert.equal(root.querySelectorAll('h2').length, 2);
    renderDependencies(root, { rows: [], summary: {} });
    assert.match(root.textContent, /No dependency has been rebuilt yet/);
  });

  test('a small table counts the versions per status, all time, most versions first, with a total; a status no version has is left out', async () => {
    const { renderDependencies } = await import('../../src/reproduced-wallets.mjs');
    page();
    const root = document.getElementById('reproducedDependencies');
    renderDependencies(root, dependencyRows({ ...feed([
      row('a', '1', 'reproduced', '2025-01-02'),
      row('b', '1', 'reproduced'),
      row('c', '1', 'failed', '2026-11-20', { verdict: 'almost' }),
      ...Array.from({ length: 1200 }, (_, i) => row(`d${i}`, '1', 'failed', '2026-11-20', { verdict: 'unknown-command' })),
    ]), notCompared: { 'unknown-no-output': 30, 'unknown-unsupported': 'x' } }, NOW));
    const cells = [...root.querySelectorAll('table.reproduced__verdicts tr')].map(tr => [...tr.querySelectorAll('th, td')].map(c => c.textContent));
    assert.deepEqual(cells, [
      ['Status', 'Versions'],
      ['Not reproduced', '1,200'],
      ['Build did not finish', '30'],
      ['Reproduced', '2'],
      ['Almost reproduced', '1'],
      ['Total', '1,233'],
    ]);
  });

  test('"used by" opens the list of those wallets, one per listing, by name; without the list or the tip it stays text', async () => {
    const { renderDependencies } = await import('../../src/reproduced-wallets.mjs');
    const tip = await import('../../src/dependencies-epss-tip.mjs');
    page();
    window.wallets = [
      { appId: 'zeus', title: 'Zeus', url: '/mobile/zeus/', androidAppId: 'app.zeusln.zeus', iphoneAppId: 'zeus-ios' },
      { appId: 'alby', title: 'Alby Go', url: '/mobile/alby/' },
    ];
    const rows = dependencyRows(feed([
      row('lodash', '4.17.21', 'reproduced', '2026-11-20', { wallets: 3, walletIds: ['zeus-ios', 'app.zeusln.zeus', 'alby', 'unlisted.app'] }),
      row('old', '1.0.0', 'reproduced', '2026-11-19', { wallets: 2 }),
    ]), NOW);
    const root = document.getElementById('reproducedDependencies');
    renderDependencies(root, rows);
    assert.equal(root.querySelectorAll('button').length, 0, 'no tip, no icon');
    renderDependencies(root, rows, tip);
    const triggers = root.querySelectorAll('.reproduced__list button.dp-products-info');
    assert.equal(triggers.length, 1, 'a row without walletIds has no icon');
    assert.match(root.textContent, /used by 3 wallets.*used by 2 wallets/);
    triggers[0].click();
    const list = document.getElementById('dp-tip');
    assert.match(list.textContent, /Wallets that ship lodash 4\.17\.21/);
    assert.deepEqual([...list.querySelectorAll('li')].map(li => li.textContent), ['Alby Go', 'unlisted.app', 'Zeus']);
    assert.equal(list.querySelector('a[href="/mobile/zeus/"]').textContent, 'Zeus');
    tip.closeTip();
    delete window.wallets;
  });

  test('selecting a tab shows its panel and hides the other', async () => {
    const { selectTab } = await import('../../src/reproduced-wallets.mjs');
    page();
    selectTab('dependencies');
    assert.equal(document.getElementById('reproduced-panel-dependencies').hidden, false);
    assert.equal(document.getElementById('reproduced-panel-wallets').hidden, true);
    assert.equal(document.querySelector('[data-reproduced-tab="dependencies"]').getAttribute('aria-selected'), 'true');
    selectTab('wallets');
    assert.equal(document.getElementById('reproduced-panel-wallets').hidden, false);
    assert.equal(document.getElementById('reproduced-panel-dependencies').hidden, true);
  });
});
