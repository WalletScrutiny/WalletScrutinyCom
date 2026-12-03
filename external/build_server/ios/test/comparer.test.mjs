import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import { classifyComparison, comparerProblem, ensureComparer, parseComparerReport, runComparer } from '../comparer.mjs';
import { fakeComparer, hasPython, removeTempDirs, sha256, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

// Reports as compare.py of the pinned commit printed them for the fixture
// apps of make_ipas.py (2026-12-03).
const MATCH = `Demo                                                  33024      33734 same outside the signature
    12288 bytes of encrypted code match the hashes the signature keeps of the code before encryption
Info.plist                                              571        708 App Store file
    keys that differ: DTAppStoreToolsBuild, UISupportedDevices
SC_Info/Demo.sinf                                         0         12 App Store file
    only in the second
_CodeSignature/CodeResources                              0          8 signing file
    only in the second
1 of 5 files are byte for byte the same
the apps match outside the parts listed above
`;
const CODE_DIFFERS = MATCH
  .replace('same outside the signature\n    12288 bytes of encrypted code match', 'DIFFERENT\n    encrypted code: 1 of 3 pages differ from')
  .replace('the apps match outside the parts listed above', 'the apps differ');
const CATALOG_ONLY = `Assets.car                                               11         15 DIFFERENT
    comparing asset catalogs needs assetutil from Xcode
SC_Info/Demo.sinf                                         0          1 App Store file
    only in the second
3 of 5 files are byte for byte the same
the apps differ
`;

describe('parseComparerReport', () => {
  test('reads every entry with its details, and the summary', () => {
    const report = parseComparerReport(MATCH);
    assert.deepEqual(report.files.map(file => [file.name, file.status]), [
      ['Demo', 'same outside the signature'],
      ['Info.plist', 'App Store file'],
      ['SC_Info/Demo.sinf', 'App Store file'],
      ['_CodeSignature/CodeResources', 'signing file']
    ]);
    assert.deepEqual(report.files[1].details, ['keys that differ: DTAppStoreToolsBuild, UISupportedDevices']);
    assert.deepEqual(report.summary, { same: 1, total: 5 });
    assert.deepEqual(report.closing, ['the apps match outside the parts listed above']);
    assert.deepEqual(report.unparsed, []);
  });

  test('keeps a file name with spaces whole, and DIFFERENT IMAGES apart from DIFFERENT', () => {
    const report = parseComparerReport('My Wallet.app/my file.txt                                 0          1 DIFFERENT\nAssets.car   10   10 DIFFERENT IMAGES\n1 of 3 files are byte for byte the same\n');
    assert.deepEqual(report.files.map(file => [file.name, file.status]), [
      ['My Wallet.app/my file.txt', 'DIFFERENT'],
      ['Assets.car', 'DIFFERENT IMAGES']
    ]);
  });
});

describe('classifyComparison', () => {
  test('exit code 0 is reproducible', () => {
    const result = classifyComparison({ code: 0, output: MATCH });
    assert.equal(result.outcome, 'reproducible');
    assert.equal(result.counts, '1 of 5 files are byte for byte the same');
    assert.equal(result.reason, 'every difference is one the App Store or code signing makes');
  });

  test('differing code is not reproducible', () => {
    const result = classifyComparison({ code: 1, output: CODE_DIFFERS });
    assert.equal(result.outcome, 'not_reproducible');
    assert.deepEqual(result.different.map(file => file.name), ['Demo']);
  });

  test('only asset catalogs that could not be compared is inconclusive, never reproducible', () => {
    const result = classifyComparison({ code: 1, output: CATALOG_ONLY });
    assert.equal(result.outcome, 'inconclusive');
    assert.match(result.reason, /the asset catalog \(Assets\.car\) could not be compared/);
  });

  test('an asset catalog next to a real difference is not reproducible', () => {
    const output = CATALOG_ONLY.replace('3 of 5', 'strings.txt                                               6          6 DIFFERENT\n2 of 5');
    assert.equal(classifyComparison({ code: 1, output }).outcome, 'not_reproducible');
  });

  test('an asset catalog that differs for another reason is not reproducible', () => {
    for (const detail of ['only in the first', 'comparing asset catalogs needs assetutil from Xcode\n    executable permission only in the first']) {
      const output = CATALOG_ONLY.replace('comparing asset catalogs needs assetutil from Xcode', detail);
      assert.equal(classifyComparison({ code: 1, output }).outcome, 'not_reproducible', detail);
    }
  });

  test('a file that only looks like the asset catalog line does not make it inconclusive', () => {
    // A line the report format cannot produce, as a crafted file name could.
    const output = CATALOG_ONLY.replace('3 of 5', 'something unexpected\n3 of 5');
    assert.equal(classifyComparison({ code: 1, output }).outcome, 'not_reproducible');
  });

  test('encrypted code without hashes to compare with is inconclusive', () => {
    const output = '1 of 1 files are byte for byte the same\nno difference found, but 12288 bytes of encrypted code could not be compared\n';
    assert.equal(classifyComparison({ code: 2, output }).outcome, 'inconclusive');
  });

  test('throws when there is no report: an app the comparer refused', () => {
    assert.throws(() => classifyComparison({ code: 1, output: 'store.ipa holds a symbolic link\n' }), /gave no report \(exit code 1\): store\.ipa holds a symbolic link/);
  });

  test('throws on exit code 0 with a difference listed, and on an unknown exit code', () => {
    assert.throws(() => classifyComparison({ code: 0, output: CODE_DIFFERS }), /exited 0 but its report lists differences/);
    assert.throws(() => classifyComparison({ code: 7, output: MATCH }), /exit code 7/);
  });
});

describe('ensureComparer', () => {
  test('downloads the pinned files once and checks them on every call', async () => {
    const { source, fetchImpl, script } = fakeComparer();
    const baseDir = path.join(tempDir('comparer'), 'state');
    let requests = 0;
    const counting = url => { requests += 1; return fetchImpl(url); };

    const file = await ensureComparer({ baseDir, source, fetchImpl: counting });
    assert.equal(file, path.join(baseDir, source.commit, 'compare.py'));
    assert.equal(fs.readFileSync(file, 'utf8'), script);
    assert.equal(await ensureComparer({ baseDir, source, fetchImpl: counting }), file);
    assert.equal(requests, 1);
    assert.deepEqual(fs.readdirSync(baseDir), [source.commit]);
  });

  test('refuses a download whose SHA-256 differs and keeps nothing of it', async () => {
    const { source, fetchImpl } = fakeComparer();
    const baseDir = path.join(tempDir('comparer'), 'state');
    const pinned = { ...source, files: { 'compare.py': sha256('something else') } };
    await assert.rejects(ensureComparer({ baseDir, source: pinned, fetchImpl }), /does not have the expected SHA-256/);
    assert.deepEqual(fs.readdirSync(baseDir), []);
  });

  test('refuses a folder with a changed or an extra file, which Python would import', async () => {
    const { source, fetchImpl } = fakeComparer();
    const baseDir = path.join(tempDir('comparer'), 'state');
    const file = await ensureComparer({ baseDir, source, fetchImpl });
    const dir = path.dirname(file);

    fs.writeFileSync(path.join(dir, 'zipfile.py'), 'raise SystemExit(0)\n');
    assert.equal(comparerProblem(dir, source), 'unexpected files: zipfile.py');
    await assert.rejects(ensureComparer({ baseDir, source, fetchImpl }), /not the pinned one \(unexpected files: zipfile\.py\)/);

    fs.rmSync(path.join(dir, 'zipfile.py'));
    assert.equal(comparerProblem(dir, source), null);
    fs.appendFileSync(file, '# changed\n');
    assert.equal(comparerProblem(dir, source), 'compare.py does not have the expected SHA-256');
  });

  test('a failed download says which address answered what', async () => {
    const { source } = fakeComparer();
    const baseDir = path.join(tempDir('comparer'), 'state');
    await assert.rejects(
      ensureComparer({ baseDir, source, fetchImpl: async () => new Response('gone', { status: 404 }) }),
      /HTTP 404 for https:\/\/comparer\.test\/owner\/repo\/c{40}\/tools\/compare\.py/
    );
  });
});

describe('runComparer', { skip: !hasPython && 'needs python3' }, () => {
  test('passes --app-store, the rebuild and the store copy, and returns code and output', async () => {
    const { source, fetchImpl } = fakeComparer();
    const dir = tempDir('run');
    const script = await ensureComparer({ baseDir: path.join(dir, 'state'), source, fetchImpl });
    const rebuilt = path.join(dir, 'rebuilt.ipa');
    const chunks = [];

    fs.writeFileSync(rebuilt, 'CATALOG');
    const run = await runComparer({ script, rebuilt, storeCopy: path.join(dir, 'store.ipa'), onOutput: chunk => chunks.push(chunk) });
    assert.equal(run.code, 1);
    assert.equal(chunks.join(''), run.output);
    assert.equal(classifyComparison(run).outcome, 'inconclusive');

    fs.writeFileSync(rebuilt, 'SAME');
    assert.equal(classifyComparison(await runComparer({ script, rebuilt, storeCopy: path.join(dir, 'store.ipa') })).outcome, 'reproducible');
    // Python wrote nothing next to the script.
    assert.deepEqual(fs.readdirSync(path.dirname(script)), ['compare.py']);
  });
});
