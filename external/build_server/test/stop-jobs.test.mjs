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

function runStopFixture(...args) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-stop-bin-'));
  try {
    installFakeAsciinema(binDir);
    const fixture = fileURLToPath(new URL('./fixtures/stop-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug', ...args], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 60000
    });
    return JSON.parse(stdout.trim().split('\n').pop());
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// A build killed by a service stop must not count as a failed script, which
// is never tried again, and no waiting build may start after the stop (#1041).
test('a stop marks the running build interrupted and starts no other build', () => {
  const out = runStopFixture();

  assert.equal(out.rows['1.0.0'], 'interrupted');
  // The waiting build never ran; the next start marks its row interrupted.
  assert.equal(out.rows['2.0.0'], 'queued');
  assert.equal(out.nextStarted, false);
  // No next script is queued for an interrupted build.
  assert.equal(out.problems, 0);
});

// A script can outlive the stop while the tool it runs is killed, and then
// takes its usual ftbfs path. ABS published such a verdict for Envoy on
// 2026-10-06, over five reproducible results (#1041).
test('a verdict written after the stop signal is not published', () => {
  const out = runStopFixture('--writes-ftbfs');

  // The script did write its verdict, so the test is about what ABS does with it.
  assert.equal(out.writtenVerdict, 'verdict: ftbfs');
  assert.equal(out.published, 0);
  assert.equal(out.rows['1.0.0'], 'interrupted');
});

// A build that is still fetching its files at the stop must not start its
// script: that script would not get the stop signal, and ABS would wait for it
// until systemd kills both (#1041).
test('a stop while a build is made ready starts no script', () => {
  const out = runStopFixture('--stop-while-preparing');

  // nextStarted: the marker file that the script writes exists.
  assert.equal(out.nextStarted, false);
  assert.equal(out.rows['1.0.0'], 'interrupted');
  assert.equal(out.problems, 0);
  assert.equal(out.published, 0);
});

// The result of a build that ended before the stop is published before ABS
// exits. Cut off in between, a release build keeps a row with a verdict and
// no published result, and is not built again (#1041).
test('a stop waits for a result that is being published', () => {
  const out = runStopFixture('--stop-while-publishing');

  assert.equal(out.publishing, true);
  assert.equal(out.published, 1);
});
