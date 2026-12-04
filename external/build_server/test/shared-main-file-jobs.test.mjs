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

// Two Play split sets share base.apk. Each must be built in its own folder, or
// the second build empties the folder before the first result is read (#1040).
test('two file sets that share their main file each keep their own result', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-sharedmain-bin-'));
  try {
    installFakeAsciinema(binDir);
    const fixture = fileURLToPath(new URL('./fixtures/shared-main-file-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 60000
    });
    const out = JSON.parse(stdout.trim().split('\n').pop());

    assert.deepEqual(out.published, { en: 'reproducible', xxhdpi: 'not_reproducible' });
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
