import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { classifyComparison, comparerProblem, ensureComparer, parseComparerReport, runComparer } from '../comparer.mjs';
import { fakeComparer, hasPython, makeRebuiltIpa, removeTempDirs, sha256, tempDir } from './helpers.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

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
    assert.deepEqual(result.questioned, []);
  });

  test('differing code is not reproducible', () => {
    const result = classifyComparison({ code: 1, output: CODE_DIFFERS });
    assert.equal(result.outcome, 'not_reproducible');
    assert.deepEqual(result.different.map(file => file.name), ['Demo']);
  });

  test('only asset catalogs that could not be compared is inconclusive, never reproducible', () => {
    const result = classifyComparison({ code: 1, output: CATALOG_ONLY });
    assert.equal(result.outcome, 'inconclusive');
    assert.equal(result.reason, "everything else matches, but the asset catalog could not be compared: that needs Xcode's assetutil, which the build server does not have");
  });

  test('only asset catalogs the catalog reader could not read is inconclusive too', () => {
    const output = CATALOG_ONLY.replace('comparing asset catalogs needs assetutil from Xcode', 'assetutil could not read the catalog');
    const result = classifyComparison({ code: 1, output });
    assert.equal(result.outcome, 'inconclusive');
    assert.equal(result.reason, "everything else matches, but the asset catalog could not be compared: the build server's catalog reader could not read them");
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

  test('a report with a line that is no report line is never inconclusive', () => {
    const output = CATALOG_ONLY.replace('3 of 5', 'something unexpected\n3 of 5');
    assert.equal(classifyComparison({ code: 1, output }).outcome, 'not_reproducible');
  });

  // What a file name with line breaks in it writes into the report: a line
  // that reads as the asset catalog, a summary, and only then the real lines.
  test('a summary line further up does not end the report: the difference after it counts', () => {
    const forged = [
      '!/Assets.car                                              1          1 DIFFERENT',
      '    comparing asset catalogs needs assetutil from Xcode',
      '0 of 1 files are byte for byte the same',
      'z                                                         1          0 DIFFERENT',
      '    only in the first',
      'Demo                                                  33024      33734 DIFFERENT',
      '    encrypted code: 1 of 3 pages differ from the hashes the signature keeps of the code before encryption',
      '1 of 3 files are byte for byte the same',
      'the apps differ',
      ''
    ].join('\n');
    const report = parseComparerReport(forged);
    assert.deepEqual(report.summary, { same: 1, total: 3 });
    assert.deepEqual(report.unparsed, ['0 of 1 files are byte for byte the same']);
    const result = classifyComparison({ code: 1, output: forged });
    assert.equal(result.outcome, 'not_reproducible');
    assert.ok(result.different.some(file => file.name === 'Demo'));
  });

  test('a report with more or fewer lines than files that differ does not count as clean', () => {
    // One file line too many for "3 of 5": a name or a detail wrote a line of its own.
    const extra = CATALOG_ONLY.replace('3 of 5', 'Fake                                                      1          1 same contents\n3 of 5');
    assert.equal(classifyComparison({ code: 1, output: extra }).outcome, 'not_reproducible');
    // One too few: a line was taken for a detail of the file before.
    const hidden = MATCH.replace('SC_Info/Demo.sinf ', '    hidden ');
    assert.throws(() => classifyComparison({ code: 0, output: hidden }), /exited 0, but its report lists differences or does not add up/);
  });

  test('a file the comparer accepted by its name alone is not taken for a match', () => {
    for (const [line, why] of [
      ['main.jsbundle.embedded.mobileprovision                    9          9 signing file', 'the name only ends like a provisioning profile'],
      ['assets/embedded.mobileprovision                           9          9 signing file', 'a provisioning profile outside a bundle'],
      ['x_CodeSignature/CodeResources                             9          9 signing file', 'the folder only ends like _CodeSignature'],
      ['SC_Info/payload.js                                        9          9 App Store file', 'in both apps, with other contents'],
      ['SC_Info/payload.js                                        9          0 App Store file\n    only in the first', 'only in the rebuild'],
      ['Frameworks/Info.plist                                     9          9 App Store file', 'no file the store rewrites']
    ]) {
      const output = MATCH.replace('1 of 5', `${line}\n1 of 6`);
      const result = classifyComparison({ code: 0, output });
      assert.equal(result.outcome, 'inconclusive', why);
      assert.match(result.reason, /accepted a file as signing or App Store files that are not where such files belong, so it was not compared/);
      assert.equal(result.questioned.length, 1, why);
    }
  });

  test('signing files of the app and of the bundles inside it are accepted', () => {
    const lines = [
      'Frameworks/Lib.framework/_CodeSignature/CodeResources     0          8 signing file\n    only in the second',
      'PlugIns/Share.appex/_CodeSignature/CodeResources          0          8 signing file\n    only in the second',
      'PlugIns/Share.appex/embedded.mobileprovision              0          8 signing file\n    only in the second',
      'embedded.mobileprovision                                  0          8 signing file\n    only in the second',
      'Frameworks/Lib.framework/Assets.car                      10          8 App Store file\n    holds 3 of the first\'s 9 renditions'
    ];
    const output = MATCH.replace('1 of 5', `${lines.join('\n')}\n1 of 10`);
    assert.equal(classifyComparison({ code: 0, output }).outcome, 'reproducible');
  });

  test('encrypted code without hashes to compare with is inconclusive', () => {
    const output = 'Lib                                                   33024      33734 same outside the signature\n    12288 bytes of encrypted code not compared\n1 of 2 files are byte for byte the same\nno difference found, but 12288 bytes of encrypted code could not be compared\n';
    const result = classifyComparison({ code: 2, output });
    assert.equal(result.outcome, 'inconclusive');
    assert.match(result.reason, /keeps no usable pre-encryption hashes/);
  });

  test('throws when there is no report: an app the comparer refused', () => {
    assert.throws(() => classifyComparison({ code: 1, output: 'store.ipa holds a symbolic link\n' }), /^Error: the comparer gave no report \(exit code 1\)$/);
  });

  test('throws on exit code 0 with a difference listed, and on an unknown exit code', () => {
    assert.throws(() => classifyComparison({ code: 0, output: CODE_DIFFERS }), /exited 0, but its report lists differences/);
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

  test('two jobs that need it at once both get it', async () => {
    const { source, fetchImpl } = fakeComparer();
    const baseDir = path.join(tempDir('comparer'), 'state');
    const files = await Promise.all([ensureComparer({ baseDir, source, fetchImpl }), ensureComparer({ baseDir, source, fetchImpl })]);
    assert.deepEqual(files, Array(2).fill(path.join(baseDir, source.commit, 'compare.py')));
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
    const chunks = [];

    const run = await runComparer({ script, rebuilt: makeRebuiltIpa('CATALOG'), storeCopy: path.join(dir, 'store.ipa'), onOutput: chunk => chunks.push(chunk) });
    assert.equal(run.code, 1);
    assert.equal(chunks.join(''), run.output);
    assert.equal(classifyComparison(run).outcome, 'inconclusive');

    assert.equal(classifyComparison(await runComparer({ script, rebuilt: makeRebuiltIpa('SAME'), storeCopy: path.join(dir, 'store.ipa') })).outcome, 'reproducible');
    // Python wrote nothing next to the script.
    assert.deepEqual(fs.readdirSync(path.dirname(script)), ['compare.py']);
  });
});

describe('the xcrun stand-in (catalog-reader/xcrun)', { skip: (!hasPython && 'needs python3') || (process.platform === 'win32' && 'a script run by its #! line') }, () => {
  const XCRUN = new URL('../catalog-reader/xcrun', import.meta.url).pathname;
  const run = args => spawnSync(XCRUN, args, { encoding: 'utf8' });
  const images = [['logo.png', 2, 'aa'], ['icon@3x.png', 3, 'bbbb']];
  const write = (name, args) => {
    const file = path.join(tempDir('car'), name);
    const made = spawnSync('python3', ['-B', '-c', `import json, sys; sys.path.insert(0, ${JSON.stringify(FIXTURES)}); import make_car
images = [(name, scale, pixels.encode()) for name, scale, pixels in json.loads(sys.argv[1])]
open(sys.argv[2], "wb").write(make_car.catalog(images, **json.loads(sys.argv[3])))`, JSON.stringify(args.images ?? images), file, JSON.stringify(args.options ?? {})], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    return file;
  };
  const listing = file => {
    const listed = run(['assetutil', '--info', file]);
    assert.equal(listed.status, 0, listed.stderr);
    return JSON.parse(listed.stdout);
  };

  test('lists a catalog as assetutil does: a header, then each rendition with the SHA-256 and size of its stored bytes', () => {
    const file = write('Assets.car', {});
    const [header, ...renditions] = listing(file);
    assert.equal(header.CoreUIVersion, 975);
    assert.equal(header.AssetStorageVersion, 'Xcode 27.2 (27B52)');
    assert.deepEqual(header['Key Format'], ['kCRThemeAppearanceName', 'kCRThemeScaleName', 'kCRThemeIdiomName', 'kCRThemeIdentifierName', 'kCRThemeElementName', 'kCRThemePartName']);
    assert.deepEqual(header.Appearances, { UIAppearanceAny: 0 });
    assert.deepEqual([header.MainVersion, header.SchemaVersion, header.Platform, header.PlatformVersion], ['@(#)PROGRAM:CoreUI  PROJECT:CoreUI-975', 2, 'ios', '17.0']);
    assert.deepEqual(renditions.map(entry => [entry.Name, entry.RenditionName, entry.Scale, entry.PixelWidth]), [['logo.png', 'logo.png', 2, 2], ['icon', 'icon@3x.png', 3, 2]]);
    // The stored bytes of a rendition: its 184-byte header, then the pixels.
    const data = fs.readFileSync(file);
    const stored = data.subarray(data.indexOf('ISTC'), data.indexOf('ISTC') + 184 + 2);
    assert.equal(renditions[0].SizeOnDisk, 186);
    assert.equal(renditions[0].SHA1Digest, sha256(stored).toUpperCase());
  });

  test('two builds of the same catalog list alike; other pixels change only that rendition\'s digest', () => {
    const built = listing(write('built.car', {}));
    const rebuilt = listing(write('rebuilt.car', { options: { order: -1, stamp: 7 } }));
    assert.notDeepEqual(fs.readFileSync(write('a.car', {})), fs.readFileSync(write('b.car', { options: { order: -1, stamp: 7 } })));
    assert.deepEqual(rebuilt, built);
    const other = listing(write('other.car', { images: [images[0], ['icon@3x.png', 3, 'cccc']] }));
    assert.deepEqual(other.slice(0, 2), built.slice(0, 2));
    assert.notEqual(other[2].SHA1Digest, built[2].SHA1Digest);
    assert.deepEqual({ ...other[2], SHA1Digest: null }, { ...built[2], SHA1Digest: null });
  });

  test('reads trees of many leaves under an index node, wherever their blocks lie', () => {
    const many = Array.from({ length: 10 }, (_, index) => [`image${index}.png`, 2, String(index).repeat(8)]);
    const oneLeaf = listing(write('one.car', { images: many }));
    assert.equal(oneLeaf.length, 11);
    assert.deepEqual(listing(write('leaves.car', { images: many, options: { leaf: 3 } })), oneLeaf);
    assert.deepEqual(listing(write('moved.car', { images: many, options: { leaf: 3, order: -1, stamp: 5 } })), oneLeaf);
  });

  test('a tree whose leaves run in a circle fails instead of reading forever', () => {
    for (const leaf of [1, 3]) {
      const result = run(['assetutil', '--info', write('circle.car', { options: { leaf, circle: true } })]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /runs in a circle/);
    }
  });

  test('fails as assetutil would on anything that is no catalog, and answers nothing but assetutil --info', () => {
    const dir = tempDir('car');
    const good = fs.readFileSync(write('Assets.car', {}));
    const cases = {
      'not a BOM store': Buffer.from('no catalog\n'),
      'the catalog ends early': good.subarray(0, 40),
      'block lies past the end': good.subarray(0, good.length - 600)
    };
    for (const [why, bytes] of Object.entries(cases)) {
      const file = path.join(dir, 'broken.car');
      fs.writeFileSync(file, bytes);
      const result = run(['assetutil', '--info', file]);
      assert.equal(result.status, 1, why);
      assert.match(result.stderr, /^cannot read the asset catalog: /, why);
      assert.equal(result.stdout, '', why);
    }
    assert.equal(run(['assetutil', '--info', path.join(dir, 'missing.car')]).status, 1);
    assert.equal(run(['clang', '--version']).status, 64);
  });
});
