import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { MAC_ARTIFACT_NAME } from '../config.mjs';
import { GithubError } from '../github-actions.mjs';
import { decodeRecipe } from '../ios-utils.mjs';
import { buildOnMac, filesInLog, parseMacArgs } from '../mac.mjs';
import { hasPython, makeZip, removeTempDirs, sha256, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

const RECIPE = '#!/bin/bash\nSCRIPT_VERSION="v0.4.0"\n';
const RUN_URL = 'https://github.com/WalletScrutiny/ios-builds/actions/runs/77';
const stamped = lines => lines.map(line => `2026-01-01T00:00:00.0000000Z ${line}\n`).join('');

// A stand-in for GitHub: one run that ended as `conclusion`, whose artifact
// holds `files` and whose log names `logged` (the same files unless given).
function setup({ files = { 'client-amd64': 'intel', 'client-arm64': 'apple' }, logged = files, exit = 0, conclusion = 'success', failedStep = null, jobConclusion = conclusion, steps = undefined, artifact = {}, noLog = false, lateLog = 0, labels = ['macos-26-intel'] } = {}) {
  const work = tempDir('mac');
  const outDir = path.join(work, 'out');
  fs.mkdirSync(outDir);
  const recipePath = path.join(work, 'demo_build.sh');
  fs.writeFileSync(recipePath, RECIPE);
  const tokenFile = path.join(work, 'token');
  fs.writeFileSync(tokenFile, 'not-a-real-token\n');
  // As GitHub serves it: with a byte order mark, and with whatever bytes the build printed.
  const log = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(stamped([
    'building', `WS_BUILD_SCRIPT_EXIT=${exit}`,
    ...Object.entries(logged).map(([name, data]) => `WS_FILE_SHA256=${sha256(data)} ${name}`)
  ])), Buffer.from([0x62, 0x69, 0x6e, 0xff, 0xfe, 0x0a])]);
  const dispatched = [];
  let logTries = 0;
  const run = { id: 77, status: 'completed', conclusion, html_url: RUN_URL, head_sha: 'c'.repeat(40) };
  const github = {
    dispatch: async (workflow, ref, inputs) => { dispatched.push({ workflow, ref, inputs }); return 77; },
    getRun: async () => run,
    listJobs: async () => [{ id: 5, name: 'build', conclusion: jobConclusion, labels, runner_name: steps?.length === 0 ? '' : 'GitHub Actions 1', steps: steps ?? ['Build script', 'Xcode', 'Build', 'Package'].map((name, index) => ({ number: index + 1, name, conclusion: name === failedStep ? 'failure' : 'success' })) }],
    jobLogBytes: async () => {
      if (noLog) {
        throw new Error('no log');
      }
      logTries += 1;
      if (logTries <= lateLog) {
        throw new GithubError('GET /actions/jobs/5/logs: HTTP 404', { status: 404 });
      }
      return log;
    },
    listArtifacts: async () => [{ id: 9, name: MAC_ARTIFACT_NAME, expired: false, size_in_bytes: 100, ...artifact }],
    downloadArtifact: async (id, destination) => { makeZip(destination, files); }
  };
  const said = [];
  const build = () => buildOnMac({ name: 'demo', version: '1.2.3', xcodeBuild: '17F42', recipePath, outDir, tokenFile, pollMs: 1 }, {
    say: line => said.push(line), sleep: async () => {}, githubFactory: () => github
  });
  return { build, outDir, log, dispatched, said, logTries: () => logTries };
}

describe('parseMacArgs', () => {
  const good = ['--name', 'gocoin', '--version', '1.12.3', '--xcode', '17F42', '--recipe', '/r.sh'];
  test('reads its arguments', () => {
    assert.deepEqual(parseMacArgs([...good, '--out', '/o']), { name: 'gocoin', version: '1.12.3', xcodeBuild: '17F42', recipePath: '/r.sh', outDir: '/o' });
  });

  test('refuses an unknown, a missing and an unusable one', () => {
    assert.throws(() => parseMacArgs([...good, '--runner', 'macos-26-xlarge']), /unknown or incomplete argument: --runner/);
    assert.throws(() => parseMacArgs(good.slice(2)), /--name is missing/);
    assert.throws(() => parseMacArgs(['--name', 'a b', ...good.slice(2)]), /--name is missing or not usable/);
    assert.throws(() => parseMacArgs([...good, '--version', '1 2']), /--version is missing or not usable/);
  });
});

describe('filesInLog', () => {
  const hash = 'ab'.repeat(32);
  test('takes only the workflow\'s own line', () => {
    const log = stamped([`echo WS_FILE_SHA256=${hash} in-a-line`, `WS_FILE_SHA256=${hash} client`, `WS_FILE_SHA256=${hash} ../client`, 'WS_FILE_SHA256=$sha256 $file']);
    assert.deepEqual(filesInLog(log), [{ name: 'client', sha256: hash }]);
  });

  test('refuses a log that names no file, or one twice', () => {
    assert.throws(() => filesInLog(stamped(['building'])), /names no file/);
    assert.throws(() => filesInLog(stamped([`WS_FILE_SHA256=${hash} client`, `WS_FILE_SHA256=${'0'.repeat(64)} client`])), /twice/);
  });
});

describe('buildOnMac', { skip: !hasPython && 'needs python3' }, () => {
  test('sends the script to mac.yml and leaves the files, the log and the record', async () => {
    const { build, outDir, log, dispatched, said } = setup();
    const record = await build();
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].workflow, 'mac.yml');
    assert.equal(dispatched[0].ref, 'main');
    assert.equal(decodeRecipe(dispatched[0].inputs.recipe).toString(), RECIPE);
    assert.deepEqual(fs.readdirSync(outDir).sort(), ['MAC_BUILD.json', 'files', 'mac-job.log']);
    assert.equal(fs.readFileSync(path.join(outDir, 'files', 'client-arm64'), 'utf8'), 'apple');
    // Whoever started the try is another user than the one that owns the files.
    assert.equal(fs.statSync(path.join(outDir, 'files', 'client-arm64')).mode & 0o777, 0o644);
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'mac-job.log')), log);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'MAC_BUILD.json'), 'utf8')), record);
    assert.deepEqual(record, {
      name: 'demo', version: '1.2.3', run_url: RUN_URL, workflow_commit: 'c'.repeat(40), runner: 'macos-26-intel', xcode_build: '17F42',
      script_version: 'v0.4.0', script_sha256: sha256(RECIPE), log_sha256: sha256(log),
      files: [{ name: 'client-amd64', sha256: sha256('intel'), size: 5 }, { name: 'client-arm64', sha256: sha256('apple'), size: 5 }]
    });
    assert.ok(said.includes(`Run: ${RUN_URL}`));
    assert.ok(said.some(line => /no verdict/.test(line)));
  });

  test('leaves no file when the build did not succeed or the files are not the ones of the log', async () => {
    for (const [options, reason] of [
      [{ conclusion: 'failure', failedStep: 'Build', exit: 4 }, /the build script failed on the Mac \(exit code 4\)/],
      [{ conclusion: 'failure', failedStep: 'Xcode' }, /in step Xcode/],
      [{ conclusion: 'cancelled' }, /ended as cancelled/],
      [{ logged: { 'client-amd64': 'intel', 'client-arm64': 'other' } }, /client-arm64 is not the file the Mac's log names/],
      [{ logged: { 'client-amd64': 'intel', missing: 'x' } }, /holds no missing/],
      [{ logged: {} }, /names no file/],
      [{ artifact: { expired: true } }, /no artifact named mac-files/],
      [{ artifact: { size_in_bytes: 2 ** 40 } }, /more than the/],
      [{ noLog: true }, /no log/],
      [{ lateLog: 100 }, /HTTP 404/],
      [{ labels: ['macos-26-large'] }, /ran on macos-26-large, not on macos-26-intel/],
      [{ labels: null }, /ran on a runner GitHub does not name/]
    ]) {
      const { build, outDir } = setup(options);
      await assert.rejects(build(), reason);
      assert.deepEqual(fs.readdirSync(outDir).filter(name => name !== 'mac-job.log'), [], String(reason));
    }
  });

  test('waits for a log that GitHub serves late, but not forever', async () => {
    const late = setup({ lateLog: 3 });
    await late.build();
    assert.equal(late.logTries(), 4);
    assert.deepEqual(fs.readFileSync(path.join(late.outDir, 'mac-job.log')), late.log);
    const never = setup({ lateLog: 100 });
    await assert.rejects(never.build(), /HTTP 404/);
    assert.equal(never.logTries(), 6);
  });

  test('refuses a folder with the files or the record of another run, before it starts one', async () => {
    for (const entry of ['files', 'files.unchecked', 'MAC_BUILD.json']) {
      const { build, outDir, dispatched } = setup();
      fs.mkdirSync(path.join(outDir, entry));
      await assert.rejects(build(), new RegExp(`already holds ${entry} of another run`));
      assert.equal(dispatched.length, 0);
      assert.deepEqual(fs.readdirSync(outDir), [entry]);
    }
  });

  test('says which files the log does not name, and leaves them out', async () => {
    const { build, outDir, said } = setup({ logged: { 'client-amd64': 'intel' } });
    const record = await build();
    assert.deepEqual(record.files.map(file => file.name), ['client-amd64']);
    assert.deepEqual(fs.readdirSync(path.join(outDir, 'files')), ['client-amd64']);
    assert.ok(said.some(line => /^WARNING: not fetched.*: client-arm64$/.test(line)), said.join('\n'));
    const all = setup();
    await all.build();
    assert.ok(!all.said.some(line => line.startsWith('WARNING')));
  });

  test('says when GitHub had no Mac', async () => {
    const { build, outDir } = setup({ conclusion: 'failure', jobConclusion: 'cancelled', steps: [], noLog: true });
    await assert.rejects(build(), /GitHub had no Mac available/);
    assert.equal(fs.existsSync(path.join(outDir, 'files')), false);
  });
});

describe('mac.mjs as a program', () => {
  test('ends with exit code 1 and says why, without a result file', () => {
    const cwd = tempDir('mac-cli');
    const ran = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mac.mjs'), '--name', 'demo'], { encoding: 'utf8', cwd });
    assert.equal(ran.status, 1);
    assert.match(ran.stdout, /ERROR: --version is missing or not usable\nThere are no files from the Mac\./);
    assert.deepEqual(fs.readdirSync(cwd), []);
  });
});
