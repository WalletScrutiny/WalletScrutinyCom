// Run by test/stop-jobs.test.mjs as `node stop-jobs.mjs --debug`, so the jobs
// build in build_server_build_dir. Stops ABS while a build runs, the way a
// service stop does: the shutdown flag is set and the running script gets
// SIGTERM. With --writes-ftbfs the script outlives the stop: only the tool it
// waits for is killed, and it reports that as a failed build. With
// --stop-while-preparing the stop comes before the script starts, and with
// --stop-while-publishing while the result of a finished build is published.
// Prints, as JSON, what the database holds afterwards.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { addJobToQueue, queue, resultsHandled, stopStartingJobs } from '../../verifications.mjs';
import { initDb } from '../../ddbbUtils.mjs';
import { requestShutdown } from '../../utils.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR } from '../../config/config.mjs';

const APP_ID = `test.stop.${process.pid}`;
const db = initDb();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-stop-'));
const pidFile = path.join(tmp, 'running.pid');
const startedFile = path.join(tmp, 'next-started');
let problems = 0;
let published = 0;
// The pid file appears by rename, so it is never read half-written.
const savePid = pid => `echo ${pid} > ${pidFile}.tmp; mv ${pidFile}.tmp ${pidFile}`;
const runningScript = process.argv.includes('--writes-ftbfs')
  ? `sleep 30 & ${savePid('$!')}; wait $!; printf "verdict: ftbfs\\n" > COMPARISON_RESULTS.yaml; exit 1`
  : `${savePid('$$')}; exec sleep 30`;

function job(version, name, body, extra = {}) {
  return {
    verification: { id: 'verif-1', pubkey: 'f'.repeat(64), tags: [] },
    appId: APP_ID,
    platform: 'linux',
    newWalletVersion: version,
    architecture: 'x86_64',
    type: 'release',
    fileEventIdsForSHFiles: [name],
    fileHash: null,
    jobType: 'newRelease',
    buildShFileEvent: { id: name, content: Buffer.from(`#!/bin/sh\n${body}\n`).toString('base64') },
    outputFileName: `${name}.sh`,
    githubToken: null,
    onCompilationProblem: () => { problems += 1; },
    publishResult: async () => { published += 1; },
    ...extra
  };
}

// What index.mjs does on SIGTERM, before it waits and exits.
function stopAbs() {
  requestShutdown();
  stopStartingJobs();
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// COMPARISON_RESULTS.yaml of the first build, as its script left it.
function writtenVerdict() {
  const dir = fs.readdirSync(BUILD_DIR_PREFIX).find(entry => entry.startsWith(`${APP_ID}_1.0.0`));
  const file = dir && path.join(BUILD_DIR_PREFIX, dir, 'COMPARISON_RESULTS.yaml');
  return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
}

const out = {};
try {
  if (process.argv.includes('--stop-while-preparing')) {
    // The stop comes while the build is still made ready, as during a download.
    await addJobToQueue(job('1.0.0', 'running', `touch ${startedFile}`, {
      prepareLaunch: async ({ scriptWithPath }) => {
        stopAbs();
        return { script: scriptWithPath };
      }
    }));
    await queue.onIdle();
    await resultsHandled();
  } else if (process.argv.includes('--stop-while-publishing')) {
    // The build has ended and its result is on its way out when the stop comes.
    let publishing = false;
    await addJobToQueue(job('1.0.0', 'running', 'printf "verdict: reproducible\\n" > COMPARISON_RESULTS.yaml', {
      publishResult: async () => {
        publishing = true;
        await sleep(1500);
        published += 1;
      }
    }));
    for (let i = 0; i < 1000 && !publishing; i++) {
      await sleep(20);
    }
    out.publishing = publishing;
    stopAbs();
    await queue.onIdle();
    await resultsHandled();
  } else {
    await addJobToQueue(job('1.0.0', 'running', runningScript));
    // Same app, so it waits for the running build's slot.
    await addJobToQueue(job('2.0.0', 'waiting', `touch ${startedFile}`));
    for (let i = 0; i < 500 && !fs.existsSync(pidFile); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));

    // The stop, then the signal reaching the script.
    stopAbs();
    process.kill(pid, 'SIGTERM');

    await queue.onIdle();
    for (let i = 0; i < 100 && db.prepare("SELECT 1 FROM verifications WHERE version = '1.0.0' AND endResult = 'queued'").get(); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  out.writtenVerdict = writtenVerdict();
  out.rows = Object.fromEntries(db.prepare('SELECT version, endResult FROM verifications ORDER BY id').all().map(row => [row.version, row.endResult]));
  out.nextStarted = fs.existsSync(startedFile);
  out.problems = problems;
  out.published = published;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(APP_ID)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
