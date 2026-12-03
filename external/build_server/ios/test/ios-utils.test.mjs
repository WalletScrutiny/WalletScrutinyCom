import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import { capText, decodeRecipe, encodeRecipe, extractZipEntry, FILE_NAMES_NOTE, formatDuration, inspectIpa, isAssetCatalog, isMarkedEncrypted, plainText, readSecretFile, readZipEntries } from '../ios-utils.mjs';
import { hasPython, makeStoreCopy, makeZip, removeTempDirs, sha256, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

describe('readSecretFile', () => {
  const write = content => {
    const file = path.join(tempDir('secret'), 'secret');
    fs.writeFileSync(file, content);
    return file;
  };

  test('the bare value and the shell forms give the same secret', () => {
    for (const content of [
      'github_pat_ABC123\n',
      "export IOS_BUILDS_GITHUB_TOKEN='github_pat_ABC123'\n",
      'export IOS_BUILDS_GITHUB_TOKEN="github_pat_ABC123"\n',
      'IOS_BUILDS_GITHUB_TOKEN=github_pat_ABC123',
      "# the token of the builds repository\n\nexport IOS_BUILDS_GITHUB_TOKEN='github_pat_ABC123'\n"
    ]) {
      assert.equal(readSecretFile(write(content), 'token'), 'github_pat_ABC123', content);
    }
  });

  test('a bare secret with "=" in it is kept whole', () => {
    for (const secret of ['correct=horse', 'Zm9vYmFyYmF6cXV4eA==', 'abcDEF123=', 'ABCDEF12=', 'ABCDEF1==', 'a=b=c']) {
      assert.equal(readSecretFile(write(`${secret}\n`), 'passphrase'), secret);
      assert.equal(readSecretFile(write(`export IPATOOL_KEYCHAIN_PASSPHRASE='${secret}'\n`), 'passphrase'), secret);
    }
  });

  test('refuses a file without one usable secret, without quoting it', () => {
    for (const content of ['', "export A='sekrit-AAA'\nexport B='sekrit-BBB'\n", "export A=''\n", 'sekrit-AAA sekrit-BBB\n']) {
      assert.throws(() => readSecretFile(write(content), 'token'), error => {
        assert.match(error.message, /^token: /);
        assert.doesNotMatch(error.message, /sekrit/);
        return true;
      });
    }
  });

  test('a missing file is named, with the reason', () => {
    assert.throws(() => readSecretFile('/nonexistent/abs-ios/secret', 'token'), /cannot read \/nonexistent\/abs-ios\/secret \(ENOENT\)/);
  });
});

describe('plainText', () => {
  test('keeps plain names and replaces everything a message could be misread by', () => {
    assert.equal(plainText('Frameworks/Lib.framework/Lib-2+x'), 'Frameworks/Lib.framework/Lib-2+x');
    assert.equal(plainText('@Carol see [this](https://x.test) `now`\n<b>'), '?Carol see ?this??https?//x.test? ?now???b?');
    assert.equal(plainText('a'.repeat(200), 10), 'aaaaaaaaaa...');
    assert.equal(plainText(null), '');
  });

  test('the notes that name files are told apart by how they start', () => {
    assert.ok(FILE_NAMES_NOTE.test('Differing: Demo, strings.txt'));
    assert.ok(FILE_NAMES_NOTE.test('Accepted by name only: x.embedded.mobileprovision'));
    assert.ok(!FILE_NAMES_NOTE.test('1 of 5 files are byte for byte the same. Result: 1 file differs.'));
  });
});

describe('isMarkedEncrypted', () => {
  // A 64-bit Mach-O header with one segment command and an encryption command.
  const machO = cryptId => {
    const header = Buffer.alloc(32);
    header.writeUInt32LE(0xfeedfacf, 0);
    header.writeUInt32LE(2, 16);
    header.writeUInt32LE(72 + 24, 20);
    const segment = Buffer.alloc(72);
    segment.writeUInt32LE(0x19, 0);
    segment.writeUInt32LE(72, 4);
    const encryption = Buffer.alloc(24);
    encryption.writeUInt32LE(0x2c, 0);
    encryption.writeUInt32LE(24, 4);
    encryption.writeUInt32LE(4096, 8);
    encryption.writeUInt32LE(8192, 12);
    encryption.writeUInt32LE(cryptId, 16);
    return Buffer.concat([header, segment, encryption]);
  };

  test('reads the flag of the encryption command', () => {
    assert.equal(isMarkedEncrypted(machO(1)), true);
    assert.equal(isMarkedEncrypted(machO(0)), false);
  });

  test('anything else is not marked, however it is cut or broken', () => {
    assert.equal(isMarkedEncrypted(Buffer.from('#!/bin/sh\n')), false);
    assert.equal(isMarkedEncrypted(Buffer.alloc(0)), false);
    assert.equal(isMarkedEncrypted(machO(1).subarray(0, 110)), false);
    const endless = machO(1);
    endless.writeUInt32LE(0, 36);
    assert.equal(isMarkedEncrypted(endless), false);
  });
});

describe('inspectIpa', { skip: !hasPython && 'needs python3 for the fixture apps' }, () => {
  test('finds the encrypted executable of a store copy and none in a rebuild', async () => {
    const copy = makeStoreCopy();
    assert.deepEqual(await inspectIpa(copy.ipaPath), { files: 5, oddNames: 0, encrypted: ['Payload/Demo.app/Demo'] });
    assert.deepEqual(await inspectIpa(copy.rebuilt), { files: 3, oddNames: 0, encrypted: [] });
  });

  test('counts the names the comparer\'s report could not carry on one line', async () => {
    const zip = makeZip(path.join(tempDir('names'), 'app.ipa'), {
      'Payload/Demo.app/plain name.txt': 'a',
      'Payload/Demo.app/sub/ inner space.txt': 'a',
      'Payload/Demo.app/line\nbreak.txt': 'a',
      'Payload/Demo.app/    indented.txt': 'a',
      'Payload/Demo.app/tab\there.txt': 'a',
      'Payload/Demo.app/\u00e9t\u00e9.txt': 'a'
    });
    assert.deepEqual(await inspectIpa(zip), { files: 6, oddNames: 3, encrypted: [] });
  });

  test('rejects a file that is no zip', async () => {
    const file = path.join(tempDir('names'), 'app.ipa');
    fs.writeFileSync(file, 'not a zip');
    await assert.rejects(inspectIpa(file), /cannot read app\.ipa/);
  });
});

describe('encodeRecipe', () => {
  test('round-trips and stays below the limit for a script of the largest allowed size', () => {
    // 48,235 bytes is the cap for build scripts; shell text compresses well.
    const script = Buffer.from('#!/usr/bin/env bash\n' + 'echo "building step $RANDOM of the wallet"\n'.repeat(1150));
    assert.ok(script.length > 48000);
    const encoded = encodeRecipe(script, 60000);
    assert.ok(encoded.length < 60000);
    assert.deepEqual(decodeRecipe(encoded), script);
  });

  test('refuses a script that does not fit', () => {
    assert.throws(() => encodeRecipe(Buffer.from('#!/bin/sh\n'), 10), /too large to send to the Mac/);
  });
});

describe('extractZipEntry', { skip: !hasPython && 'needs python3 to write the zip' }, () => {
  test('writes the named entry and nothing else', async () => {
    const dir = tempDir('extract');
    const zip = makeZip(path.join(dir, 'artifact.zip'), { 'unsigned.ipa': 'the app', 'sub/other.txt': 'no' });
    await extractZipEntry(zip, 'unsigned.ipa', path.join(dir, 'out.ipa'), { maxBytes: 100 });
    assert.equal(fs.readFileSync(path.join(dir, 'out.ipa'), 'utf8'), 'the app');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['artifact.zip', 'out.ipa']);
  });

  test('rejects an archive with an entry that points outside it', async () => {
    const dir = tempDir('extract');
    const zip = makeZip(path.join(dir, 'artifact.zip'), { 'unsigned.ipa': 'the app', '../escape.txt': 'no' });
    await assert.rejects(extractZipEntry(zip, 'unsigned.ipa', path.join(dir, 'out.ipa'), { maxBytes: 100 }), /invalid relative path/);
    assert.deepEqual(fs.readdirSync(dir), ['artifact.zip']);
    assert.equal(fs.existsSync(path.join(path.dirname(dir), 'escape.txt')), false);
  });

  test('rejects when the entry is missing or too large, and leaves no file', async () => {
    const dir = tempDir('extract');
    const zip = makeZip(path.join(dir, 'artifact.zip'), { 'other.ipa': 'x'.repeat(50) });
    await assert.rejects(extractZipEntry(zip, 'unsigned.ipa', path.join(dir, 'out.ipa'), { maxBytes: 100 }), /holds no unsigned\.ipa \(it holds: other\.ipa\)/);
    await assert.rejects(extractZipEntry(zip, 'other.ipa', path.join(dir, 'out.ipa'), { maxBytes: 10 }), /50 bytes, more than the 10 allowed/);
    assert.equal(fs.existsSync(path.join(dir, 'out.ipa')), false);
  });

  test('rejects a file that is not a zip', async () => {
    const dir = tempDir('extract');
    fs.writeFileSync(path.join(dir, 'artifact.zip'), 'not a zip');
    await assert.rejects(extractZipEntry(path.join(dir, 'artifact.zip'), 'unsigned.ipa', path.join(dir, 'out.ipa'), { maxBytes: 100 }), /cannot read artifact\.zip/);
  });
});

describe('formatDuration and capText', () => {
  test('durations read as minutes, then hours and minutes', () => {
    assert.equal(formatDuration(0), '0 min');
    assert.equal(formatDuration(7 * 60), '7 min');
    assert.equal(formatDuration(65 * 60), '1 h 05 min');
  });

  test('a long text keeps its start and its end', () => {
    assert.equal(capText('short', 100), 'short');
    const capped = capText(`START${'x'.repeat(1000)}END`, 100);
    assert.match(capped, /^START/);
    assert.match(capped, /END$/);
    assert.match(capped, /\[\.\.\. 908 bytes of the log left out \.\.\.\]/);
  });
});

describe('readZipEntries and isAssetCatalog', { skip: !hasPython && 'needs python3 to write the zip' }, () => {
  test('reads the asset catalogs of an app, wherever in it they are, and nothing else', async () => {
    const zip = makeZip(path.join(tempDir('zip'), 'app.ipa'), {
      'Payload/Demo.app/Assets.car': 'main',
      'Payload/Demo.app/Style.bundle/Assets.car': 'style',
      'Payload/Demo.app/Other.car': 'other',
      'Assets.car': 'outside the app'
    });
    const found = await readZipEntries(zip, isAssetCatalog, { maxBytes: 100 });
    assert.deepEqual(found.map(entry => [entry.name, entry.data.toString(), entry.sha256]), [
      ['Payload/Demo.app/Assets.car', 'main', sha256('main')],
      ['Payload/Demo.app/Style.bundle/Assets.car', 'style', sha256('style')]
    ]);
  });

  test('can give the hashes alone, and refuses more entries than allowed', async () => {
    const zip = makeZip(path.join(tempDir('zip'), 'app.ipa'), { 'Payload/A.app/Assets.car': 'a', 'Payload/A.app/B.bundle/Assets.car': 'b' });
    assert.deepEqual(await readZipEntries(zip, isAssetCatalog, { maxBytes: 10, keepData: false }), [
      { name: 'Payload/A.app/Assets.car', data: null, sha256: sha256('a') },
      { name: 'Payload/A.app/B.bundle/Assets.car', data: null, sha256: sha256('b') }
    ]);
    await assert.rejects(readZipEntries(zip, isAssetCatalog, { maxBytes: 10, maxEntries: 1 }), /more than 1 entries/);
  });

  test('refuses an entry larger than allowed, and a file that is not a zip', async () => {
    const zip = makeZip(path.join(tempDir('zip'), 'app.ipa'), { 'Payload/Demo.app/Assets.car': 'x'.repeat(50) });
    await assert.rejects(readZipEntries(zip, isAssetCatalog, { maxBytes: 10 }), /50 bytes, more than the 10 allowed/);
    const notZip = path.join(tempDir('zip'), 'not.ipa');
    fs.writeFileSync(notZip, 'plain text');
    await assert.rejects(readZipEntries(notZip, isAssetCatalog, { maxBytes: 10 }), /cannot read not\.ipa/);
  });
});
