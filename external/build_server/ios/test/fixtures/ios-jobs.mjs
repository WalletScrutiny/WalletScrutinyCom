// Run by ios/test/ios-jobs.test.mjs as `node ios-jobs.mjs --debug`, so the
// jobs build in build_server_build_dir. Queues iOS jobs through queueIosApp
// and the real addJobToQueue, with a stand-in for the driver, and prints, as
// JSON, what the database holds and what would have gone to Buzz after each.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { queue } from '../../../verifications.mjs';
import { initDb } from '../../../ddbbUtils.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR } from '../../../config/config.mjs';
import { queueIosApp, recordIosResult, reportIosFailure } from '../../ios.mjs';

const APP_ID = `test.ios.p${process.pid}`;
const HASH = 'b'.repeat(64);
const db = initDb();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-ios-jobs-'));

// The store copy, as the store watch leaves it.
const storeDir = path.join(work, 'store');
const versionDir = path.join(storeDir, APP_ID, '1.2.3');
fs.mkdirSync(versionDir, { recursive: true });
fs.writeFileSync(path.join(versionDir, 'record.json'), JSON.stringify({ bundle_id: APP_ID, version: '1.2.3', executable_sha256: HASH }));
fs.writeFileSync(path.join(versionDir, `${APP_ID}-1.2.3.ipa`), 'store copy');

// The stand-in driver does what the build script it is given says in its
// first comment: write a result, fail with a note, or fail showing an outage.
const driver = path.join(work, 'driver.mjs');
fs.writeFileSync(driver, `
import fs from 'fs';
import path from 'path';
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const order = fs.readFileSync(value('--recipe'), 'utf8').split('\\n')[1].replace('# ', '');
fs.writeFileSync(path.join(value('--out'), 'driver-args.json'), JSON.stringify(args));
console.log('driver: ' + order);
if (order === 'fail') {
  fs.writeFileSync(path.join(value('--out'), 'IOS_FAILURE.json'), JSON.stringify({ stage: 'fetching the rebuilt app', runUrl: 'https://github.test/run/9' }));
  process.exit(1);
}
if (order === 'outage') {
  console.log('ERROR while starting the Mac build: POST /dispatches: HTTP 503 Service Unavailable');
  process.exit(1);
}
fs.writeFileSync(path.join(value('--out'), 'COMPARISON_RESULTS.yaml'), 'verdict: ' + order + '\\nnotes: from the stand-in driver\\n');
`);

const sent = [];
const commands = [];
const send = async text => { sent.push(text); };
let driverArgs = null;

async function run(order, scriptId, verifications = new Map()) {
  const scripts = [{
    verification: { id: `verif-${scriptId}`, pubkey: 'f'.repeat(64), created_at: 1, tags: [['i', APP_ID], ['platform', 'iphone'], ['version', '1.0.0']] },
    buildShFileEvent: { id: scriptId, content: Buffer.from(`#!/bin/bash\n# ${order}\n`).toString('base64'), tags: [['name', 'demo_build'], ['extension', 'sh']] }
  }];
  const outcome = await queueIosApp({
    appId: APP_ID,
    scripts,
    verifications,
    storeDir,
    publishResult: (result, ...args) => {
      // What ABS would publish as the command it ran.
      commands.push(result.finalScriptExecutionCommand.replace(BUILD_DIR_PREFIX, '<builds>').replace(APP_ID, '<app>'));
      return recordIosResult(result, ...args, { publish: false, buzz: true, send, mentionName: 'Carol' });
    },
    reportFailure: info => reportIosFailure(info, { buzz: true, send, mentionName: 'Carol' }),
    launcherOptions: { driver, tokenFile: path.join(work, 'no-token'), comparerDir: path.join(work, 'comparer'), apiUrl: 'https://api.github.test' }
  });
  await queue.onIdle();
  // The row is settled, and Buzz told, by a handler that runs after the job left the queue.
  const before = sent.length;
  for (let i = 0; i < 150 && (db.prepare("SELECT 1 FROM verifications WHERE endResult = 'queued'").get() || (order === 'fail' && sent.length === before)); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const argsFile = path.join(BUILD_DIR_PREFIX, `${APP_ID}_1.2.3`, 'driver-args.json');
  if (!driverArgs && fs.existsSync(argsFile)) {
    driverArgs = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  }
  return {
    outcome,
    rows: db.prepare('SELECT platform, version, arch, type, buildScriptEventId, endResult FROM verifications ORDER BY id').all().map(row => `${row.platform} ${row.version} ${row.buildScriptEventId} ${row.endResult}${row.arch}${row.type}`)
  };
}

const out = {};
try {
  out.reproducible = await run('reproducible', 'script-1');
  out.sameScriptAgain = await run('reproducible', 'script-1');
  out.inconclusive = await run('inconclusive', 'script-2');
  out.failed = await run('fail', 'script-3');
  out.failedAgain = await run('fail', 'script-3');
  out.outage = await run('outage', 'script-4');
  out.verified = await run('reproducible', 'script-5', new Map([[HASH, [{ id: 'by-a-person', tags: [] }]]]));
  out.sent = sent;
  out.driverArgs = driverArgs?.map(arg => arg.replace(work, '<work>').replace(BUILD_DIR_PREFIX, '<builds>').replace(APP_ID, '<app>').replace(APP_ID, '<app>'));
  out.launcherExists = fs.existsSync(path.join(BUILD_DIR_PREFIX, `${APP_ID}_1.2.3`, 'ios_verify.sh'));
  out.commands = commands;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(APP_ID)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
