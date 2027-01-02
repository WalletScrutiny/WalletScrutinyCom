// Run by test/no-verdict-jobs.test.mjs as `node no-verdict-jobs.mjs --debug`,
// so the jobs build in build_server_build_dir. Queues real jobs through
// addJobToQueue whose scripts end without a verdict and print the secrets
// they can reach, and prints, as JSON, what the database holds after each.
import fs from 'fs';
import path from 'path';
import { addJobToQueue, createVerificationAfterCompilation, queue, retryPendingUploads, unpublishedReason } from '../../verifications.mjs';
import { initDb, update as updateRow } from '../../ddbbUtils.mjs';
import { alertPendingUploads } from '../../regression-alert.mjs';
import { connectNostr } from '../../../../src/nostr-client.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR, DEBUG_APP_IDS } from '../../config/config.mjs';

// Nothing may reach a real relay: the alert key is not set up either. Blossom
// answers only while `blossomUp` is set, and then only to an upload.
let blossomUp = false;
const blossomUploads = [];
globalThis.fetch = async (url, options) => {
  if (blossomUp && String(url).endsWith('/upload') && options?.method === 'PUT') {
    blossomUploads.push(String(url));
    return new Response('{}', { status: 200 });
  }
  throw new Error('no network in this test');
};
// The real publish step needs a pool: one with no relay at all, so a
// verification it publishes reaches nobody.
await connectNostr({ relayUrls: [], readRelayUrls: [], privateKey: '7a'.repeat(32) });

const APP_ID = `test.noverdict.${process.pid}`;
const db = initDb();
let problems = 0;

function job(version, name, body, extra = {}) {
  return {
    verification: { id: 'verif-1', pubkey: 'f'.repeat(64), tags: [] },
    appId: APP_ID,
    platform: 'linux',
    newWalletVersion: version,
    architecture: 'x86_64',
    type: 'appimage',
    fileEventIdsForSHFiles: [name],
    fileHash: null,
    jobType: 'newRelease',
    buildShFileEvent: { id: name, content: Buffer.from(`#!/bin/sh\n${body}\n`).toString('base64') },
    outputFileName: `${name}.sh`,
    onCompilationProblem: () => { problems += 1; },
    ...extra
  };
}

async function runJob(args) {
  await addJobToQueue(args);
  await queue.onIdle();
  for (let i = 0; i < 100 && db.prepare("SELECT 1 FROM verifications WHERE endResult = 'queued'").get(); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return db.prepare('SELECT endResult FROM verifications WHERE version = ? ORDER BY id').all(args.newWalletVersion).map(row => row.endResult);
}

const letSixHoursPass = () => db.prepare("UPDATE verifications SET updatedAt = datetime('now', '-7 hours') WHERE endResult IN ('outage', 'no_verdict')").run();

// What a careless script prints: its token, and every credential it can
// read. ABS does not pass CREDENTIALS_DIRECTORY on; a script that runs as ABS
// reads the folder by its path.
const credentialDir = process.env.CREDENTIALS_DIRECTORY;
if (!credentialDir) throw new Error('CREDENTIALS_DIRECTORY must be set');
const leaky = [
  'echo "GITHUB_TOKEN=$GITHUB_TOKEN"',
  'echo "auth: $(printf "x-access-token:%s" "$GITHUB_TOKEN" | base64 -w0)"',
  `for f in '${credentialDir}'/*; do echo "$f: $(cat "$f")"; done`,
  'echo "Step 3/9: docker build failed: permission denied"',
  'exit 1',
].join('\n');

const out = {};
try {
  const noVerdict = job('1.0.0', 'leaky', leaky);
  out.first = await runJob(noVerdict);
  out.againAtOnce = await runJob(noVerdict);
  letSixHoursPass();
  out.second = await runJob(noVerdict);
  letSixHoursPass();
  out.third = await runJob(noVerdict);
  out.problemsAfterThird = problems;
  out.fourth = await runJob(noVerdict);
  // With another script left for the build, the third run gives this script
  // up without an alert.
  const chained = job('4.0.0', 'chained', 'echo no yaml; exit 2', { hasNextScript: () => true });
  await runJob(chained);
  letSixHoursPass();
  await runJob(chained);
  letSixHoursPass();
  const problemsBeforeChained = problems;
  out.chained = await runJob(chained);
  out.chainedProblems = problems - problemsBeforeChained;
  // An outage run and a no-verdict run share the tries.
  const outage = job('2.0.0', 'mixed', 'echo "E: Failed to fetch https://snapshot.ubuntu.com/x  503  Service Unavailable"; exit 100');
  out.mixedFirst = await runJob(outage);
  letSixHoursPass();
  out.mixedSecond = await runJob({ ...outage, buildShFileEvent: { id: 'mixed', content: Buffer.from('#!/bin/sh\necho no yaml; exit 2\n').toString('base64') } });
  letSixHoursPass();
  out.mixedThird = await runJob(outage);
  // A script stopped at the time limit stays an error: not a run without a
  // verdict, nor an outage, though it printed outage signs (#1050).
  const slow = job('5.0.0', 'slow', 'echo "E: Failed to fetch https://snapshot.ubuntu.com/x  503  Service Unavailable"\nexec sleep 30', { timeoutMs: 2000 });
  const problemsBeforeSlow = problems;
  out.timedOut = await runJob(slow);
  out.timedOutProblems = problems - problemsBeforeSlow;
  letSixHoursPass();
  out.timedOutAgain = await runJob(slow);
  // An iOS job (it runs ABS's own driver) reports its failures itself.
  out.ios = await runJob(job('3.0.0', 'iphone', 'exit 1', { prepareLaunch: async ({ scriptWithPath }) => ({ script: scriptWithPath }) }));
  // Every script of a build ended in error, and no other alert said so (#1044).
  // The second and last script of 4.0.0 is stopped at the time limit.
  out.chainedLast = await runJob(job('4.0.0', 'chained-last', 'exec sleep 30', { timeoutMs: 2000 }));
  // A run ABS could not publish: the publish step marks the row as error and
  // says why, as createVerificationAfterCompilation does for an ftbfs without
  // a binary hash.
  const notPublished = async (...args) => {
    updateRow(args[9], { endResult: 'error' });
    return { notPublished: unpublishedReason('ftbfs', 'no hash', null) };
  };
  const writesFtbfs = 'printf "verdict: ftbfs\\n" > COMPARISON_RESULTS.yaml';
  out.unpublished = await runJob(job('6.0.0', 'unpublished', writesFtbfs, { publishResult: notPublished }));
  // A build on the force-rebuild list runs every round. It is alerted once
  // while it keeps failing, and again after a published result or with a
  // script it had not run before.
  DEBUG_APP_IDS.forceRebuild.push({ appId: APP_ID, version: '7.0.0' });
  const forced = job('7.0.0', 'forced', writesFtbfs, { publishResult: notPublished });
  const alertsFor = version => db.prepare('SELECT COUNT(*) AS n FROM failed_build_alerts WHERE version = ?').get(version).n;
  out.forcedAlerts = [];
  for (const round of [
    forced,
    forced,
    forced,
    { ...forced, publishResult: async (...args) => { updateRow(args[9], { endResult: 'ftbfs' }); } },
    forced,
    forced,
    { ...forced, buildShFileEvent: { ...forced.buildShFileEvent, id: 'forced-new' } },
    { ...forced, buildShFileEvent: { ...forced.buildShFileEvent, id: 'forced-new' } }
  ]) {
    await runJob(round);
    out.forcedAlerts.push(alertsFor('7.0.0'));
  }
  out.forced = db.prepare('SELECT endResult FROM verifications WHERE version = ? ORDER BY id').all('7.0.0').map(row => row.endResult);
  // 1.0.0 run again after its rows were deleted: its no-verdict alert went out
  // before, so this time the all-scripts alert says it.
  db.prepare('DELETE FROM verifications WHERE version = ?').run('1.0.0');
  await runJob(noVerdict);
  letSixHoursPass();
  await runJob(noVerdict);
  letSixHoursPass();
  out.rerun = await runJob(noVerdict);
  out.failedBuildAlerts = db.prepare("SELECT version, scripts, reason FROM failed_build_alerts WHERE version <> '7.0.0' ORDER BY version").all();
  out.alerts = db.prepare('SELECT version, platform, arch, type, tries, exitCode, durationSeconds, tail, tailNote, outputCopy, outputCopyNote, notifiedAt FROM no_verdict_alerts ORDER BY version').all();
  out.outageAlerts = db.prepare('SELECT version, tries FROM outage_alerts').all();

  // #1053, point 3: a failure on another architecture of the same build is
  // its own build, alerted though x86_64 of 6.0.0 was alerted just before.
  out.otherArch = await runJob(job('6.0.0', 'unpublished', writesFtbfs, { publishResult: notPublished, architecture: 'aarch64' }));
  out.otherArchAlerts = db.prepare("SELECT arch, reason FROM failed_build_alerts WHERE version = '6.0.0' ORDER BY arch").all();
  // #1053, point 3: the real publish step, not a stand-in, hands on why it
  // could not publish an ftbfs without a binary hash.
  out.realNoHash = await runJob(job('10.0.0', 'nohash', writesFtbfs));
  out.realNoHashAlert = db.prepare("SELECT reason FROM failed_build_alerts WHERE version = '10.0.0'").get();

  // #1053, point 1: Blossom is down when a finished build uploads its
  // recording. The result is kept, not rebuilt, and published once it is up.
  const HASH = 'ab'.repeat(32);
  const writesReproducible = `printf "verdict: reproducible\\nhashes:\\n  - ${HASH}\\n" > COMPARISON_RESULTS.yaml`;
  const upload = job('8.0.0', 'upload', writesReproducible, { alertFile: { fileKey: HASH, fileKind: 'x86_64 / deb' } });
  out.uploadFirst = await runJob(upload);
  out.uploadPending = db.prepare("SELECT tries, alertedAt FROM pending_uploads WHERE version = '8.0.0'").get();
  out.uploadAgain = await runJob(upload);
  const sent = [];
  const alertPending = (database, options) => alertPendingUploads(database, { ...options, enabled: true, mentionName: 'Carol', send: async text => { sent.push(text); } });
  const alertPublished = async row => { sent.push(`published ${row.version} alerted=${row.alertedAt !== null}`); };
  await retryPendingUploads(db, { alertPending, alertPublished });
  out.uploadStillDown = { row: await runJob(upload), tries: db.prepare("SELECT tries FROM pending_uploads WHERE version = '8.0.0'").get().tries, sent: sent.length };
  db.prepare("UPDATE pending_uploads SET firstFailedAt = firstFailedAt - 7 * 3600 * 1000 WHERE version = '8.0.0'").run();
  await retryPendingUploads(db, { alertPending, alertPublished });
  await retryPendingUploads(db, { alertPending, alertPublished });
  out.uploadAlerts = [...sent];
  blossomUp = true;
  // The upload works now, but no relay takes the verification (the pool has
  // none): the result stays kept, and nothing says it is published.
  await retryPendingUploads(db, { alertPending, alertPublished });
  out.uploadRelayDown = {
    rows: db.prepare("SELECT endResult FROM verifications WHERE version = '8.0.0' ORDER BY id").all().map(row => row.endResult),
    pending: db.prepare('SELECT COUNT(*) AS n FROM pending_uploads').get().n,
    sent: sent.slice(out.uploadAlerts.length)
  };
  // The real publish step again, with a relay that takes the verification.
  const events = [];
  const alertFiles = [];
  const relayUp = (...args) => alertFiles.push(args[10].alertFile) && createVerificationAfterCompilation(...args.slice(0, 10), { ...args[10], createEvent: async form => { events.push(`${form.version} ${form.status}`); return 'e'.repeat(64); } });
  await retryPendingUploads(db, { publish: relayUp, alertPending, alertPublished });
  out.uploadUp = {
    rows: db.prepare("SELECT endResult FROM verifications WHERE version = '8.0.0' ORDER BY id").all().map(row => row.endResult),
    pending: db.prepare('SELECT COUNT(*) AS n FROM pending_uploads').get().n,
    uploads: blossomUploads.length,
    events: [...events],
    alertFiles: [...alertFiles],
    sent: sent.slice(out.uploadAlerts.length)
  };
  // A result file that changed while the result waited (the build folder stays
  // writable for later builds of the same build user) is not published: the
  // build is tried again.
  blossomUp = false;
  await runJob(job('11.0.0', 'changed', 'printf "verdict: not_reproducible\\nhashes:\\n  - ' + HASH + '\\n" > COMPARISON_RESULTS.yaml'));
  for (const entry of fs.readdirSync(BUILD_DIR_PREFIX)) {
    if (entry.startsWith(APP_ID) && entry.includes('11.0.0')) fs.writeFileSync(path.join(BUILD_DIR_PREFIX, entry, 'COMPARISON_RESULTS.yaml'), `verdict: reproducible\nhashes:\n  - ${HASH}\n`);
  }
  blossomUp = true;
  await retryPendingUploads(db, { publish: relayUp, alertPending, alertPublished });
  out.changed = {
    rows: db.prepare("SELECT endResult FROM verifications WHERE version = '11.0.0' ORDER BY id").all().map(row => row.endResult),
    pending: db.prepare('SELECT COUNT(*) AS n FROM pending_uploads').get().n,
    events: events.filter(e => e.startsWith('11.0.0'))
  };
  // A kept result whose build folder is gone can no longer be published: it
  // becomes an error and is alerted as [no usable result].
  blossomUp = false;
  await runJob(job('9.0.0', 'lost', `echo "lost build output"\n${writesReproducible}`));
  for (const entry of fs.readdirSync(BUILD_DIR_PREFIX)) {
    if (entry.startsWith(APP_ID) && entry.includes('9.0.0')) fs.rmSync(path.join(BUILD_DIR_PREFIX, entry), { recursive: true, force: true });
  }
  await retryPendingUploads(db, { alertPending, alertPublished });
  out.lost = {
    rows: db.prepare("SELECT endResult FROM verifications WHERE version = '9.0.0' ORDER BY id").all().map(row => row.endResult),
    alert: db.prepare("SELECT reason FROM failed_build_alerts WHERE version = '9.0.0'").get(),
    pending: db.prepare('SELECT COUNT(*) AS n FROM pending_uploads').get().n
  };
  out.failedBuildCopies = db.prepare("SELECT version, tail, outputCopy, outputCopyNote FROM failed_build_alerts WHERE version IN ('5.0.0', '9.0.0')").all();
} finally {
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(APP_ID)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
