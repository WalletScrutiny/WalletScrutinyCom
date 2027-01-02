import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// Stand-in for `asciinema rec --overwrite -c <command> <castFile>`: runs the
// command without its sleeps and records its output as one cast frame.
function installFakeAsciinema(binDir) {
  fs.writeFileSync(path.join(binDir, 'asciinema'), [
    '#!/bin/sh',
    'cmd=$(printf "%s" "$4" | sed -e "s/sleep [0-9]* *;//g")',
    `sh -c "$cmd" 2>&1 | "${process.execPath}" -e 'let d = ""; process.stdin.on("data", c => { d += c; }).on("end", () => console.log(JSON.stringify({ version: 2 }) + "\\n" + JSON.stringify([0, "o", d])))' > "$5"`,
    '',
  ].join('\n'), { mode: 0o755 });
}

// Tangem 6.13.1: the newest script gave no verdict, as the source was not
// published yet, and an older script then wrote ftbfs.
test('an older script cannot publish ftbfs after the newest one gave no verdict', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-fallback-bin-'));
  try {
    installFakeAsciinema(binDir);
    const fixture = fileURLToPath(new URL('./fixtures/fallback-ftbfs-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 60000
    });
    const out = JSON.parse(stdout.trim().split('\n').pop());
    const givenUp = ['no_verdict', 'no_verdict', 'error'];

    // Nothing is published, and Carol gets one alert that says why.
    assert.deepEqual(out.olderFtbfs, {
      runs: [givenUp, ['error']],
      published: [],
      alerts: [{ table: 'failed_build_alerts', scripts: 2, reason: 'wrote ftbfs, but it is an older script and the newest one gave no result, so ABS did not publish it' }]
    });
    // The script after it is still tried, and its verdict counts.
    assert.deepEqual(out.olderFtbfsThenReproducible, { runs: [givenUp, ['error'], ['reproducible']], published: ['reproducible'], alerts: [] });
    // Other verdicts of an older script are published as before.
    assert.deepEqual(out.olderNotReproducible, { runs: [givenUp, ['not_reproducible']], published: ['not_reproducible'], alerts: [] });
    // So is the ftbfs of the newest script, and no older one is tried.
    assert.deepEqual(out.newestFtbfs, { runs: [['ftbfs'], []], published: ['ftbfs'], alerts: [] });
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
