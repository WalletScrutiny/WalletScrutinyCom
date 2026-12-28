import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { newestVerifications, walletRows, filterWallets } from '../../src/all-wallets-model.mjs';

const ev = (pubkey, appId, version, status, created_at) => ({
  kind: 30301, pubkey, created_at, tags: [['i', appId], ['version', version], ['status', status]],
});
const bitkit = { appId: 'bitkit', androidAppId: 'to.bitkit', title: 'Bitkit', url: '/mobile/bitkit/', folder: 'mobile', verdict: 'sourceavailable', group: 'sourceAvailable' };
const blue = { appId: 'blue', title: 'Blue', url: '/desktop/blue/', folder: 'desktop', verdict: 'sourceavailable', group: 'sourceAvailable' };
const bank = { appId: 'bank', title: 'Bank', url: '/mobile/bank/', folder: 'mobile', verdict: 'custodial', group: 'custodials' };
const gone = { appId: 'gone', title: 'Gone', folder: 'mobile', verdict: 'sourceavailable', archived: true };
const diy = { appId: 'diy', title: 'DIY', folder: 'others', verdict: 'diy' };
const wallets = [bitkit, blue, bank, gone, diy];

describe('newestVerifications', () => {
  test('the newest version by number, its best verdict, who gave it and who disagrees', () => {
    const newest = newestVerifications([
      ev('a', 'to.bitkit', '1.9.0', 'reproducible', 50),
      ev('a', 'to.bitkit', '1.10.0', 'not_reproducible', 10),
      ev('b', 'to.bitkit', '1.10.0', 'reproducible', 20),
      ev('c', 'to.bitkit', '1.10.0', 'reproducible', 15),
      ev('a', 'blue', '2.0', 'nosource', 40),
      ev('a', 'unknown', '1.0', 'reproducible', 40),
    ], wallets);
    assert.deepEqual([...newest.keys()], [bitkit]);
    const { version, verdict, verifiers, against, date } = newest.get(bitkit);
    assert.deepEqual({ version, verdict, verifiers, against, date }, { version: '1.10.0', verdict: 'reproducible', verifiers: 2, against: 1, date: 20 });
  });

  test('a release is newer than its test version', () => {
    const v = newestVerifications([ev('a', 'blue', '13.2.6-rc1', 'ftbfs', 1), ev('a', 'blue', '13.2.6', 'reproducible', 2)], wallets).get(blue);
    assert.equal(v.version, '13.2.6');
  });

  test('the name with the newest result wins when several names are the same version', () => {
    const newest = (bareDate, labelDate) => newestVerifications([
      ev('a', 'blue', '3.22.0', 'reproducible', bareDate),
      ev('a', 'blue', '3.22.0-BTC only', 'not_reproducible', labelDate),
    ], wallets).get(blue);
    assert.equal(newest(100, 200).version, '3.22.0-BTC only');
    assert.equal(newest(100, 200).verdict, 'not_reproducible');
    assert.equal(newest(200, 100).version, '3.22.0');
    assert.equal(newest(200, 100).verdict, 'reproducible');
  });

  test('not reproducible outranks failed to build; a verifier with both counts once', () => {
    const v = newestVerifications([ev('a', 'blue', '1', 'ftbfs', 1), ev('a', 'blue', '1', 'not_reproducible', 2)], wallets).get(blue);
    assert.equal(v.verdict, 'not_reproducible');
    assert.equal(v.against, 0);
  });
});

describe('walletRows and filterWallets', () => {
  const rows = walletRows(wallets, [ev('a', 'to.bitkit', '1.0', 'reproducible', 5), ev('a', 'blue', '2.0', 'ftbfs', 9)]);

  test('one row per product, archived ones left out, a verdict in no group is other', () => {
    assert.deepEqual(rows.map(r => `${r.title}:${r.group}:${r.verification?.verdict ?? '-'}`),
      ['Bitkit:sourceAvailable:reproducible', 'Blue:sourceAvailable:ftbfs', 'Bank:custodials:-', 'DIY:other:-']);
  });

  test('counts per group, and per verification verdict within the chosen group', () => {
    const all = filterWallets(rows);
    assert.deepEqual(all.counts, { sourceAvailable: 2, custodials: 1, other: 1 });
    assert.deepEqual(all.rows.map(r => r.title), ['Bank', 'Bitkit', 'Blue', 'DIY']);
    const passed = filterWallets(rows, { verdict: 'sourceAvailable', sub: 'ftbfs' });
    assert.deepEqual(passed.rows.map(r => r.title), ['Blue']);
    assert.deepEqual(passed.subCounts, { reproducible: 1, ftbfs: 1 });
    assert.equal(passed.grouped, 2);
    assert.deepEqual(filterWallets(rows, { verdict: 'custodials' }).subCounts, { none: 1 });
  });

  test('search, platform and newest verified first', () => {
    assert.deepEqual(filterWallets(rows, { query: 'BIT' }).rows.map(r => r.title), ['Bitkit']);
    assert.deepEqual(filterWallets(rows, { ecosystem: 'mobile' }).rows.map(r => r.title), ['Bank', 'Bitkit']);
    assert.deepEqual(filterWallets(rows, { sort: 'newest' }).rows.map(r => r.title), ['Blue', 'Bitkit', 'Bank', 'DIY']);
  });
});
