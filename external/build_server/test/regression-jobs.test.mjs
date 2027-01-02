import './setup.mjs';
import { after, before, describe, test } from 'node:test';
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

describe('a build alerts against the last result of its own board (#1082)', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-regression-bin-'));
  let out;
  before(() => {
    installFakeAsciinema(binDir);
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' };
    // Without the alert key nothing is sent.
    delete env.ALERT_NOSTR_NSEC_FILE;
    const fixture = fileURLToPath(new URL('./fixtures/regression-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], { env, encoding: 'utf8', timeout: 60000 });
    out = JSON.parse(stdout.trim().split('\n').pop());
  });
  after(() => fs.rmSync(binDir, { recursive: true, force: true }));

  // The start of the published result each alert compares with.
  const shown = alerts => alerts.map(({ fileName, fileKind, baseVerificationId, baseIsSameKind }) => [fileName, fileKind, baseVerificationId.slice(0, 8), baseIsSameKind]);

  test('a registered file', () => {
    assert.deepEqual(out.asset.rows, [{ arch: 'lilygo_tdisplay', endResult: 'not_reproducible' }]);
    assert.deepEqual(shown(out.asset.alerts), [['Bowser-Wallet-v0.8.4-lilygo_tdisplay.bin', 'lilygo_tdisplay / bin', '298b867e', 1]]);
    assert.equal(out.asset.alerts[0].fileKey, out.firmwareHash);
  });

  test('a release ABS found itself: every board, but not the one that was not_reproducible before', () => {
    assert.deepEqual(out.release.rows.map(({ arch, endResult }) => [arch, endResult]), [
      ['esp32_2432s028r', 'not_reproducible'],
      ['esp32_3248s035c', 'not_reproducible'],
      ['lilygo_tdisplay', 'not_reproducible'],
      ['waveshare_esp32_c6_lcd_1_3', 'not_reproducible']
    ]);
    assert.deepEqual(shown(out.release.alerts), [
      [null, 'esp32_2432s028r / bin', '2bd9b539', 1],
      [null, 'esp32_3248s035c / bin', '20ccc878', 1],
      [null, 'lilygo_tdisplay / bin', '298b867e', 1]
    ]);
    // No name is known, so the alert gives the hash the script reported.
    for (const { fileKey } of out.release.alerts) assert.match(fileKey, /^[0-9a-f]{64}$/);
  });

  test('the registrations are handed on to the releases', () => {
    assert.deepEqual(out.registeredNames, ['Bowser-Wallet-v0.8.4-lilygo_tdisplay.bin']);
  });
});
