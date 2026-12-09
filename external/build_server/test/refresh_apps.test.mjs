import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { parseRefreshOutput, refreshApps } from '../refresh_apps.mjs';

describe('parseRefreshOutput', () => {
  test('extracts appId and latestVersion from well-formed lines', () => {
    const output = [
      'Some noise before',
      '  appId: com.example.one  Current: 1.0.0  Latest: 1.2.3',
      '  appId: com.example.two  Current: 2.0.0  Latest: 2.5.0',
      'Trailing noise'
    ].join('\n');

    const parsed = parseRefreshOutput(output);
    assert.deepEqual(parsed, {
      'com.example.one': { latestVersion: '1.2.3' },
      'com.example.two': { latestVersion: '2.5.0' }
    });
  });

  test('returns an empty object when no line matches the expected shape', () => {
    assert.deepEqual(parseRefreshOutput(''), {});
    assert.deepEqual(parseRefreshOutput('only logging, no app info here'), {});
  });

  test('keeps the latest occurrence when an appId appears more than once', () => {
    const output = [
      '  appId: com.example.one  Current: 1.0.0  Latest: 1.2.3',
      '  appId: com.example.one  Current: 1.0.0  Latest: 1.2.4'
    ].join('\n');

    assert.deepEqual(parseRefreshOutput(output), {
      'com.example.one': { latestVersion: '1.2.4' }
    });
  });

  test('strips the tag prefix the way wallet files store versions', () => {
    const output = [
      '  appId: wasabi  Current: 2.8.4  Latest: v2.8.5',
      '  appId: trezorT  Current: 2.9.0  Latest: firmware/v9.27.1',
      '  appId: bitcoinknots  Current: 29.3  Latest: v29.4.3.knots20260508'
    ].join('\n');
    assert.deepEqual(parseRefreshOutput(output), {
      wasabi: { latestVersion: '2.8.5' },
      trezorT: { latestVersion: '9.27.1' },
      bitcoinknots: { latestVersion: '29.4.3.knots20260508' }
    });
  });

  test('captures latest versions that include spaces / suffixes after the number', () => {
    const output = '  appId: com.example.one  Current: 1.0.0  Latest: 1.2.3-rc1 (annotated)';
    assert.deepEqual(parseRefreshOutput(output), {
      'com.example.one': { latestVersion: '1.2.3-rc1 (annotated)' }
    });
  });
});

describe('refreshApps', () => {
  // A stand-in "node" first on PATH records what each refresh script would
  // have been started with, and prints one app line.
  test('passes the GitHub token in the environment, never as an argument', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-apps-'));
    const record = path.join(dir, 'record');
    fs.writeFileSync(path.join(dir, 'node'), [
      '#!/bin/sh',
      `printf 'args=%s\\n' "$*" >> '${record}'`,
      `printf 'env=%s\\n' "$GITHUB_TOKEN" >> '${record}'`,
      'echo "  appId: com.example.one  Current: 1.0.0  Latest: 1.2.3"',
      ''
    ].join('\n'), { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
    try {
      const token = 'test-token-not-real';
      const result = await refreshApps(token);
      assert.equal(result.total, 2);
      const lines = fs.readFileSync(record, 'utf8').trim().split('\n');
      const args = lines.filter(line => line.startsWith('args='));
      assert.equal(args.length, 2);
      for (const line of args) {
        assert.ok(!line.includes(token), `token on a command line: ${line}`);
        assert.ok(!/(^|\s)-g(\s|$)/.test(line.slice('args='.length)), `-g on a command line: ${line}`);
      }
      assert.deepEqual(lines.filter(line => line.startsWith('env=')), [`env=${token}`, `env=${token}`]);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
