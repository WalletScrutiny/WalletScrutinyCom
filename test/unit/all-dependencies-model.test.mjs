import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { filterDependencies, mergeVersions, stateFromSearch, searchFromState, compareVersions } from '../../src/all-dependencies-model.mjs';

const VERDICTS = ['reproduced', 'almost', 'unknown-command'];
const row = (name, version, verdict, date = 0, wallets = null) => ({ ecosystem: 'npm', name, version, verdict, date, wallets });
const rows = [
  row('react', '18.2.0', 'reproduced', 30, 2),
  row('react', '18.10.0', 'almost', 20, 5),
  row('@babel/core', '7.0.0', 'unknown-command', 10, 9),
  row('react-dom', '18.2.0', 'reproduced', 40, 1),
];
const names = r => r.rows.map(x => `${x.name}@${x.version}`);

describe('filterDependencies', () => {
  test('by name with 1.10 after 1.9, all statuses, counts per verdict', () => {
    const r = filterDependencies(rows, { sort: 'name' });
    assert.deepEqual(names(r), ['@babel/core@7.0.0', 'react@18.2.0', 'react@18.10.0', 'react-dom@18.2.0']);
    assert.deepEqual(r.counts, { reproduced: 2, almost: 1, 'unknown-command': 1 });
    assert.equal(r.matched, 4);
  });

  test('the search narrows the counts; the status narrows only the rows', () => {
    const r = filterDependencies(rows, { query: 'React', verdict: 'reproduced' });
    assert.deepEqual(names(r), ['react@18.2.0', 'react-dom@18.2.0']);
    assert.deepEqual(r.counts, { reproduced: 2, almost: 1 });
    assert.equal(r.matched, 3);
  });

  test('name@version and a scoped name are found', () => {
    assert.deepEqual(names(filterDependencies(rows, { query: 'react@18.10' })), ['react@18.10.0']);
    assert.deepEqual(names(filterDependencies(rows, { query: '@babel/core' })), ['@babel/core@7.0.0']);
    assert.deepEqual(names(filterDependencies(rows, { query: 'vue' })), []);
  });

  test('most wallets and newest first', () => {
    assert.deepEqual(names(filterDependencies(rows, { sort: 'wallets' })), ['@babel/core@7.0.0', 'react@18.10.0', 'react@18.2.0', 'react-dom@18.2.0']);
    assert.deepEqual(names(filterDependencies(rows, { sort: 'newest' })), ['react-dom@18.2.0', 'react@18.2.0', 'react@18.10.0', '@babel/core@7.0.0']);
  });

  test('does not reorder the rows it was given', () => {
    const before = rows.map(x => x.name);
    filterDependencies(rows, { sort: 'name' });
    assert.deepEqual(rows.map(x => x.name), before);
  });
});

test('the type narrows the statuses; each type counts the search matches', () => {
  const mixed = [...rows, { ...row('serde', '1.0.0', 'reproduced', 5, 3), ecosystem: 'cargo' }];
  const r = filterDependencies(mixed, { ecosystem: 'cargo' });
  assert.deepEqual(names(r), ['serde@1.0.0']);
  assert.deepEqual(r.counts, { reproduced: 1 });
  assert.deepEqual(r.ecosystems, { npm: 4, cargo: 1 });
  assert.deepEqual(filterDependencies(mixed, { query: 'react', ecosystem: 'cargo' }).ecosystems, { npm: 3 });
});

describe('page state in the URL', () => {
  test('round trip, defaults left out', () => {
    const state = { query: ' lodash ', ecosystem: 'npm', verdict: 'almost', sort: 'newest' };
    assert.equal(searchFromState(state), '?q=lodash&type=npm&status=almost&sort=newest');
    assert.deepEqual(stateFromSearch('?q=lodash&type=npm&status=almost&sort=newest', VERDICTS), { query: 'lodash', ecosystem: 'npm', verdict: 'almost', sort: 'newest' });
    assert.equal(searchFromState({ query: '', verdict: '', sort: 'wallets' }), '');
    assert.equal(searchFromState({ query: '', verdict: '', sort: 'name' }), '?sort=name');
  });

  test('a list with its own default sort', () => {
    assert.equal(stateFromSearch('', VERDICTS, { name: 'Name' }, 'name').sort, 'name');
    assert.equal(searchFromState({ query: '', verdict: '', sort: 'name' }, 'name'), '');
  });

  test('an unknown status or sort falls back to the default', () => {
    assert.deepEqual(stateFromSearch('?type=<b>&status=constructor&sort=__proto__', VERDICTS), { query: '', ecosystem: '', verdict: '', sort: 'wallets' });
  });
});

test('compareVersions', () => {
  assert.ok(compareVersions('1.9.0', '1.10.0') < 0);
});

describe('mergeVersions', () => {
  const v = (version, verdict, date, wallets, walletIds, note = '') => ({ ...row('lib', version, verdict, date, wallets), walletIds, note, url: `u/${version}` });

  test('one row for versions with the same verdict, wallets and day, where the first stands', () => {
    const lines = mergeVersions([
      v('1.0.0', 'reproduced', 10, 2, ['a', 'b'], 'same'),
      row('other', '1.0.0', 'reproduced', 10, 2),
      v('1.1.0', 'reproduced', 10, 2, ['b', 'a'], 'same'),
      v('1.2.0', 'reproduced', 10, 2, ['a', 'b'], 'other note'),
    ]);
    assert.deepEqual(lines.map(l => `${l.name} ${l.versions.map(x => x.version).join(',')}`), ['lib 1.0.0,1.1.0,1.2.0', 'other 1.0.0']);
    assert.deepEqual(lines[0].versions.map(x => x.note), ['same', 'same', 'other note']);
    assert.equal(lines[0].versions[1].url, 'u/1.1.0');
  });

  test('a different verdict, day, wallet count or wallet keeps its own row', () => {
    const lines = mergeVersions([
      v('1.0.0', 'reproduced', 10, 2, ['a', 'b']),
      v('1.1.0', 'almost', 10, 2, ['a', 'b']),
      v('1.2.0', 'reproduced', 11, 2, ['a', 'b']),
      v('1.3.0', 'reproduced', 10, 3, ['a', 'b', 'c']),
      v('1.4.0', 'reproduced', 10, 2, ['a', 'c']),
    ]);
    assert.equal(lines.length, 5);
  });

  test('the same name in another ecosystem is another package', () => {
    const lines = mergeVersions([row('x', '1', 'reproduced', 1, 1), { ...row('x', '2', 'reproduced', 1, 1), ecosystem: 'cargo' }]);
    assert.equal(lines.length, 2);
  });
});
