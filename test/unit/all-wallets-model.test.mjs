import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { walletStatusRows, filterWallets } from '../../src/all-wallets-model.mjs';

const ev = (pubkey, appId, version, status, created_at, platform = 'android') => ({
  kind: 30301, pubkey, created_at,
  tags: [['i', appId], ['version', version], ['status', status], ['platform', platform]],
});
const wallets = [{ appId: 'io.bitkit', title: 'Bitkit', url: '/android/io.bitkit/' }];
const key = r => `${r.appId}@${r.version}:${r.verdict}`;

describe('walletStatusRows', () => {
  test('one row per version with its best verdict, who gave it and who disagrees, newest tried first', () => {
    const rows = walletStatusRows([
      ev('a', 'io.bitkit', '1.0.0', 'not_reproducible', 10),
      ev('b', 'io.bitkit', '1.0.0', 'reproducible', 20),
      ev('c', 'io.bitkit', '1.0.0', 'reproducible', 15),
      ev('a', 'org.other', '2.0', 'ftbfs', 30, 'iphone'),
      ev('a', 'org.other', '3.0', 'nosource', 40),
    ], wallets);
    assert.deepEqual(rows.map(key), ['org.other@2.0:ftbfs', 'io.bitkit@1.0.0:reproducible']);
    const [other, bitkit] = rows;
    assert.deepEqual({ title: bitkit.title, url: bitkit.url, verifiers: bitkit.verifiers, against: bitkit.against, date: bitkit.date },
      { title: 'Bitkit', url: '/android/io.bitkit/', verifiers: 2, against: 1, date: 20 });
    assert.deepEqual({ title: other.title, url: other.url, platform: other.platform }, { title: 'org.other', url: null, platform: 'iphone' });
  });

  test('not reproducible outranks failed to build; a verifier with both counts once', () => {
    const [row] = walletStatusRows([
      ev('a', 'x', '1', 'ftbfs', 1),
      ev('a', 'x', '1', 'not_reproducible', 2),
    ], []);
    assert.equal(row.verdict, 'not_reproducible');
    assert.equal(row.against, 0);
  });
});

describe('filterWallets', () => {
  const rows = walletStatusRows([
    ev('a', 'io.bitkit', '1.10.0', 'reproducible', 10),
    ev('a', 'io.bitkit', '1.9.0', 'ftbfs', 30),
    ev('a', 'com.blue', '2.0', 'reproducible', 20, 'iphone'),
  ], wallets);

  test('by name with 1.10 after 1.9, counts per platform and verdict', () => {
    const r = filterWallets(rows);
    assert.deepEqual(r.rows.map(key), ['io.bitkit@1.9.0:ftbfs', 'io.bitkit@1.10.0:reproducible', 'com.blue@2.0:reproducible']);
    assert.deepEqual(r.ecosystems, { android: 2, iphone: 1 });
    assert.deepEqual(r.counts, { reproducible: 2, ftbfs: 1 });
  });

  test('search by title or app ID, one platform, one verdict', () => {
    assert.deepEqual(filterWallets(rows, { query: 'BITKIT 1.10' }).rows.map(key), ['io.bitkit@1.10.0:reproducible']);
    assert.deepEqual(filterWallets(rows, { query: 'com.blue' }).rows.map(key), ['com.blue@2.0:reproducible']);
    const r = filterWallets(rows, { ecosystem: 'android', verdict: 'reproducible' });
    assert.deepEqual(r.rows.map(key), ['io.bitkit@1.10.0:reproducible']);
    assert.deepEqual(r.counts, { reproducible: 1, ftbfs: 1 });
    assert.equal(r.matched, 2);
  });

  test('newest tried first', () => {
    assert.deepEqual(filterWallets(rows, { sort: 'newest' }).rows.map(key), ['io.bitkit@1.9.0:ftbfs', 'com.blue@2.0:reproducible', 'io.bitkit@1.10.0:reproducible']);
  });
});
