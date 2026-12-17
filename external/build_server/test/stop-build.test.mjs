import './setup.mjs';
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { JOB_MARK_ENV, SHIM_DIR, killProcessTree, processTree, podmanContainersOfJob, removeJobContainers } from '../stop-build.mjs';
import { readCastOutput, startCompilationJob } from '../verifications.mjs';

const tempDirs = [];
const children = [];

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stop-build-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A killed child that is not reaped yet is a zombie: gone for our purpose.
  try {
    return !/^\S+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return check();
}

const readPids = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean).map(Number) : []);

afterEach(() => {
  for (const child of children.splice(0)) {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('killProcessTree', () => {
  test('kills the whole tree, also a child in its own session that ignores SIGTERM', async () => {
    const dir = makeTempDir('tree');
    const pids = path.join(dir, 'pids');
    // A child in a new session ignoring SIGTERM, as the script under asciinema's pty is.
    const child = spawn('sh', ['-c', `setsid sh -c 'trap "" TERM; sleep 60 & echo $! >> ${pids}; echo $$ >> ${pids}; wait' & sleep 60 & echo $! >> ${pids}; wait`]);
    children.push(child);
    assert.ok(await waitFor(() => readPids(pids).length === 3));
    const all = [child.pid, ...readPids(pids)];
    for (const pid of all) assert.ok(processTree(child.pid).has(pid), `pid ${pid} is in the tree`);

    const { killed, denied } = await killProcessTree(child.pid);

    assert.ok(killed >= all.length);
    assert.equal(denied, 0);
    assert.ok(await waitFor(() => all.every(pid => !alive(pid))), 'every process of the tree is gone');
  });
});

describe('killProcessTree for a build user', () => {
  test('counts the processes that refuse the signal (EPERM) apart from those killed', async () => {
    const dir = makeTempDir('eperm');
    const pids = path.join(dir, 'pids');
    // Stands in for asciinema's shell and sudo with the user's build below it.
    const child = spawn('sh', ['-c', `sh -c 'sleep 60 & echo $! >> ${pids}; echo $$ >> ${pids}; wait' & wait`]);
    children.push(child);
    assert.ok(await waitFor(() => readPids(pids).length === 2));
    const others = new Set(readPids(pids));
    // As for sudo (root) and the build user's processes, seen from ABS.
    const kill = (pid, sig) => {
      if (others.has(pid)) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      process.kill(pid, sig);
    };

    const { killed, denied } = await killProcessTree(child.pid, { kill });

    assert.equal(denied, 2);
    assert.ok(killed >= 1);
    assert.ok(await waitFor(() => !alive(child.pid)), 'what ABS may signal is gone');
    for (const pid of others) process.kill(pid, 'SIGCONT');
    for (const pid of others) process.kill(pid, 'SIGKILL');
  });
});

describe('podmanContainersOfJob', () => {
  test('finds the container id of a conmon that carries the mark, and only that one', async () => {
    const dir = makeTempDir('conmon');
    const fake = path.join(dir, 'conmon');
    fs.writeFileSync(fake, '#!/bin/sh\nwhile :; do sleep 1; done\n', { mode: 0o755 });
    const ours = 'a1'.repeat(32);
    const other = 'b2'.repeat(32);
    children.push(spawn(fake, ['--api-version', '1', '-c', ours], { env: { ...process.env, [JOB_MARK_ENV]: 'job-1' } }));
    children.push(spawn(fake, ['--api-version', '1', '-c', other], { env: { ...process.env, [JOB_MARK_ENV]: 'job-2' } }));
    // A podman exec of the job into a container of another job.
    children.push(spawn(fake, ['--api-version', '1', '-c', other, '--exec'], { env: { ...process.env, [JOB_MARK_ENV]: 'job-1' } }));
    assert.ok(await waitFor(() => podmanContainersOfJob('job-2').length === 1));

    assert.deepEqual(podmanContainersOfJob('job-1'), [ours]);
    assert.deepEqual(podmanContainersOfJob('job-'), []);
  });
});

describe('removeJobContainers', () => {
  test('removes the docker containers labelled with the mark', async () => {
    const dir = makeTempDir('docker');
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${dir}:${originalPath}`;
    const calls = [];
    try {
      const removed = await removeJobContainers('job-3', {
        runCommand: async args => {
          calls.push(args.slice(1).join(' '));
          return args[1] === 'ps' ? { code: 0, output: 'c1\nc2' } : { code: 0, output: '' };
        },
      });
      assert.deepEqual(removed, ['c1', 'c2']);
      assert.deepEqual(calls, ['ps -aq --no-trunc --filter label=ws.abs.job=job-3', 'rm -f c1 c2']);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('docker shim', () => {
  // A stand-in docker that prints its arguments, one per line.
  function runShim(args, env) {
    const dir = makeTempDir('realdocker');
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    return execFileSync(path.join(SHIM_DIR, 'docker'), args, {
      env: { PATH: `${SHIM_DIR}:${dir}:/usr/bin:/bin`, ...env },
      encoding: 'utf8',
    }).trim().split('\n');
  }

  test('labels run and create with the job mark', () => {
    assert.deepEqual(runShim(['run', '--rm', 'img', 'sh', '-c', 'a b'], { [JOB_MARK_ENV]: 'j' }),
      ['run', '--label', 'ws.abs.job=j', '--rm', 'img', 'sh', '-c', 'a b']);
    assert.deepEqual(runShim(['container', 'create', 'img'], { [JOB_MARK_ENV]: 'j' }),
      ['container', 'create', '--label', 'ws.abs.job=j', 'img']);
  });

  test('passes everything else on unchanged', () => {
    assert.deepEqual(runShim(['ps', '-a'], { [JOB_MARK_ENV]: 'j' }), ['ps', '-a']);
    assert.deepEqual(runShim(['run', 'img'], {}), ['run', 'img']);
  });
});

const hasAsciinema = (() => {
  try {
    execFileSync('asciinema', ['--version'], { stdio: 'ignore', env: { ...process.env, HOME: process.env.HOME || os.tmpdir() } });
    return true;
  } catch {
    return false;
  }
})();

describe('startCompilationJob at the time limit', { skip: !hasAsciinema && 'asciinema not installed' }, () => {
  test('stops the script and what it started before the job ends (real asciinema)', async () => {
    const buildDir = makeTempDir('limit');
    const castDir = makeTempDir('casts');
    const pids = path.join(buildDir, 'pids');
    const script = path.join(buildDir, 'slow_build.sh');
    // Ignores SIGTERM and leaves a background child behind, as a build would.
    fs.writeFileSync(script, `#!/bin/sh\ntrap "" TERM\necho "make: building wallet"\nsleep 120 &\necho $! $$ > ${pids}\nwait\nprintf "verdict: reproducible\\n" > COMPARISON_RESULTS.yaml\n`, { mode: 0o755 });

    const started = Date.now();
    let castFileName = null;
    await assert.rejects(
      startCompilationJob(buildDir, script, '1.0.0', null, null, null, 'android', 'com.example', { castDir, timeoutMs: 4000 }),
      error => {
        assert.equal(error.timedOut, true);
        assert.match(error.message, /time limit/);
        ({ castFileName } = error);
        return true;
      }
    );
    // The cast holds the output up to the stop, for the alert (#1056).
    assert.equal(path.dirname(path.dirname(castFileName)), castDir);
    assert.match(readCastOutput(castFileName), /make: building wallet/);
    const ended = Date.now() - started;

    assert.ok(ended >= 4000, `the job ended at the limit, not before (${ended} ms)`);
    const [sleeper, scriptPid] = readPids(pids);
    assert.ok(sleeper && scriptPid, 'the script ran');
    assert.ok(!alive(scriptPid), 'the script is gone when the job ends');
    assert.ok(!alive(sleeper), 'its background child is gone when the job ends');
    assert.equal(fs.existsSync(path.join(buildDir, 'COMPARISON_RESULTS.yaml')), false);
  });
});
