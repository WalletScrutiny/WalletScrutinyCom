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

test('jobs that hit an outage are tried three times, six hours apart, then given up', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-outage-bin-'));
  try {
    installFakeAsciinema(binDir);
    const fixture = fileURLToPath(new URL('./fixtures/outage-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 60000
    });
    const out = JSON.parse(stdout.trim().split('\n').pop());

    assert.deepEqual(out.first, ['outage']);
    // Within six hours of the outage run nothing is queued.
    assert.deepEqual(out.againAtOnce, ['outage']);
    assert.deepEqual(out.second, ['outage', 'outage']);
    // The third run ends the tries: an error row, as for any failed build.
    assert.deepEqual(out.third, ['outage', 'outage', 'error']);
    assert.equal(out.problemsAfterThird, 1);
    assert.deepEqual(out.fourth, ['outage', 'outage', 'error']);
    // An ftbfs with an outage line is held back instead of published.
    assert.deepEqual(out.ftbfs, ['outage']);
    // Without an outage line it is a no-verdict run, tried again too (#1043).
    assert.deepEqual(out.sourceError, ['no_verdict']);
    assert.deepEqual(out.alerts, [{ version: '1.0.0', outcome: 'no verdict', signs: 'HTTP 5xx', tries: 3 }]);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
