// Run by test/outage-jobs.test.mjs as `node outage-jobs.mjs --debug`, so the
// jobs build in build_server_build_dir. Queues real jobs through
// addJobToQueue and prints, as JSON, what the database holds after each.
import fs from 'fs';
import path from 'path';
import { addJobToQueue, queue } from '../../verifications.mjs';
import { initDb } from '../../ddbbUtils.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR } from '../../config/config.mjs';

const APP_ID = `test.outage.${process.pid}`;
const db = initDb();
let problems = 0;

function job(version, name, body) {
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
    onCompilationProblem: () => { problems += 1; }
  };
}

// The row is settled by a handler that runs after the job left the queue.
async function runJob(args) {
  await addJobToQueue(args);
  await queue.onIdle();
  for (let i = 0; i < 100 && db.prepare("SELECT 1 FROM verifications WHERE endResult = 'queued'").get(); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return db.prepare('SELECT endResult FROM verifications WHERE version = ? ORDER BY id').all(args.newWalletVersion).map(row => row.endResult);
}

const letSixHoursPass = () => db.prepare("UPDATE verifications SET updatedAt = datetime('now', '-7 hours') WHERE endResult = 'outage'").run();

const out = {};
try {
  const noVerdict = job('1.0.0', 'no-verdict', 'echo "E: Failed to fetch https://snapshot.ubuntu.com/x  503  Service Unavailable [IP: 192.0.2.1 443]"; exit 100');
  out.first = await runJob(noVerdict);
  out.againAtOnce = await runJob(noVerdict);
  letSixHoursPass();
  out.second = await runJob(noVerdict);
  letSixHoursPass();
  out.third = await runJob(noVerdict);
  out.problemsAfterThird = problems;
  out.fourth = await runJob(noVerdict);
  out.ftbfs = await runJob(job('2.0.0', 'ftbfs', 'echo "> Read timed out"; printf "verdict: ftbfs\\n" > COMPARISON_RESULTS.yaml; exit 1'));
  out.sourceError = await runJob(job('3.0.0', 'source-error', 'echo "e: Unresolved reference: foo"; exit 1'));
  out.alerts = db.prepare('SELECT version, outcome, signs, tries FROM outage_alerts').all();
} finally {
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(APP_ID)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
