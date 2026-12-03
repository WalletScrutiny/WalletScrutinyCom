import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import { capText, decodeRecipe, encodeRecipe, extractZipEntry, formatDuration, readSecretFile } from '../ios-utils.mjs';
import { hasPython, makeZip, removeTempDirs, tempDir } from './helpers.mjs';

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
