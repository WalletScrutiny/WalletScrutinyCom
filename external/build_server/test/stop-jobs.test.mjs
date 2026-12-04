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

// A build killed by a service stop must not count as a failed script, which
// is never tried again, and no waiting build may start after the stop (#1041).
test('a stop marks the running build interrupted and starts no other build', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-stop-bin-'));
  try {
    installFakeAsciinema(binDir);
    const fixture = fileURLToPath(new URL('./fixtures/stop-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 60000
    });
    const out = JSON.parse(stdout.trim().split('\n').pop());

    assert.equal(out.rows['1.0.0'], 'interrupted');
    // The waiting build never ran; the next start marks its row interrupted.
    assert.equal(out.rows['2.0.0'], 'queued');
    assert.equal(out.nextStarted, false);
    // No next script is queued for an interrupted build.
    assert.equal(out.problems, 0);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
