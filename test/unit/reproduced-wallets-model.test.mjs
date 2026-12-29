import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { reproducedRows, groupByMonth, walletIndex } from '../../src/reproduced-wallets-model.mjs';
import { verificationKind } from '../../src/nostr-constants.mjs';
import { makeEvent } from './fixtures.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const NOW = Date.UTC(2026, 10, 20) / 1000;
const DAY = 86400;

function verification({ id, pubkey = A, status = 'reproducible', appId = 'com.example', version = '1.0.0', created_at, platform = 'android' }) {
  return makeEvent({
    id, pubkey, kind: verificationKind, created_at,
    tags: [['i', appId], ['version', version], ['platform', platform], ['status', status]],
  });
}

const wallets = [{ appId: 'example', androidAppId: 'com.example', title: 'Example Wallet', url: '/mobile/example/' }];

describe('reproducedRows', () => {
  test('one row per wallet version, dated by its first reproduction, with the wallet page', () => {
    const { rows } = reproducedRows([
      verification({ id: '1', created_at: NOW - 5 * DAY }),
      verification({ id: '2', pubkey: B, created_at: NOW - 2 * DAY }),
      verification({ id: '3', pubkey: A, created_at: NOW - 1 * DAY }),
    ], wallets, NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'Example Wallet');
    assert.equal(rows[0].url, '/mobile/example/');
    assert.equal(rows[0].date, NOW - 5 * DAY);
    assert.equal(rows[0].lastDate, NOW - 1 * DAY);
    assert.equal(rows[0].verifiers, 2, 'a verifier counts once');
  });

  test('versions nobody reproduced are left out; a dissent on a reproduced one is shown', () => {
    const { rows } = reproducedRows([
      verification({ id: '1', status: 'not_reproducible', version: '2.0.0', created_at: NOW - DAY }),
      verification({ id: '2', status: 'ftbfs', version: '1.0.0', pubkey: B, created_at: NOW - DAY }),
      verification({ id: '3', version: '1.0.0', created_at: NOW - 2 * DAY }),
    ], wallets, NOW);
    assert.deepEqual(rows.map(r => [r.version, r.against, r.againstOtherNames]), [['1.0.0', 1, []]]);
  });

  test('"v1.0.0" and "1.0.0" are one version; newest first; unknown wallets keep their id', () => {
    const { rows, summary } = reproducedRows([
      verification({ id: '1', version: 'v1.0.0', created_at: NOW - 40 * DAY }),
      verification({ id: '2', version: '1.0.0', pubkey: B, created_at: NOW - 39 * DAY }),
      verification({ id: '3', appId: 'org.other', version: '3', created_at: NOW - DAY }),
    ], wallets, NOW);
    assert.deepEqual(rows.map(r => r.title), ['org.other', 'Example Wallet']);
    assert.equal(rows[0].url, null);
    assert.deepEqual([summary.wallets, summary.recentWallets], [2, 1]);
  });

  test('alpha, beta and rc versions are left out', () => {
    const { rows } = reproducedRows(['1.1.0-beta1', '1.1.0-rc2', '2.0.0alpha', '1.0.0+build7'].map((version, i) =>
      verification({ id: String(i), version, created_at: NOW - (i + 1) * DAY })), wallets, NOW);
    assert.deepEqual(rows.map(r => r.version), ['1.0.0+build7']);
  });

  test('one row per wallet, its newest reproduced version, even when an older one was reproduced later', () => {
    const listed = [{ appId: 'example', androidAppId: 'com.example', iphoneAppId: 'id1', title: 'Example Wallet', url: '/mobile/example/' }];
    const { rows, summary } = reproducedRows([
      verification({ id: '1', version: '1.2.0', created_at: NOW - 10 * DAY }),
      verification({ id: '2', version: '1.10.0', status: 'not_reproducible', created_at: NOW - DAY }),
      verification({ id: '3', appId: 'id1', version: '1.1.0', platform: 'iphone', created_at: NOW - 2 * DAY }),
    ], listed, NOW);
    assert.deepEqual(rows.map(r => [r.title, r.version, r.date]), [['Example Wallet', '1.2.0', NOW - 10 * DAY]]);
    assert.deepEqual([summary.wallets, summary.recentWallets], [1, 1]);
  });

  test('of several names for the same version, the one with the newest result, whatever is read first', () => {
    const universal = verification({ id: '1', version: '2.13.1-Universal', created_at: NOW - 2 * DAY });
    const btcOnly = verification({ id: '2', version: '2.13.1-BTC only', created_at: NOW - DAY });
    const later = verification({ id: '3', pubkey: B, version: '2.13.1-Universal', status: 'not_reproducible', created_at: NOW });
    const shown = events => reproducedRows(events, wallets, NOW).rows.map(r => [r.version, r.against]);
    assert.deepEqual(shown([universal, btcOnly]), [['2.13.1-BTC only', 0]]);
    assert.deepEqual(shown([btcOnly, universal]), [['2.13.1-BTC only', 0]]);
    assert.deepEqual(shown([universal, btcOnly, later]), [['2.13.1-Universal', 1]], 'a dissent is a result too, as on the wallet page');
  });

  test('a dissent under another name of the same version is named with its date', () => {
    const { rows } = reproducedRows([
      verification({ id: '1', version: '3.21.0-BTC only', created_at: NOW - 60 * DAY }),
      verification({ id: '2', version: '3.21.0', pubkey: B, status: 'not_reproducible', created_at: NOW - 2 * DAY }),
      verification({ id: '3', version: '3.21.0', pubkey: B, status: 'not_reproducible', created_at: NOW - DAY }),
      verification({ id: '4', version: '3.21.0 - Multi', pubkey: B, status: 'ftbfs', created_at: NOW }),
      verification({ id: '5', version: '3.20.0', pubkey: B, status: 'not_reproducible', created_at: NOW }),
      verification({ id: '6', version: '3.21.0', appId: 'org.other', pubkey: B, status: 'not_reproducible', created_at: NOW }),
    ], wallets, NOW);
    assert.deepEqual(rows.map(r => [r.version, r.against, r.againstOtherNames]), [['3.21.0-BTC only', 0, [
      { version: '3.21.0 - Multi', verifiers: 1, date: NOW },
      { version: '3.21.0', verifiers: 1, date: NOW - DAY },
    ]]]);
  });

  test('events without an app id or version are ignored', () => {
    const odd = makeEvent({ id: 'x', pubkey: A, kind: verificationKind, created_at: 1, tags: [['status', 'reproducible']] });
    assert.equal(reproducedRows([odd], wallets, NOW).rows.length, 0);
  });
});

describe('groupByMonth / walletIndex', () => {
  test('groups consecutive rows by UTC month', () => {
    const rows = [{ date: Date.UTC(2026, 10, 2) / 1000 }, { date: Date.UTC(2026, 10, 1) / 1000 }, { date: Date.UTC(2026, 9, 30) / 1000 }];
    assert.deepEqual(groupByMonth(rows).map(g => [g.key, g.rows.length]), [['2026-11', 2], ['2026-10', 1]]);
  });
  test('finds a wallet by its page id, Android package or iPhone bundle id', () => {
    const index = walletIndex([{ appId: 'a', androidAppId: 'com.a', iphoneAppId: 'id1' }]);
    assert.ok(index.get('a') && index.get('com.a') && index.get('id1'));
  });
});

describe('renderReproduced', () => {
  test('draws months, wallet links as links, text from data as text, and a show-more button', async () => {
    const { renderReproduced } = await import('../../src/reproduced-wallets.mjs');
    const rows = [];
    for (let i = 0; i < 120; i++) {
      rows.push({ appId: `app${i}`, version: '1.0', platform: 'android', title: i === 0 ? '<img src=x onerror=alert(1)>' : `Wallet ${i}`, url: i === 1 ? '/mobile/w1/' : null, date: NOW - i * 3600, lastDate: NOW, verifiers: 1, against: i === 2 ? 1 : 0, againstOtherNames: i === 3 ? [{ version: '3.21.0', verifiers: 2, date: Date.UTC(2026, 11, 24) / 1000 }] : [] });
    }
    const root = document.createElement('div');
    renderReproduced(root, { rows, summary: { wallets: 120, recentWallets: 120, newest: NOW } });
    assert.equal(root.querySelectorAll('li').length, 100);
    assert.equal(root.querySelector('img:not(.reproduced__icon)'), null, 'a wallet title is text, never markup');
    assert.equal(root.querySelector('a').getAttribute('href'), '/mobile/w1/');
    assert.match(root.textContent, /120 wallets reproduced from source/);
    assert.match(root.textContent, /1 verifier could not reproduce it/);
    assert.match(root.querySelectorAll('li')[3].textContent, /2 verifiers could not reproduce 3\.21\.0 \(.*2026.*\)/);
    root.querySelector('button').click();
    assert.equal(root.querySelectorAll('li').length, 120);
    assert.equal(root.querySelector('button'), null);
  });
});
