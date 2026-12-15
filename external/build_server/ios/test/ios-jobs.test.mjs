import '../../test/setup.mjs';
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

test('an iOS job goes through the real queue: launcher, driver, database row, Buzz', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-ios-bin-'));
  try {
    installFakeAsciinema(binDir);
    const fixture = fileURLToPath(new URL('./fixtures/ios-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BUILD_SERVER_TEST: '1', BUILD_SERVER_DB_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 120000
    });
    const out = JSON.parse(stdout.trim().split('\n').pop());

    // The job ran ABS's launcher, which started the driver on the store copy
    // with the saved build script; no architecture or type is passed.
    assert.equal(out.launcherExists, true);
    assert.deepEqual(out.driverArgs, [
      '--app-id', '<app>',
      '--recipe', '<builds>/<app>_1.2.3/<app>_1.2.3_demo_build.sh',
      '--binary', '<work>/store/<app>/1.2.3/<app>-1.2.3.ipa',
      '--record', '<work>/store/<app>/1.2.3/record.json',
      '--out', '<builds>/<app>_1.2.3',
      '--token-file', '<work>/no-token',
      '--api-url', 'https://api.github.test',
      '--comparer-dir', '<work>/comparer',
      '--version', '1.2.3'
    ]);
    // The command a published verification would show names no file outside
    // the build folder: not the store copy, not where ABS keeps its secrets.
    assert.deepEqual([...new Set(out.commands)], ['<builds>/<app>_1.2.3/ios_verify.sh --version 1.2.3']);

    assert.equal(out.reproducible.outcome, 'store copy 1.2.3 handed to the queue');
    assert.deepEqual(out.reproducible.rows, ['iphone 1.2.3 script-1 reproducible']);
    // A result, published or not, is not built again with the same script.
    assert.deepEqual(out.sameScriptAgain.rows, ['iphone 1.2.3 script-1 reproducible']);
    // A newer script is.
    assert.deepEqual(out.inconclusive.rows.slice(1), ['iphone 1.2.3 script-2 inconclusive']);
    // A driver that fails leaves an error row, which is not retried.
    assert.deepEqual(out.failed.rows.slice(2), ['iphone 1.2.3 script-3 error']);
    assert.deepEqual(out.failedAgain.rows, out.failed.rows);
    // A GitHub outage is tried again later, like a package-server outage.
    assert.deepEqual(out.outage.rows.slice(3), ['iphone 1.2.3 script-4 outage']);
    // A store copy that already has a verification is not queued at all.
    assert.equal(out.verified.outcome, 'already verified');
    assert.deepEqual(out.verified.rows, out.outage.rows);

    assert.equal(out.sent.length, 3);
    assert.match(out.sent[0], /@Carol iOS result: test\.ios\.p\d+ 1\.2\.3: reproducible\n\n- from the stand-in driver\n\nNot published on Nostr\./);
    assert.match(out.sent[1], /1\.2\.3: inconclusive/);
    assert.match(out.sent[2], /iOS build without a result: test\.ios\.p\d+ 1\.2\.3\n\n- It stopped while fetching the rebuilt app\..*\n- Mac run: https:\/\/github\.test\/run\/9/);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
