import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fetchTrezorVersion } from '../../scripts/refreshHardware.mjs';

// A stand-in "node" first on PATH records what the Trezor helper would have
// been started with, and answers like trezor_fextractor.mjs --json.
test('fetchTrezorVersion passes the GitHub token in the environment, never as an argument', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-hardware-'));
  const record = path.join(dir, 'record');
  fs.writeFileSync(path.join(dir, 'node'), [
    '#!/bin/sh',
    `printf 'args=%s\\n' "$*" >> '${record}'`,
    `printf 'env=%s\\n' "$GITHUB_TOKEN" >> '${record}'`,
    'echo \'{"version":"2.9.4","date":"2026-12-01"}\'',
    ''
  ].join('\n'), { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
  try {
    const token = 'test-token-not-real';
    assert.deepEqual(await fetchTrezorVersion('trezor-safe-7', token), { version: '2.9.4', date: '2026-12-01' });
    const [args, env] = fs.readFileSync(record, 'utf8').trim().split('\n');
    assert.ok(!args.includes(token), `token on a command line: ${args}`);
    assert.ok(!/(^|\s)-g(\s|$)/.test(args.slice('args='.length)), `-g on a command line: ${args}`);
    assert.match(args, /--json --model T3W1$/);
    assert.equal(env, `env=${token}`);
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
