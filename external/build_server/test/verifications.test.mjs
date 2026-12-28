import './setup.mjs';
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable } from 'node:stream';

import { readComparisonResults, readCastAppHashes, readCastOutput, processNewReleaseVerification, buildVerificationContent, downloadFileFromBlossom, downloadAssetFilesToDir, addJobToQueue, holdBackNoVerdict, holdBackOutage, queue, startCompilationJob, uploadBuildLock, uploadCastWithRetry, waitingFileSets } from '../verifications.mjs';
import { initDb, closeDb, insert, getById, findQueuedOrErroredSimilarAttempt, findErroredAttemptForBuildScript } from '../ddbbUtils.mjs';
import { DEBUG_APP_IDS } from '../config/config.mjs';
import { assetBundleRegistrationKind, assetRegistrationKind } from '../nostr-constants.mjs';
import { appLog, verificationsLog } from '../logger.mjs';

const debugBuildDir = fileURLToPath(new URL('../build_server_build_dir', import.meta.url));
const tempDirs = [];
const originalFetch = globalThis.fetch;

function makeTempDir(label) {
  const dir = path.join(debugBuildDir, `test-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  globalThis.fetch = originalFetch;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('buildVerificationContent', () => {
  const buildDir = '/opt/build-server-builds/com.example_abc_1.2.3';
  const base = {
    version: '1.2.3',
    hashes: ['ed61c19e'],
    basedOnId: 'verif-id',
    basedOnPubkey: 'verif-pubkey',
    scriptVersion: 'v0.1.9',
    command: `${buildDir}/com.example_abc_script.sh --binary ${buildDir}/base.apk`,
    buildDir
  };

  test('opens with the verdict in plain words, then the official hash', () => {
    const content = buildVerificationContent({ ...base, verdict: 'not_reproducible', architecture: 'arm64-v8a' });
    const lines = content.split('\n');
    assert.equal(lines[0], '**Not reproducible.** We built version 1.2.3 (arm64-v8a) from its public source code, and the result does not match the official app.');
    assert.equal(lines[2], '**Official app (SHA-256):** `ed61c19e`');
    assert.match(buildVerificationContent({ ...base, verdict: 'reproducible' }), /^\*\*Reproducible\.\*\* We built version 1\.2\.3 from/);
    assert.match(buildVerificationContent({ ...base, verdict: 'ftbfs' }), /^\*\*Failed to build\.\*\* We could not build version 1\.2\.3 from/);
  });

  test('an iPhone match names the copy our server downloaded and Apple\'s hashes, not what users download', () => {
    const [headline] = buildVerificationContent({ ...base, verdict: 'reproducible', platform: 'iphone' }).split('\n');
    assert.equal(headline, '**Reproducible.** We built version 1.2.3 from its public source code and it matches the copy our server downloaded from the App Store, going by the code hashes in Apple\'s signature.');
    assert.ok(buildVerificationContent({ ...base, verdict: 'reproducible', platform: 'android' }).includes('got the same app users download.'));
  });

  test('lists every official file hash when there are several', () => {
    const content = buildVerificationContent({ ...base, verdict: 'reproducible', hashes: ['aa', 'bb'] });
    assert.ok(content.includes('**Official files (SHA-256):**\n- `aa`\n- `bb`'));
  });

  test('puts the technical details in a collapsed block with build-dir paths made relative', () => {
    const content = buildVerificationContent({
      ...base,
      verdict: 'ftbfs',
      versionOverrideNote: 'The asset registration listed version 1.2; the APK versionName is 1.2.3.'
    });
    const details = content.slice(content.indexOf('<details>'));
    assert.ok(details.startsWith('<details>\n<summary>Other information</summary>\n\n'));
    assert.ok(details.includes('- Build script from verification `verif-id` by `verif-pubkey`'));
    assert.ok(details.includes('- Script version: v0.1.9'));
    assert.ok(details.includes('- Command: `com.example_abc_script.sh --binary base.apk`'));
    assert.ok(details.includes('- The asset registration listed version 1.2; the APK versionName is 1.2.3.'));
    assert.ok(!content.includes('/opt/build-server-builds'));
    assert.ok(content.trimEnd().endsWith('</details>'));
  });

  test('keeps script note lines apart and renders them as plain text', () => {
    const content = buildVerificationContent({
      ...base,
      verdict: 'not_reproducible',
      notes: `Diff file: ${buildDir}/comparison/diff.txt\n\n# 3 *differences* in <binary>\n- META-INF/*: signing files\n----\n.\n`
    });
    const notes = content.slice(content.indexOf('**Notes from the script**'));
    assert.equal(
      notes,
      '**Notes from the script**\n\n' +
      'Diff file: comparison/diff.txt  \n' +
      '\\# 3 \\*differences\\* in &lt;binary>  \n' +
      '- META-INF/\\*: signing files  \n' +
      '\\----\n\n' +
      '</details>\n'
    );
  });

  test('leaves out what is unknown', () => {
    const content = buildVerificationContent({ verdict: 'reproducible', version: '1.0' });
    assert.ok(!content.includes('SHA-256'));
    assert.ok(!content.includes('Notes from the script'));
    assert.ok(!content.includes('Script version'));
  });
});

describe('readComparisonResults', () => {
  test('returns undefined when COMPARISON_RESULTS.yaml is missing', () => {
    const buildDir = makeTempDir('comparison-missing');
    assert.equal(readComparisonResults(buildDir, 'x86_64', 'com.example', '1.0.0', 'release'), undefined);
  });

  test('parses verdict, script_version and notes from a nested yaml file', () => {
    const buildDir = makeTempDir('comparison-found');
    const nested = path.join(buildDir, 'output', 'artifacts');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(
      path.join(nested, 'COMPARISON_RESULTS.yaml'),
      [
        'verdict: reproducible',
        'script_version: 2.1.0',
        'notes: all good'
      ].join('\n')
    );

    assert.deepEqual(
      readComparisonResults(buildDir, 'x86_64', 'com.example', '1.0.0', 'release'),
      {
        verdict: 'reproducible',
        scriptVersion: '2.1.0',
        notes: 'all good',
        hashes: []
      }
    );
  });

  test('reads the reported hashes of the official binaries', () => {
    const buildDir = makeTempDir('comparison-hashes');
    const hash = 'ab'.repeat(32);
    fs.writeFileSync(
      path.join(buildDir, 'COMPARISON_RESULTS.yaml'),
      [
        'verdict: reproducible',
        'hashes:',
        `  - ${hash.toUpperCase()}`,
        `  - ${hash}`,
        '  - not-a-hash'
      ].join('\n')
    );
    assert.deepEqual(readComparisonResults(buildDir).hashes, [hash]);

    fs.writeFileSync(path.join(buildDir, 'COMPARISON_RESULTS.yaml'), `verdict: reproducible\nhashes: ${hash}\n`);
    assert.deepEqual(readComparisonResults(buildDir).hashes, [hash]);
  });

  test('falls back to results[0].status when verdict is missing', () => {
    const buildDir = makeTempDir('comparison-fallback');
    fs.writeFileSync(
      path.join(buildDir, 'COMPARISON_RESULTS.yaml'),
      [
        'results:',
        '  - status: not_reproducible'
      ].join('\n')
    );

    assert.deepEqual(
      readComparisonResults(buildDir, null, 'com.example', '1.0.0', null),
      {
        verdict: 'not_reproducible',
        scriptVersion: null,
        notes: null,
        hashes: []
      }
    );
  });
});

describe('readCastAppHashes', () => {
  const writeCast = (name, outputs) => {
    const castFile = path.join(makeTempDir(name), 'build.cast');
    const lines = [JSON.stringify({ version: 2, width: 80, height: 24 })];
    outputs.forEach((text, i) => lines.push(JSON.stringify([i, 'o', text])));
    fs.writeFileSync(castFile, lines.join('\n') + '\n');
    return castFile;
  };

  test('reads appHash from the results block, split across frames', () => {
    const hash = 'cd'.repeat(32);
    const castFile = writeCast('cast-apphash', [
      '\u001b[0;34m[INFO]\u001b[0m building\r\n',
      '===== Begin Results =====\r\nappId:          bitcoinknots\r\nappHash:        ',
      `${hash.toUpperCase()}\r\ncommit:         v1\r\n===== End Results =====\r\n`
    ]);
    assert.deepEqual(readCastAppHashes(castFile), [hash]);
  });

  test('the last appHash printed wins', () => {
    const castFile = writeCast('cast-apphash-last', [
      `appHash:        ${'11'.repeat(32)}\r\n`,
      `appHash:        ${'22'.repeat(32)}\r\n`
    ]);
    assert.deepEqual(readCastAppHashes(castFile), ['22'.repeat(32)]);
  });

  test('returns no hash for N/A, prose, or a missing cast', () => {
    const castFile = writeCast('cast-apphash-na', [
      'appHash:        N/A (no official release)\r\n',
      'appHash: sha256 of Bitcoin-Safe.deb exactly as downloaded\r\n'
    ]);
    assert.deepEqual(readCastAppHashes(castFile), []);
    assert.deepEqual(readCastAppHashes(path.join(makeTempDir('cast-none'), 'missing.cast')), []);
  });
});

describe('downloadAssetFilesToDir', () => {
  test('downloads each file in a bundle asset to the build directory', async () => {
    const dir = makeTempDir('bundle-download');
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const asset = {
      kind: assetBundleRegistrationKind,
      tags: [
        ['i', 'com.example.app'],
        ['version', '1.0.0'],
        ['platform', 'android'],
        ['x', hashA, 'extra.dat'],
        ['x', hashB, 'primary.apk'],
      ],
    };

    const fetchCalls = [];
    globalThis.fetch = async (url) => {
      fetchCalls.push(url);
      const hash = url.endsWith(hashA) ? hashA : hashB;
      return {
        ok: true,
        status: 200,
        body: Readable.toWeb(Readable.from([`payload-${hash.slice(0, 8)}`])),
      };
    };

    const result = await downloadAssetFilesToDir(asset, dir);

    assert.equal(result.success, true);
    assert.equal(result.primaryPath, path.join(dir, 'binary'));
    assert.equal(fs.readFileSync(path.join(dir, 'binary', 'primary.apk'), 'utf8'), `payload-${hashB.slice(0, 8)}`);
    assert.equal(fs.readFileSync(path.join(dir, 'binary', 'extra.dat'), 'utf8'), `payload-${hashA.slice(0, 8)}`);
    assert.equal(fetchCalls.length, 2);
  });

  test('single-file asset uses file path for --binary', async () => {
    const dir = makeTempDir('single-download');
    const hash = 'c'.repeat(64);
    const asset = {
      kind: assetRegistrationKind,
      tags: [
        ['i', 'com.example.app'],
        ['version', '1.0.0'],
        ['platform', 'android'],
        ['x', hash],
        ['file-name', 'app.apk'],
      ],
    };

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: Readable.toWeb(Readable.from(['apk-bytes'])),
    });

    const result = await downloadAssetFilesToDir(asset, dir);

    assert.equal(result.success, true);
    assert.equal(result.primaryPath, path.join(dir, 'app.apk'));
    assert.equal(result.primaryHash, hash);
    assert.equal(fs.readFileSync(path.join(dir, 'app.apk'), 'utf8'), 'apk-bytes');
    assert.equal(fs.existsSync(path.join(dir, 'binary')), false);
  });
});

describe('addJobToQueue forceRebuild', () => {
  function baseAttemptRow(overrides = {}) {
    return {
      appId: 'com.example',
      platform: 'linux',
      version: '1.2.3',
      arch: 'x86_64',
      type: 'release',
      verificationId: 'verif-1',
      buildScriptEventId: 'script-1',
      endResult: 'error',
      ...overrides,
    };
  }

  function baseJobArgs(overrides = {}) {
    return {
      verification: { id: 'verif-1' },
      appId: 'com.example',
      platform: 'linux',
      newWalletVersion: '1.2.3',
      architecture: 'x86_64',
      type: 'release',
      fileEventIdsForSHFiles: [],
      jobType: 'release',
      buildShFileEvent: {
        id: 'script-1',
        content: Buffer.from('#!/bin/bash\nexit 0').toString('base64'),
      },
      outputFileName: 'build.sh',
      ...overrides,
    };
  }

  test('does not queue again when a similar errored attempt exists', async () => {
    closeDb();
    initDb();
    queue.pause();
    const existingId = insert(baseAttemptRow());

    await addJobToQueue(baseJobArgs());

    const hit = findQueuedOrErroredSimilarAttempt(baseAttemptRow());
    assert.equal(hit.id, existingId);
    queue.clear();
    queue.start();
  });

  test('queues again when forceRebuild matches appId and version', async () => {
    closeDb();
    initDb();
    queue.pause();
    insert(baseAttemptRow());
    DEBUG_APP_IDS.forceRebuild = [{ appId: 'com.example', version: '1.2.3' }];

    try {
      await addJobToQueue(baseJobArgs());
      const queued = findQueuedOrErroredSimilarAttempt(baseAttemptRow({ endResult: 'queued' }));
      assert.ok(queued);
      assert.equal(queued.endResult, 'queued');
      assert.ok(findErroredAttemptForBuildScript(baseAttemptRow()));
    } finally {
      DEBUG_APP_IDS.forceRebuild = [];
      queue.clear();
      queue.start();
    }
  });
});

describe('downloadFileFromBlossom', () => {
  test('returns an HTTP error when Blossom responds with a non-2xx status', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      body: { cancel: async () => {} }
    });

    const result = await downloadFileFromBlossom('deadbeef', path.join(makeTempDir('download-404'), 'file.apk'));

    assert.deepEqual(result, {
      success: false,
      error: 'HTTP 404: file not found'
    });
  });

  test('streams the response body to disk on success', async () => {
    const dir = makeTempDir('download-ok');
    const destination = path.join(dir, 'downloaded.apk');
    const payload = 'binary-payload-for-test';

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: Readable.toWeb(Readable.from([payload]))
    });

    const result = await downloadFileFromBlossom('abc123', destination);

    assert.deepEqual(result, { success: true });
    assert.equal(fs.readFileSync(destination, 'utf8'), payload);
  });

  test('gives up on a download that stalls, and removes the partial file', async () => {
    const destination = path.join(makeTempDir('download-stall'), 'stalled.apk');
    // Like fetch, the body fails once the request's signal aborts.
    globalThis.fetch = async (url, { signal } = {}) => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          signal?.addEventListener('abort', () => controller.error(signal.reason));
        }
      })
    });

    // AbortSignal.timeout does not keep the process alive; a real socket would.
    const keepAlive = setTimeout(() => {}, 5000);
    const result = await downloadFileFromBlossom('abc123', destination, { timeoutMs: 100 });
    clearTimeout(keepAlive);

    assert.equal(result.success, false);
    assert.match(result.error, /^Stream failed:/);
    assert.equal(fs.existsSync(destination), false);
  });

  test('cleans up a partial file when streaming fails', async () => {
    const dir = makeTempDir('download-stream-error');
    const destination = path.join(dir, 'partial.apk');
    const failingStream = new Readable({
      read() {
        this.destroy(new Error('stream broke'));
      }
    });

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: Readable.toWeb(failingStream)
    });

    const result = await downloadFileFromBlossom('abc123', destination);

    assert.equal(result.success, false);
    assert.match(result.error, /^Stream failed:/);
    assert.equal(fs.existsSync(destination), false);
  });
});

describe('startCompilationJob exit codes', () => {
  // Stand-in for `asciinema rec --overwrite -c <command> <castFile>`: runs the
  // command without its sleeps and writes its output to the cast file, which
  // is where the real recorder leaves the scriptrc= marker.
  function installFakeAsciinema() {
    const binDir = makeTempDir('fake-asciinema-bin');
    const fake = path.join(binDir, 'asciinema');
    fs.writeFileSync(fake, [
      '#!/bin/sh',
      'cmd=$(printf "%s" "$4" | sed -e "s/sleep [0-9]* *;//g")',
      'sh -c "$cmd" > "$5" 2>&1',
      '',
    ].join('\n'), { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath}`;
    return () => { process.env.PATH = originalPath; };
  }

  function writeScript(dir, body) {
    const script = path.join(dir, 'test_build.sh');
    fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return script;
  }

  test('resolves when the script exits non-zero after writing verdict ftbfs', async () => {
    const restorePath = installFakeAsciinema();
    try {
      const buildDir = makeTempDir('ftbfs-exit-1');
      const script = writeScript(buildDir, 'printf "verdict: ftbfs\\n" > COMPARISON_RESULTS.yaml\nexit 1');

      const result = await startCompilationJob(buildDir, script, '1.0.0', null, null, null, 'android', 'com.example');

      assert.equal(result.buildDirForThisVerification, buildDir);
      assert.equal(readComparisonResults(buildDir).verdict, 'ftbfs');
    } finally {
      restorePath();
    }
  });

  test('rejects when the script exits non-zero without writing a verdict', async () => {
    const restorePath = installFakeAsciinema();
    try {
      const buildDir = makeTempDir('no-verdict-exit-1');
      const script = writeScript(buildDir, 'exit 3');

      await assert.rejects(
        startCompilationJob(buildDir, script, '1.0.0', null, null, null, 'android', 'com.example'),
        error => {
          assert.match(error.message, /exited with code 3/);
          // holdBackOutage reads this cast for outage lines.
          assert.match(fs.readFileSync(error.castFileName, 'utf8'), /scriptrc=3/);
          return true;
        }
      );
    } finally {
      restorePath();
    }
  });

  test('what the recorder prints reaches the error and the log only redacted, with exit code and duration', async () => {
    const binDir = makeTempDir('leaky-asciinema-bin');
    const token = `ghp_${'StdErr0ut'.repeat(4)}`;
    fs.writeFileSync(path.join(binDir, 'asciinema'), `#!/bin/sh\necho "> Authorization: token ${token}" >&2\necho "scriptrc=4" > "$5"\nexit 4\n`, { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath}`;
    const logged = [];
    const originalWarn = appLog.warn;
    appLog.warn = (...args) => { logged.push(args.map(String).join(' ')); };
    try {
      const buildDir = makeTempDir('leaky-stderr');
      await assert.rejects(
        startCompilationJob(buildDir, writeScript(buildDir, 'true'), '1.0.0', null, null, null, 'android', 'com.example'),
        error => {
          assert.match(error.message, /exited with code 4: > Authorization: \[REDACTED\]/);
          assert.ok(!error.message.includes(token));
          assert.equal(error.code, 4);
          assert.ok(Number.isInteger(error.durationSeconds));
          return true;
        }
      );
      assert.ok(logged.some(line => line.includes('child close stderr')));
      assert.ok(!logged.some(line => line.includes(token)));
    } finally {
      process.env.PATH = originalPath;
      appLog.warn = originalWarn;
    }
  });

  test('rejects when the script writes a verdict the server does not publish', async () => {
    const restorePath = installFakeAsciinema();
    try {
      const buildDir = makeTempDir('bad-verdict-exit-1');
      const script = writeScript(buildDir, 'printf "verdict: maybe\\n" > COMPARISON_RESULTS.yaml\nexit 1');

      await assert.rejects(
        startCompilationJob(buildDir, script, '1.0.0', null, null, null, 'android', 'com.example'),
        /exited with code 1/
      );
    } finally {
      restorePath();
    }
  });
});

describe('holdBackOutage', () => {
  const ASSET = 'a'.repeat(64);
  const OUTAGE_LINES = [
    'Err:5 https://snapshot.ubuntu.com/ubuntu jammy InRelease\r\n',
    '  503  Service Unavailable [IP: 185.125.189.37 443]\r\n',
    '\u001b[0;31m[ERROR]\u001b[0m apt-get update failed\r\nscriptrc=100\r\n'
  ];
  const SOURCE_ERROR_LINES = ['> Task :app:compileReleaseKotlin FAILED\r\n', 'e: Unresolved reference: foo\r\nscriptrc=1\r\n'];

  function attemptRow(overrides = {}) {
    return {
      appId: 'com.example',
      platform: 'android',
      version: '1.2.3',
      arch: '',
      type: '',
      verificationId: 'verif-1',
      buildScriptEventId: 'script-1',
      assetKey: ASSET,
      endResult: 'queued',
      ...overrides,
    };
  }

  // A finished run: its cast, and its build dir with the verdict it wrote.
  function finishedRun(label, outputs, verdict = null) {
    const buildDir = makeTempDir(label);
    const castFileName = path.join(makeTempDir(`${label}-cast`), 'build.cast');
    const lines = [JSON.stringify({ version: 2, width: 80, height: 24 })];
    outputs.forEach((text, i) => lines.push(JSON.stringify([i, 'o', text])));
    fs.writeFileSync(castFileName, lines.join('\n') + '\n');
    if (!verdict) {
      return { failed: true, castFileName };
    }
    fs.writeFileSync(path.join(buildDir, 'COMPARISON_RESULTS.yaml'), `verdict: ${verdict}\n`);
    return { castFileName, buildDirForThisVerification: buildDir };
  }

  function freshDb() {
    closeDb();
    initDb();
  }

  const noAlert = async () => assert.fail('must not alert');

  test('readCastOutput joins the frames and drops colour codes', () => {
    const { castFileName } = finishedRun('cast-output', OUTAGE_LINES);
    assert.equal(
      readCastOutput(castFileName),
      'Err:5 https://snapshot.ubuntu.com/ubuntu jammy InRelease\r\n  503  Service Unavailable [IP: 185.125.189.37 443]\r\n[ERROR] apt-get update failed\r\nscriptrc=100\r\n'
    );
    assert.equal(readCastOutput(path.join(makeTempDir('cast-output-none'), 'missing.cast')), '');
  });

  test('a run without a verdict whose cast shows an outage becomes an outage row', async () => {
    freshDb();
    const rowId = insert(attemptRow());
    const held = await holdBackOutage(finishedRun('outage-no-verdict', OUTAGE_LINES), attemptRow(), rowId, { enabled: true, alert: noAlert });
    assert.equal(held, 'retry');
    assert.equal(getById(rowId).endResult, 'outage');
    // Neither lookup that blocks a build finds it.
    assert.equal(findQueuedOrErroredSimilarAttempt(attemptRow()), undefined);
    assert.equal(findErroredAttemptForBuildScript(attemptRow()), undefined);
  });

  test('an ftbfs whose cast shows an outage is held back the same way', async () => {
    freshDb();
    const rowId = insert(attemptRow());
    const held = await holdBackOutage(finishedRun('outage-ftbfs', OUTAGE_LINES, 'ftbfs'), attemptRow(), rowId, { enabled: true, alert: noAlert });
    assert.equal(held, 'retry');
    assert.equal(getById(rowId).endResult, 'outage');
  });

  test('a verdict about the app is published even when a download was repeated', async () => {
    freshDb();
    for (const verdict of ['reproducible', 'not_reproducible']) {
      const rowId = insert(attemptRow());
      const held = await holdBackOutage(finishedRun(`outage-${verdict}`, OUTAGE_LINES, verdict), attemptRow(), rowId, { enabled: true, alert: noAlert });
      assert.equal(held, null, verdict);
      assert.equal(getById(rowId).endResult, 'queued', verdict);
    }
  });

  test('a result that is recorded but never published is not held back either', async () => {
    freshDb();
    const row = attemptRow({ platform: 'iphone', assetKey: '' });
    const rowId = insert(row);
    const held = await holdBackOutage(finishedRun('outage-inconclusive', OUTAGE_LINES, 'inconclusive'), row, rowId, { enabled: true, alert: noAlert });
    assert.equal(held, null);
    assert.equal(getById(rowId).endResult, 'queued');
  });

  test('a failure without an outage line takes the usual path', async () => {
    freshDb();
    const rowId = insert(attemptRow());
    for (const run of [finishedRun('source-error', SOURCE_ERROR_LINES), finishedRun('source-ftbfs', SOURCE_ERROR_LINES, 'ftbfs')]) {
      assert.equal(await holdBackOutage(run, attemptRow(), rowId, { enabled: true, alert: noAlert }), null);
    }
    assert.equal(getById(rowId).endResult, 'queued');
  });

  test('a job that never reached the script, or the flag off, takes the usual path', async () => {
    freshDb();
    const rowId = insert(attemptRow());
    assert.equal(await holdBackOutage(null, attemptRow(), rowId, { enabled: true, alert: noAlert }), null);
    assert.equal(await holdBackOutage({ failed: true, castFileName: null }, attemptRow(), rowId, { enabled: true, alert: noAlert }), null);
    assert.equal(await holdBackOutage(finishedRun('outage-off', OUTAGE_LINES), attemptRow(), rowId, { enabled: false, alert: noAlert }), null);
    assert.equal(getById(rowId).endResult, 'queued');
  });

  test('the third outage in a row gives up and alerts, without an outage row', async () => {
    freshDb();
    insert(attemptRow({ endResult: 'outage' }));
    insert(attemptRow({ endResult: 'outage' }));
    const rowId = insert(attemptRow());
    const alerts = [];
    const held = await holdBackOutage(finishedRun('outage-third', [...OUTAGE_LINES, '> Read timed out\r\n'], 'ftbfs'), attemptRow(), rowId, {
      enabled: true,
      alert: async (db, alertRow) => { alerts.push(alertRow); }
    });
    assert.equal(held, 'gave-up');
    // The caller marks the row as error, which blocks the build for good.
    assert.equal(getById(rowId).endResult, 'queued');
    assert.deepEqual(alerts, [{
      appId: 'com.example',
      version: '1.2.3',
      platform: 'android',
      outcome: 'ftbfs, held back',
      signs: ['HTTP 5xx', 'Read timed out'],
      tries: 3,
      buildScriptEventId: 'script-1'
    }]);
  });

  test('a verdict between two outages starts the count again', async () => {
    freshDb();
    insert(attemptRow({ endResult: 'outage' }));
    insert(attemptRow({ endResult: 'outage' }));
    insert(attemptRow({ endResult: 'not_reproducible' }));
    const rowId = insert(attemptRow());
    assert.equal(await holdBackOutage(finishedRun('outage-after-verdict', OUTAGE_LINES), attemptRow(), rowId, { enabled: true, alert: noAlert }), 'retry');
  });
});

describe('holdBackNoVerdict', () => {
  const ASSET = 'c'.repeat(64);
  const TOKEN = `ghp_${'N0tReal'.repeat(6)}`;
  const FAILED_LINES = ['Step 3/9 : RUN ./gradlew assembleRelease\r\n', `+ echo token ${TOKEN}\r\n`, 'FAILURE: Build failed with an exception.\r\nscriptrc=1\r\n'];

  function attemptRow(overrides = {}) {
    return {
      appId: 'com.example',
      platform: 'android',
      version: '1.2.3',
      arch: '',
      type: '',
      verificationId: 'verif-1',
      buildScriptEventId: 'd'.repeat(64),
      assetKey: ASSET,
      endResult: 'queued',
      ...overrides,
    };
  }

  function finishedRun(label, outputs, { verdict = null, failed = !verdict } = {}) {
    const buildDir = makeTempDir(label);
    const castFileName = path.join(makeTempDir(`${label}-cast`), 'build.cast');
    const lines = [JSON.stringify({ version: 2, width: 80, height: 24 })];
    outputs.forEach((text, i) => lines.push(JSON.stringify([i, 'o', text])));
    fs.writeFileSync(castFileName, lines.join('\n') + '\n');
    if (verdict) {
      fs.writeFileSync(path.join(buildDir, 'COMPARISON_RESULTS.yaml'), `verdict: ${verdict}\n`);
    }
    return failed
      ? { failed: true, castFileName, exitCode: 1, durationSeconds: 45 }
      : { castFileName, buildDirForThisVerification: buildDir, exitCode: 0, durationSeconds: 45 };
  }

  function freshDb() {
    closeDb();
    initDb();
  }

  const noAlert = async () => assert.fail('must not alert');
  const tailOf = () => ({ tail: 'FAILURE: Build failed with an exception.', note: undefined });

  test('a run that exited without a verdict becomes a no_verdict row and is tried again', async () => {
    freshDb();
    const rowId = insert(attemptRow());
    assert.equal(await holdBackNoVerdict(finishedRun('nv-failed', FAILED_LINES), attemptRow(), rowId, { enabled: true, alert: noAlert }), 'retry');
    assert.equal(getById(rowId).endResult, 'no_verdict');
    // Neither lookup that blocks a build finds it, so no next script is tried yet.
    assert.equal(findQueuedOrErroredSimilarAttempt(attemptRow()), undefined);
    assert.equal(findErroredAttemptForBuildScript(attemptRow()), undefined);
  });

  test('so does a run that exited 0 without a verdict, or with one ABS does not know', async () => {
    freshDb();
    for (const [label, verdict] of [['nv-zero', null], ['nv-unknown', 'maybe']]) {
      const rowId = insert(attemptRow({ version: label }));
      const run = finishedRun(label, FAILED_LINES, { verdict, failed: false });
      assert.equal(await holdBackNoVerdict(run, attemptRow({ version: label }), rowId, { enabled: true, alert: noAlert }), 'retry', label);
    }
  });

  test('a verdict, a recorded-only result, a killed job or the flag off take the usual path', async () => {
    freshDb();
    const rowId = insert(attemptRow());
    for (const verdict of ['reproducible', 'not_reproducible', 'ftbfs', 'inconclusive']) {
      assert.equal(await holdBackNoVerdict(finishedRun(`nv-${verdict}`, FAILED_LINES, { verdict }), attemptRow(), rowId, { enabled: true, alert: noAlert }), null, verdict);
    }
    assert.equal(await holdBackNoVerdict(null, attemptRow(), rowId, { enabled: true, alert: noAlert }), null);
    assert.equal(await holdBackNoVerdict({ failed: true, castFileName: null }, attemptRow(), rowId, { enabled: true, alert: noAlert }), null);
    assert.equal(await holdBackNoVerdict(finishedRun('nv-off', FAILED_LINES), attemptRow(), rowId, { enabled: false, alert: noAlert }), null);
    assert.equal(getById(rowId).endResult, 'queued');
  });

  test('the third try gives up and alerts with what the alert needs', async () => {
    freshDb();
    insert(attemptRow({ endResult: 'no_verdict' }));
    insert(attemptRow({ endResult: 'no_verdict' }));
    const rowId = insert(attemptRow());
    const alerts = [];
    const copies = [];
    const held = await holdBackNoVerdict(finishedRun('nv-third', FAILED_LINES), attemptRow(), rowId, {
      assetEventId: 'e'.repeat(64),
      enabled: true,
      tailOf,
      alert: async (db, alertRow) => { alerts.push(alertRow); },
      saveCopy: (output, build) => { copies.push({ output, build }); return { path: '/srv/copies/c.output.txt' }; }
    });
    assert.equal(held, 'gave-up');
    // The caller marks the row as error, which tries the next script.
    assert.equal(getById(rowId).endResult, 'queued');
    assert.deepEqual(alerts, [{
      appId: 'com.example',
      version: '1.2.3',
      platform: 'android',
      arch: '',
      type: '',
      assetKey: ASSET,
      assetEventId: 'e'.repeat(64),
      tries: 3,
      exitCode: 1,
      durationSeconds: 45,
      buildScriptEventId: 'd'.repeat(64),
      tail: 'FAILURE: Build failed with an exception.',
      tailNote: null,
      copyPath: '/srv/copies/c.output.txt',
      copyNote: null
    }]);
    // The whole output goes to the copy (#1056).
    assert.equal(copies.length, 1);
    assert.deepEqual(copies[0].build, { appId: 'com.example', version: '1.2.3', rowId });
    assert.ok(copies[0].output.includes('FAILURE: Build failed with an exception.'));
  });

  test('no alert while another script is left for the build', async () => {
    freshDb();
    insert(attemptRow({ endResult: 'no_verdict' }));
    insert(attemptRow({ endResult: 'no_verdict' }));
    const rowId = insert(attemptRow());
    // Given up for this script, so the caller tries the next one; no alert.
    assert.equal(await holdBackNoVerdict(finishedRun('nv-next', FAILED_LINES), attemptRow(), rowId, { enabled: true, tailOf, alert: noAlert, hasNextScript: () => true }), 'gave-up');
    // The last script of the build alerts.
    const last = attemptRow({ buildScriptEventId: '9'.repeat(64) });
    insert({ ...last, endResult: 'no_verdict' });
    insert({ ...last, endResult: 'no_verdict' });
    const lastRowId = insert(last);
    const alerts = [];
    assert.equal(await holdBackNoVerdict(finishedRun('nv-last', FAILED_LINES), last, lastRowId, { enabled: true, tailOf, alert: async (db, alertRow) => { alerts.push(alertRow.buildScriptEventId); }, hasNextScript: () => false }), 'gave-up');
    assert.deepEqual(alerts, ['9'.repeat(64)]);
  });

  test('outage runs and no-verdict runs share the three tries', async () => {
    freshDb();
    insert(attemptRow({ endResult: 'outage' }));
    insert(attemptRow({ endResult: 'no_verdict' }));
    const rowId = insert(attemptRow());
    let alerted = 0;
    assert.equal(await holdBackNoVerdict(finishedRun('nv-shared', FAILED_LINES), attemptRow(), rowId, { enabled: true, tailOf, alert: async () => { alerted++; } }), 'gave-up');
    assert.equal(alerted, 1);
  });

  test('the tail is redacted by default and never logged', async () => {
    freshDb();
    insert(attemptRow({ endResult: 'no_verdict' }));
    insert(attemptRow({ endResult: 'no_verdict' }));
    const rowId = insert(attemptRow());
    const logged = [];
    const spied = [appLog, verificationsLog].flatMap(log => ['debug', 'info', 'warn', 'error'].map(level => [log, level, log[level]]));
    for (const [log, level] of spied) log[level] = (...args) => { logged.push(args.map(String).join(' ')); };
    const alerts = [];
    try {
      await holdBackNoVerdict(finishedRun('nv-redact', FAILED_LINES), attemptRow(), rowId, {
        enabled: true,
        alert: async (db, alertRow) => { alerts.push(alertRow); }
      });
    } finally {
      for (const [log, level, original] of spied) log[level] = original;
    }
    assert.ok(alerts[0].tail.includes('FAILURE: Build failed'));
    assert.ok(!alerts[0].tail.includes(TOKEN));
    assert.ok(logged.length > 0);
    for (const line of logged) {
      assert.ok(!line.includes(TOKEN) && !line.includes('Build failed with an exception'), line);
    }
  });
});

describe('holdBackOutage logs the first outage line only redacted', () => {
  test('a token on the outage line does not reach the log, and a failed redaction drops the line', async () => {
    closeDb();
    initDb();
    const token = `ghp_${'0utAge'.repeat(7)}`;
    const row = { appId: 'com.example', platform: 'android', version: '1.2.3', arch: '', type: '', verificationId: 'v', buildScriptEventId: 's', assetKey: 'f'.repeat(64), endResult: 'queued' };
    const castFileName = path.join(makeTempDir('outage-log'), 'build.cast');
    fs.writeFileSync(castFileName, [JSON.stringify({ version: 2 }), JSON.stringify([0, 'o', `curl https://x:${token}@example.org/a: The requested URL returned error: 503\r\nscriptrc=1\r\n`])].join('\n') + '\n');
    for (const [redactOutput, expectFirst] of [[undefined, true], [() => null, false]]) {
      const logged = [];
      const original = appLog.info;
      appLog.info = (...args) => { logged.push(args.map(String).join(' ')); };
      try {
        const rowId = insert(row);
        await holdBackOutage({ failed: true, castFileName }, row, rowId, { enabled: true, alert: async () => {}, ...(redactOutput && { redactOutput }) });
      } finally {
        appLog.info = original;
      }
      const signLine = logged.find(line => line.includes('HTTP 5xx on'));
      assert.ok(signLine);
      assert.ok(!logged.some(line => line.includes(token)));
      assert.equal(signLine.includes('first: curl https://[REDACTED]@example.org'), expectFirst, signLine);
    }
  });
});

describe('addJobToQueue after an outage', () => {
  const ASSET = 'b'.repeat(64);

  function outageRow(overrides = {}) {
    return {
      appId: 'com.example',
      platform: 'android',
      version: '1.2.3',
      arch: '',
      type: '',
      verificationId: 'verif-1',
      buildScriptEventId: 'script-1',
      assetKey: ASSET,
      endResult: 'outage',
      ...overrides,
    };
  }

  function jobArgs(overrides = {}) {
    return {
      verification: { id: 'verif-1' },
      appId: 'com.example',
      platform: 'android',
      newWalletVersion: '1.2.3',
      architecture: null,
      type: null,
      fileEventIdsForSHFiles: [],
      fileHash: ASSET,
      assetKey: ASSET,
      jobType: 'asset',
      buildShFileEvent: { id: 'script-1', content: Buffer.from('#!/bin/bash\nexit 0').toString('base64') },
      ...overrides,
    };
  }

  const queuedRows = () => initDb().prepare("SELECT COUNT(*) AS n FROM verifications WHERE endResult = 'queued'").get().n;

  test('waits six hours after the outage run, then queues the build again', async () => {
    closeDb();
    initDb();
    queue.pause();
    try {
      const outageId = insert(outageRow());
      await addJobToQueue(jobArgs());
      assert.equal(queuedRows(), 0);

      initDb().prepare("UPDATE verifications SET updatedAt = datetime('now', '-5 hours', '-59 minutes') WHERE id = ?").run(outageId);
      await addJobToQueue(jobArgs());
      assert.equal(queuedRows(), 0);

      initDb().prepare("UPDATE verifications SET updatedAt = datetime('now', '-6 hours', '-1 minutes') WHERE id = ?").run(outageId);
      await addJobToQueue(jobArgs());
      assert.equal(queuedRows(), 1);
    } finally {
      queue.clear();
      queue.start();
    }
  });

  test('the wait is per script and file set', async () => {
    closeDb();
    initDb();
    queue.pause();
    try {
      insert(outageRow());
      await addJobToQueue(jobArgs({ assetKey: 'c'.repeat(64), fileHash: 'c'.repeat(64) }));
      assert.equal(queuedRows(), 1);
      await addJobToQueue(jobArgs({ buildShFileEvent: { id: 'script-2', content: Buffer.from('#!/bin/bash\nexit 0').toString('base64') } }));
      assert.equal(queuedRows(), 2);
    } finally {
      queue.clear();
      queue.start();
    }
  });
});

describe('addJobToQueue asset key', () => {
  const EN_SET = 'e'.repeat(64);
  const ES_SET = 'f'.repeat(64);

  function assetJobArgs(overrides = {}) {
    return {
      verification: { id: 'verif-1' },
      appId: 'world.bitkey.app',
      platform: 'android',
      newWalletVersion: '2026.11.2 (1)',
      architecture: null,
      type: null,
      fileEventIdsForSHFiles: [],
      jobType: 'asset',
      assetKey: EN_SET,
      buildShFileEvent: {
        id: 'script-1',
        content: Buffer.from('#!/bin/bash\nexit 0').toString('base64'),
      },
      ...overrides,
    };
  }

  function attemptRow(overrides = {}) {
    return {
      appId: 'world.bitkey.app',
      platform: 'android',
      version: '2026.11.2 (1)',
      arch: '',
      type: '',
      verificationId: 'verif-1',
      buildScriptEventId: 'script-1',
      ...overrides,
    };
  }

  test('queues a second file set of a version whose first set errored', async () => {
    closeDb();
    initDb();
    queue.pause();
    try {
      const erroredId = insert(attemptRow({ assetKey: EN_SET, endResult: 'error' }));

      await addJobToQueue(assetJobArgs());
      assert.equal(findQueuedOrErroredSimilarAttempt(attemptRow({ assetKey: EN_SET })).id, erroredId);

      await addJobToQueue(assetJobArgs({ assetKey: ES_SET }));
      const queued = findQueuedOrErroredSimilarAttempt(attemptRow({ assetKey: ES_SET }));
      assert.ok(queued);
      assert.equal(queued.endResult, 'queued');
      assert.equal(queued.assetKey, ES_SET);
    } finally {
      queue.clear();
      queue.start();
    }
  });
});

describe('processNewReleaseVerification', () => {
  test('logs an error instead of throwing from its catch', async () => {
    // No relay pool in tests, so requireNostrPool() throws inside the try.
    const verification = {
      id: 'v'.repeat(64),
      pubkey: 'p'.repeat(64),
      tags: [['i', 'sparrow'], ['version', '2.5.5'], ['platform', 'desktop']],
      content: '{}',
    };
    await processNewReleaseVerification(verification, '2.5.6', {}, [], null);
  });
});

describe('uploadBuildLock', () => {
  function writeBuildLock(buildDir) {
    const lockDir = path.join(buildDir, 'app_verification_1.0_run1', 'build-lock');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'build-lock.json'), '{"lock":1}');
  }

  test('uploads build-lock.json from the run folder and names it for outputFiles', async () => {
    const buildDir = makeTempDir('build-lock-found');
    writeBuildLock(buildDir);
    let uploaded;
    const result = await uploadBuildLock(buildDir, async (file) => {
      uploaded = file;
      return 'abc123';
    });
    assert.deepEqual(result, { name: 'build-lock.json', hash: 'abc123' });
    assert.equal(uploaded.name, 'build-lock.json');
    assert.equal(await uploaded.text(), '{"lock":1}');
  });

  test('skips a build-lock.json outside a build-lock folder, such as one in the cloned source', async () => {
    const buildDir = makeTempDir('build-lock-in-source');
    const srcDir = path.join(buildDir, 'app_verification_1.0_run1', 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'build-lock.json'), '{"source":1}');
    writeBuildLock(buildDir);
    let uploaded;
    const result = await uploadBuildLock(buildDir, async (file) => {
      uploaded = file;
      return 'abc123';
    });
    assert.deepEqual(result, { name: 'build-lock.json', hash: 'abc123' });
    assert.equal(await uploaded.text(), '{"lock":1}');
  });

  test('returns null when the only build-lock.json is outside a build-lock folder', async () => {
    const buildDir = makeTempDir('build-lock-only-in-source');
    const srcDir = path.join(buildDir, 'app_verification_1.0_run1', 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'build-lock.json'), '{"source":1}');
    let uploads = 0;
    const result = await uploadBuildLock(buildDir, async () => {
      uploads += 1;
      return 'abc123';
    });
    assert.equal(result, null);
    assert.equal(uploads, 0);
  });

  test('returns null without uploading when the script wrote no build-lock.json', async () => {
    const buildDir = makeTempDir('build-lock-missing');
    const result = await uploadBuildLock(buildDir, async () => {
      throw new Error('should not upload');
    });
    assert.equal(result, null);
  });

  test('returns null when the upload fails, so the verification still publishes', async () => {
    const buildDir = makeTempDir('build-lock-upload-fails');
    writeBuildLock(buildDir);
    const result = await uploadBuildLock(buildDir, async () => {
      throw new Error('blossom down');
    });
    assert.equal(result, null);
  });
});

test('failureReason: fixed text for how a job without a result ended (#1044)', async () => {
  const { failureReason } = await import('../verifications.mjs');
  assert.equal(failureReason(null), 'did not start: its asset could not be used');
  assert.equal(failureReason({ failed: true, timedOut: true, signal: 'SIGKILL' }), 'was stopped at the time limit');
  assert.equal(failureReason({ failed: true, signal: 'SIGTERM', exitCode: null }), 'was killed (SIGTERM)');
  assert.equal(failureReason({ failed: true, exitCode: 2, durationSeconds: 61.4 }), 'exited with code 2 after 61 s and wrote no verdict');
  assert.equal(failureReason({ failed: false, exitCode: 0, durationSeconds: 5 }), 'ended after 5 s without a verdict ABS knows');
  // A spawn error has a string code; a made-up signal is not repeated.
  assert.equal(failureReason({ failed: true, exitCode: 'ENOENT' }), 'failed before it ran (download, unpack or start)');
  assert.equal(failureReason({ failed: true, signal: 'SIG\n@Carol' }), 'failed before it ran (download, unpack or start)');
});

test('unpublishedReason: names the verdict and why it was not published (#1044)', async () => {
  const { unpublishedReason } = await import('../verifications.mjs');
  const { MAX_BUILD_FILE_BYTES } = await import('../build-files.mjs');
  assert.equal(unpublishedReason('ftbfs', 'no hash', null), 'wrote ftbfs but no binary hash, so ABS could not publish it');
  assert.equal(unpublishedReason('not_reproducible', 'no hash', '/nonexistent.cast'), 'wrote not_reproducible but no binary hash, so ABS could not publish it');
  const dir = fs.mkdtempSync(path.join((await import('os')).tmpdir(), 'abs-bigcast-'));
  try {
    const big = path.join(dir, 'big.cast');
    fs.closeSync(fs.openSync(big, 'w'));
    fs.truncateSync(big, MAX_BUILD_FILE_BYTES + 1);
    assert.equal(unpublishedReason('ftbfs', 'no hash', big), 'wrote ftbfs but no binary hash (its recording is larger than 256 MB, too large to read for one), so ABS could not publish it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const tooLarge = new Error(`refusing to read /x.cast: larger than ${MAX_BUILD_FILE_BYTES} bytes`);
  assert.equal(unpublishedReason('reproducible', tooLarge), 'wrote reproducible, but its recording is larger than 256 MB, too large to read, so ABS could not publish it');
  assert.equal(unpublishedReason('ftbfs', new Error('refusing to read /x.cast: it has 2 links')), 'wrote ftbfs, but ABS could not read its recording, so it could not publish it');
  // The script writes the verdict: only one ABS knows is repeated.
  assert.equal(unpublishedReason('ftbfs\n@Carol', 'no hash', null), 'wrote a verdict ABS does not know but no binary hash, so ABS could not publish it');
});

test('failedBuildTail: the redacted end of the cast, or nothing when there is none to read (#1056)', async () => {
  const { failedBuildTail } = await import('../verifications.mjs');
  const { outputTail } = await import('../output-tail.mjs');
  const { MAX_BUILD_FILE_BYTES } = await import('../build-files.mjs');
  const secret = 'ghp_' + 'S'.repeat(36);
  const tailOf = (output, options) => outputTail(output, { ...options, loadSecrets: () => [secret] });
  const dir = makeTempDir('failed-tail');
  const cast = path.join(dir, 'build.cast');
  const frames = Array.from({ length: 100 }, (_, i) => JSON.stringify([i, 'o', `step ${i} token=${secret}\r\n`]));
  fs.writeFileSync(cast, [JSON.stringify({ version: 2 }), ...frames, JSON.stringify([100, 'o', 'ERROR: build-docker.sh failed\r\n'])].join('\n'));
  const { tail, note } = failedBuildTail(cast, { tailOf });
  const lines = tail.split('\n');
  assert.equal(note, null);
  assert.equal(lines.length, 60);
  assert.equal(lines.at(-1), 'ERROR: build-docker.sh failed');
  assert.ok(!tail.includes(secret));
  assert.match(lines[0], /^step 41 token=\[REDACTED\]$/);

  // A note from outputTail is passed on.
  assert.deepEqual(failedBuildTail(cast, { tailOf: () => ({ tail: null, note: 'redacting it failed' }) }), { tail: null, note: 'redacting it failed', copyPath: null, copyNote: null });
  // No cast, a missing one, an empty one or one too large to read: nothing.
  const none = { tail: null, note: null, copyPath: null, copyNote: null };
  const copyAs = { appId: 'a.b', version: '1.0', rowId: 3 };
  const saveCopy = () => assert.fail('must not copy without output');
  assert.deepEqual(failedBuildTail(null, { tailOf, copyAs, saveCopy }), none);
  assert.deepEqual(failedBuildTail(path.join(dir, 'missing.cast'), { tailOf, copyAs, saveCopy }), none);
  const empty = path.join(dir, 'empty.cast');
  fs.writeFileSync(empty, JSON.stringify({ version: 2 }) + '\n');
  assert.deepEqual(failedBuildTail(empty, { tailOf, copyAs, saveCopy }), none);
  const big = path.join(dir, 'big.cast');
  fs.closeSync(fs.openSync(big, 'w'));
  fs.truncateSync(big, MAX_BUILD_FILE_BYTES + 1);
  assert.deepEqual(failedBuildTail(big, { tailOf: () => assert.fail('must not read a cast too large'), copyAs, saveCopy }), none);
  // It never throws, and says when cleaning failed.
  assert.deepEqual(failedBuildTail(cast, { tailOf: () => { throw new Error('boom'); } }), { tail: null, note: 'redacting it failed', copyPath: null, copyNote: null });
});

test('failedBuildTail: keeps a cleaned copy of the whole output, and says when it could not (#1056)', async () => {
  const { failedBuildTail } = await import('../verifications.mjs');
  const { outputTail, redactedOutput } = await import('../output-tail.mjs');
  const { saveFailedOutput } = await import('../failed-output.mjs');
  const secret = 'ghp_' + 'C'.repeat(36);
  const tailOf = (output, options) => outputTail(output, { ...options, loadSecrets: () => [secret] });
  const dir = makeTempDir('failed-copy');
  const out = path.join(dir, 'out');
  fs.mkdirSync(out, { mode: 0o750 });
  fs.chmodSync(out, 0o750);
  const cast = path.join(dir, 'build.cast');
  const frames = Array.from({ length: 200 }, (_, i) => JSON.stringify([i, 'o', `step ${i} token=${secret}\r\n`]));
  fs.writeFileSync(cast, [JSON.stringify({ version: 2 }), ...frames].join('\n'));
  const saveCopy = (output, as) => saveFailedOutput(output, as, { dir: out, clean: o => redactedOutput(o, { loadSecrets: () => [secret] }) });
  const result = failedBuildTail(cast, { tailOf, copyAs: { appId: 'a.b', version: '1.0', rowId: 3 }, saveCopy });
  assert.equal(result.tail.split('\n').length, 60);
  assert.equal(result.copyNote, null);
  assert.equal(path.dirname(result.copyPath), out);
  const copy = fs.readFileSync(result.copyPath, 'utf8');
  // All 200 lines, not only the tail, and no secret.
  assert.match(copy, /step 0 token=\[REDACTED\]/);
  assert.match(copy, /step 199 token=\[REDACTED\]/);
  assert.ok(!copy.includes(secret));
  // A failing copy does not cost the tail.
  const failed = failedBuildTail(cast, { tailOf, copyAs: { appId: 'a.b', version: '1.0', rowId: 4 }, saveCopy: () => { throw new Error('disk'); } });
  assert.equal(failed.tail, result.tail);
  assert.deepEqual([failed.copyPath, failed.copyNote], [null, 'writing it failed']);
});

test('uploadCastWithRetry: tries again after each wait, and a shutdown ends the waiting (#1053)', async () => {
  const file = new File(['{}'], 'x.cast');
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls < 3) throw new Error(`down ${calls}`); return 'hash'; };
  assert.equal(await uploadCastWithRetry(file, { upload: flaky, waitsMs: [0, 0], stopping: () => false }), 'hash');
  assert.equal(calls, 3);

  calls = 0;
  const down = async () => { calls += 1; throw new Error(`down ${calls}`); };
  await assert.rejects(uploadCastWithRetry(file, { upload: down, waitsMs: [0, 0], stopping: () => false }), e => e.message === 'down 3' && e.tries === 3);

  calls = 0;
  let stop = false;
  const stopsAfterFirst = async () => { calls += 1; stop = true; throw new Error('down'); };
  const started = Date.now();
  await assert.rejects(uploadCastWithRetry(file, { upload: stopsAfterFirst, waitsMs: [60_000, 300_000], stopping: () => stop }), e => e.tries === 1);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 5000, 'did not wait for the minute');
});

test('waitingFileSets: registrations whose file set was not built to an end, iOS left out', () => {
  const asset = (appId, platform, hash, pubkey = 'c'.repeat(64)) => ({ id: hash, pubkey, kind: 1063, tags: [['i', appId], ['platform', platform], ['version', '1.0'], ['x', hash]] });
  const done = 'd'.repeat(64);
  const waiting = waitingFileSets([
    asset('a.app', 'android', 'a'.repeat(64)),
    asset('a.app', 'android', done),
    asset('i.app', 'iphone', 'b'.repeat(64)),
  ], { finished: ({ assetKey }) => assetKey === done });
  assert.deepEqual(waiting, [{ appId: 'a.app', version: '1.0', pubkey: 'c'.repeat(64) }]);
});
