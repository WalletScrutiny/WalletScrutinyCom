import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { nip19 } from 'nostr-tools';

// Stand-in for `asciinema rec --overwrite -c <command> <castFile>`: runs the
// command without its sleeps and records its output as it comes, one cast
// frame per chunk, so a build stopped at the time limit leaves its cast up to
// the stop, as asciinema does.
function installFakeAsciinema(binDir) {
  fs.writeFileSync(path.join(binDir, 'asciinema'), [
    '#!/bin/sh',
    'cmd=$(printf "%s" "$4" | sed -e "s/sleep [0-9]* *;//g")',
    `sh -c "$cmd" 2>&1 | "${process.execPath}" -e 'const fs = require("fs"); const f = process.argv[1]; fs.writeFileSync(f, JSON.stringify({ version: 2 }) + "\\n"); process.stdin.on("data", c => { fs.appendFileSync(f, JSON.stringify([0, "o", String(c)]) + "\\n"); })' "$5"`,
    '',
  ].join('\n'), { mode: 0o755 });
}

// Made-up secrets, laid out as the unit's credential folder.
const PUBLIC_TOKEN = `github_pat_11FAKE0000_${'pUbLiCoNlY'.repeat(6)}`;
const GITHUB_TOKEN = `ghp_${'FakeRealTok'.repeat(3)}xyz`;
const ALERT_HEX = '5e'.repeat(32);
const ALERT_NSEC = nip19.nsecEncode(Uint8Array.from(Buffer.from(ALERT_HEX, 'hex')));
const WS_BOT_HEX = '9d'.repeat(32);
const PASSPHRASE = 'not a real passphrase 42';

test('builds without a verdict are tried three times, then alerted with a redacted tail', () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-noverdict-bin-'));
  const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-noverdict-cred-'));
  // The folder for copies of the whole output, set up as the README says.
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-noverdict-copies-'));
  fs.chmodSync(copyDir, 0o2750);
  try {
    installFakeAsciinema(binDir);
    const cred = (name, value) => { fs.writeFileSync(path.join(credDir, name), `${value}\n`); return path.join(credDir, name); };
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      BUILD_SERVER_TEST: '1',
      BUILD_SERVER_DB_PATH: ':memory:',
      CREDENTIALS_DIRECTORY: credDir,
      GITHUB_PUBLIC_TOKEN_FILE: cred('build-server-gh-public-token', PUBLIC_TOKEN),
      WS_BOT_PK_FILE: cred('build-server-ws-bot-pk', WS_BOT_HEX),
      IPATOOL_PASSPHRASE_FILE: cred('build-server-ipatool-passphrase', PASSPHRASE),
      ABS_FAILED_OUTPUT_DIR: copyDir,
    };
    // In the folder, but not named in the environment: the alert key must
    // stay unset here, so nothing is sent.
    cred('source-analysis-alert-nsec', ALERT_NSEC);
    // A GitHub token no variable names: found because it is in the folder.
    cred('build-server-gh-token', GITHUB_TOKEN);
    delete env.ALERT_NOSTR_NSEC_FILE;
    const fixture = fileURLToPath(new URL('./fixtures/no-verdict-jobs.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [fixture, '--debug'], { env, encoding: 'utf8', timeout: 60000 });
    const out = JSON.parse(stdout.trim().split('\n').pop());

    assert.deepEqual(out.first, ['no_verdict']);
    assert.deepEqual(out.againAtOnce, ['no_verdict']);
    assert.deepEqual(out.second, ['no_verdict', 'no_verdict']);
    assert.deepEqual(out.third, ['no_verdict', 'no_verdict', 'error']);
    // Only the given-up run tries the next script.
    assert.equal(out.problemsAfterThird, 1);
    assert.deepEqual(out.fourth, ['no_verdict', 'no_verdict', 'error']);
    // A script given up while another is left: error row, next script asked
    // for, and no alert (the one alert below is for 1.0.0).
    assert.deepEqual(out.chained, ['no_verdict', 'no_verdict', 'error']);
    assert.equal(out.chainedProblems, 1);
    // Outage, no verdict, outage: three runs in all, given up as an outage.
    assert.deepEqual(out.mixedFirst, ['outage']);
    assert.deepEqual(out.mixedSecond, ['outage', 'no_verdict']);
    assert.deepEqual(out.mixedThird, ['outage', 'no_verdict', 'error']);
    assert.deepEqual(out.outageAlerts, [{ version: '2.0.0', tries: 3 }]);
    assert.deepEqual(out.ios, ['error']);
    // A time-limit hit is an error at once, tries the next script, and is not
    // tried again; the outage alerts above and the one alert below are not its.
    assert.deepEqual(out.timedOut, ['error']);
    assert.equal(out.timedOutProblems, 1);
    assert.deepEqual(out.timedOutAgain, ['error']);

    // Only builds no other alert covered: not 1.0.0 (no verdict), 2.0.0
    // (outage), 4.0.0 before its last script, nor iOS.
    assert.deepEqual(out.chainedLast, ['no_verdict', 'no_verdict', 'error', 'error']);
    assert.deepEqual(out.unpublished, ['error']);
    assert.deepEqual(out.rerun, ['no_verdict', 'no_verdict', 'error']);
    assert.equal(out.failedBuildAlerts.length, 4);
    const [rerun, chainedLast, timedOut, unpublished] = out.failedBuildAlerts;
    assert.equal(rerun.version, '1.0.0');
    assert.equal(rerun.scripts, 1);
    assert.match(rerun.reason, /^exited with code 1 after \d+ s and wrote no verdict$/);
    assert.deepEqual(chainedLast, { version: '4.0.0', scripts: 2, reason: 'was stopped at the time limit' });
    assert.deepEqual(timedOut, { version: '5.0.0', scripts: 1, reason: 'was stopped at the time limit' });
    assert.deepEqual(unpublished, { version: '6.0.0', scripts: 1, reason: 'wrote ftbfs but no binary hash, so ABS could not publish it' });
    // Force-rebuild rounds: fail, fail, fail, published, fail, fail, new
    // script fails, it fails again. Alerted at the first, fifth and seventh.
    assert.deepEqual(out.forcedAlerts, [1, 1, 1, 1, 2, 2, 3, 3]);
    assert.deepEqual(out.forced, ['error', 'error', 'error', 'ftbfs', 'error', 'error', 'error', 'error']);

    // #1053, point 3: another architecture is not muted by the first one's alert.
    assert.deepEqual(out.otherArch, ['error', 'error']);
    assert.deepEqual(out.otherArchAlerts.map(r => r.arch), ['aarch64', 'x86_64']);
    // #1053, point 3: the real publish step hands on its no-hash reason.
    assert.deepEqual(out.realNoHash, ['error']);
    assert.deepEqual(out.realNoHashAlert, { reason: 'wrote ftbfs but no binary hash, so ABS could not publish it' });

    // #1053, point 1: three uploads, then the result is kept, not rebuilt.
    assert.deepEqual(out.uploadFirst, ['upload_pending']);
    assert.deepEqual(out.uploadPending, { tries: 3, alertedAt: null });
    assert.deepEqual(out.uploadAgain, ['upload_pending'], 'the next round does not build it again');
    assert.deepEqual(out.uploadStillDown, { row: ['upload_pending'], tries: 4, sent: 0 });
    assert.equal(out.uploadAlerts.length, 1, 'alerted once after 6 hours, not every round');
    assert.match(out.uploadAlerts[0], /^🚨 \[upload failed\] @Carol ABS could not upload the recording of a finished build to Blossom/);
    assert.match(out.uploadAlerts[0], /test\.noverdict\.\d+ 8\.0\.0 \(linux, x86_64, appimage\): wrote reproducible; 5 failed uploads in 7 h 0 min/);
    assert.deepEqual(out.uploadRelayDown, { rows: ['upload_pending'], pending: 1, sent: [] }, 'uploaded, but no relay took it: still kept, no published message');
    assert.deepEqual(out.uploadUp, { rows: ['reproducible'], pending: 0, uploads: 2, events: ['8.0.0 reproducible'], alertFiles: [{ fileKey: 'ab'.repeat(32), fileKind: 'x86_64 / deb' }], sent: ['published 8.0.0 alerted=true'] });
    assert.deepEqual(out.changed, { rows: ['interrupted'], pending: 0, events: [] }, 'a changed result file is not published');
    assert.deepEqual(out.lost, {
      rows: ['error'],
      alert: { reason: 'wrote reproducible, but its recording upload failed and the result it left can no longer be published' },
      pending: 0
    });

    assert.equal(out.alerts.length, 1);
    const [alert] = out.alerts;
    assert.deepEqual(
      { ...alert, tail: undefined, durationSeconds: undefined, outputCopy: undefined },
      { version: '1.0.0', platform: 'linux', arch: 'x86_64', type: 'appimage', tries: 3, exitCode: 1, durationSeconds: undefined, tail: undefined, tailNote: null, outputCopy: undefined, outputCopyNote: null, notifiedAt: null }
    );
    assert.ok(Number.isInteger(alert.durationSeconds));
    // The script printed every secret; the tail keeps none of them.
    assert.match(alert.tail, /Step 3\/9: docker build failed: permission denied/);
    const basic = Buffer.from(`x-access-token:${PUBLIC_TOKEN}`).toString('base64');
    for (const secret of [PUBLIC_TOKEN, GITHUB_TOKEN, ALERT_NSEC, ALERT_HEX, WS_BOT_HEX, PASSPHRASE, basic.slice(20, 60)]) {
      assert.ok(!alert.tail.includes(secret), `left in the tail: ${secret.slice(0, 8)}`);
    }
    assert.match(alert.tail, /GITHUB_TOKEN=\[REDACTED\]/);

    // #1056: the [no verdict] alert names a cleaned copy of the whole output.
    assert.equal(path.dirname(alert.outputCopy), copyDir);
    const copy = fs.readFileSync(alert.outputCopy, 'utf8');
    assert.match(copy, /Step 3\/9: docker build failed: permission denied/);
    assert.match(copy, /GITHUB_TOKEN=\[REDACTED\]/);
    for (const secret of [PUBLIC_TOKEN, GITHUB_TOKEN, ALERT_NSEC, ALERT_HEX, WS_BOT_HEX, PASSPHRASE, basic.slice(20, 60)]) {
      assert.ok(!copy.includes(secret), `left in the copy: ${secret.slice(0, 8)}`);
    }
    // A build stopped at the time limit: its output up to the stop, in the
    // alert and in the copy, though it is not retried as a run without a
    // verdict (above).
    const timedOutCopy = out.failedBuildCopies.find(r => r.version === '5.0.0');
    assert.match(timedOutCopy.tail, /E: Failed to fetch https:\/\/snapshot\.ubuntu\.com\/x {2}503/);
    assert.equal(timedOutCopy.outputCopyNote, null);
    assert.match(fs.readFileSync(timedOutCopy.outputCopy, 'utf8'), /E: Failed to fetch/);
    // A kept result that can no longer be published (retryPendingUploads).
    const lostCopy = out.failedBuildCopies.find(r => r.version === '9.0.0');
    assert.match(lostCopy.tail, /lost build output/);
    assert.match(fs.readFileSync(lostCopy.outputCopy, 'utf8'), /lost build output/);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(credDir, { recursive: true, force: true });
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});
