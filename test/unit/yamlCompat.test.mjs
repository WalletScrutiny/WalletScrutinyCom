import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as yaml from '../../scripts/yamlCompat.mjs';
import helper from '../../scripts/helper.mjs';

// Expected strings are what js-yaml 4.3.3 wrote for the same input. Our scripts
// rewrite tracked files, so js-yaml 5 must not change their format.

test('load keeps js-yaml 4 behaviour', () => {
  assert.ok(yaml.load('date: 2021-01-05\n').date instanceof Date);
  assert.deepEqual(yaml.load('base: &b {x: 1}\nmerged:\n  <<: *b\n  y: 2\n').merged, { x: 1, y: 2 });
  assert.equal(yaml.load(''), undefined);
  assert.equal(yaml.load('# only a comment\n'), null);
  assert.deepEqual(Object.keys(yaml.load('2021-01-05: [a]\n')), [String(new Date('2021-01-05'))]);
  assert.throws(() => yaml.load('a: 1\n---\nb: 2\n'));
});

test('dump quotes and folds like js-yaml 4', () => {
  const data = {
    url: 'https://web.archive.org/web/20210921103922/https://store.example.com/collections/ballet/products/pro/?utm_source=OfficialWebsite&utm_medium=x',
    country: 'NO',
    version: '0_43',
    time: '12:30',
    dash: '-a',
    empty: '',
    list: ['yes', 'plain']
  };
  assert.equal(yaml.dump(data, { lineWidth: 120 }),
    'url: >-\n  https://web.archive.org/web/20210921103922/https://store.example.com/collections/ballet/products/pro/?utm_source=OfficialWebsite&utm_medium=x\n' +
    "country: 'NO'\nversion: 0_43\ntime: '12:30'\ndash: '-a'\nempty: ''\nlist:\n  - 'yes'\n  - plain\n");
});

test('getResult writes empty values and dates like js-yaml 4', () => {
  const header = { title: 'X', released: null, updated: new Date('2021-01-05'), features: ['a'] };
  assert.equal(helper.getResult(header, 'body\n'), '---\ntitle: X\nreleased: \nupdated: 2021-01-05\nfeatures:\n- a\n\n---\n\nbody\n');
});
