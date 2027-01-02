#!/usr/bin/env node
// The iOS driver: rebuilds one App Store version on a GitHub-hosted Mac with a
// wallet's build script and compares the result with the store copy.
//
// ABS runs it under asciinema in place of the build script itself (the build
// script only runs on the Mac), so what it prints is the published recording.
// It can also be run by hand to try a build script; see README.md.
//
//   verify.mjs --app-id <bundle id> --recipe <build.sh> --binary <store copy .ipa>
//              [--version <version>] [--out <folder>]
//
// It ends with COMPARISON_RESULTS.yaml in the output folder and exit code 0
// when it reached a result, whatever the result is, and with exit code 1 and
// no file when it could not (GitHub unreachable, no such Xcode, ...).

import { randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as jsYaml from 'js-yaml';
import { v4Compat } from '../../../scripts/yamlV4Compat.mjs';
import {
  GITHUB_API_URL,
  IOS_ARTIFACT_FILE,
  IOS_ARTIFACT_MAX_BYTES,
  IOS_ARTIFACT_NAME,
  IOS_BUILD_LOG_MAX_BYTES,
  IOS_BUILD_POLL_SECONDS,
  IOS_BUILD_STEP_NAME,
  IOS_BUILD_TIMEOUT_MINUTES,
  IOS_BUILDS_REF,
  IOS_BUILDS_REPO,
  IOS_BUILDS_RUNNER,
  IOS_BUILDS_TOKEN_FILE,
  IOS_BUILDS_WORKFLOW,
  IOS_COMPARER,
  IOS_COMPARER_DIR,
  IOS_RECIPE_INPUT_MAX_CHARS,
  IOS_RUN_START_TIMEOUT_SECONDS
} from './config.mjs';
import { classifyComparison, ensureComparer, runComparer } from './comparer.mjs';
import { compareEntitlements, readEntitlements } from './entitlements.mjs';
import { createGithubActions } from './github-actions.mjs';
import { capText, encodeRecipe, extractZipEntry, FAILURE_FILE, formatDuration, inspectIpa, plainText, readSecretFile, sha256Hex, sha256OfFile } from './ios-utils.mjs';

const yaml = v4Compat(jsYaml);

export const RESULTS_FILE = 'COMPARISON_RESULTS.yaml';
// Polls of a running build that may fail in a row (GitHub hiccups) before the
// driver gives up.
const MAX_FAILED_POLLS = 10;

// The line the workflow prints when the build script has ended, with its exit
// code (workflow/build.yml). GitHub puts a timestamp before every log line.
const BUILD_SCRIPT_EXIT = /(?:^|\s)WS_BUILD_SCRIPT_EXIT=(\d+)\s*$/gm;
const RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/;
// The comparer reads asset catalogs with Xcode's assetutil, through xcrun.
// The build server has neither; this folder's xcrun reads them itself.
const CATALOG_READER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'catalog-reader');

export const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));
// The worse of two outcomes wins: a difference over a part not compared.
const VERDICT_RANK = { reproducible: 0, inconclusive: 1, not_reproducible: 2 };

/** The address of a run as GitHub gave it, when it is one; a note may carry nothing else. */
export const runAddress = (run, repo) => (RUN_URL.test(run?.html_url ?? '') ? run.html_url : `${repo} run ${Number(run?.id)}`);

export function parseDriverArgs(argv) {
  const names = {
    '--app-id': 'appId',
    '--recipe': 'recipePath',
    '--binary': 'storeCopy',
    '--version': 'version',
    '--record': 'recordPath',
    '--out': 'outDir',
    '--token-file': 'tokenFile',
    '--api-url': 'apiUrl',
    '--comparer-dir': 'comparerDir',
    '--repo': 'repo',
    '--runner': 'runner'
  };
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = names[argv[index]];
    const value = argv[index + 1];
    if (!key || value === undefined) {
      throw new Error(`unknown or incomplete argument: ${argv[index]}`);
    }
    options[key] = value;
  }
  for (const [flag, key] of [['--app-id', 'appId'], ['--recipe', 'recipePath'], ['--binary', 'storeCopy']]) {
    if (!options[key]) {
      throw new Error(`${flag} is required`);
    }
  }
  return options;
}

/** SCRIPT_VERSION="v1.2.3" of a build script, the convention of the other platforms' scripts. */
export function recipeVersion(recipe) {
  return recipe.match(/^SCRIPT_VERSION=["']?([A-Za-z0-9._-]+)["']?\s*$/m)?.[1] ?? null;
}

/** The record the store watch wrote next to the IPA, checked against what is asked for. */
export async function readStoreRecord({ recordPath, storeCopy, appId, version }) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read the store copy's record ${recordPath}: ${error.message}`);
  }
  if (record.bundle_id !== appId) {
    throw new Error(`the store copy is ${record.bundle_id}, not ${appId}`);
  }
  if (version && record.version !== version) {
    throw new Error(`the store copy is version ${record.version}, not ${version}`);
  }
  // These come from the app's own Info.plist and end up in the workflow's
  // inputs and in the notes: only the forms Apple's tools write are taken.
  if (!/^[0-9a-f]{64}$/.test(record.executable_sha256 ?? '') ||
      !/^[0-9A-Za-z]{3,12}$/.test(record.xcode_build ?? '') ||
      !/^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/.test(record.version ?? '') ||
      !(record.build == null || /^[0-9A-Za-z._-]{1,40}$/.test(record.build))) {
    throw new Error(`the record ${recordPath} lacks a usable version, build number, Xcode build or executable hash`);
  }
  if (await sha256OfFile(storeCopy) !== record.ipa_sha256) {
    throw new Error(`${storeCopy} is not the file its record describes (SHA-256 differs)`);
  }
  return record;
}

/** The inputs of workflow/build.yml for one build. */
export function workflowInputs({ appId, record, recipe, requestId, runner }) {
  return {
    app_id: appId,
    version: record.version,
    build_number: String(record.build ?? ''),
    xcode_build: record.xcode_build,
    recipe: encodeRecipe(recipe, IOS_RECIPE_INPUT_MAX_CHARS),
    recipe_sha256: sha256Hex(recipe),
    request_id: requestId,
    runner
  };
}

/**
 * Start the Mac build and return its run. GitHub names the run in its answer;
 * when it does not, the run is the one whose title carries requestId.
 */
export async function startBuild({ github, workflow, ref, inputs, requestId, startTimeoutMs, pollMs = 5000, sleep = sleepMs, say }) {
  const dispatchedId = await github.dispatch(workflow, ref, inputs);
  const deadline = Date.now() + startTimeoutMs;
  if (dispatchedId) {
    // GitHub can answer 404 for a run it has just named, until the run is
    // readable everywhere.
    for (;;) {
      try {
        return await github.getRun(dispatchedId);
      } catch (error) {
        if (error?.status !== 404 || Date.now() >= deadline) {
          throw error;
        }
      }
      await sleep(pollMs);
    }
  }
  say('GitHub did not name the run it started; looking for it by its title...');
  for (;;) {
    const run = await github.findRun(workflow, requestId).catch(() => null);
    if (run) {
      return run;
    }
    if (Date.now() >= deadline) {
      throw new Error(`the run GitHub started did not show up within ${formatDuration(startTimeoutMs / 1000)}`);
    }
    await sleep(pollMs);
  }
}

/** Poll the run until it is completed; resolves to its final state. */
export async function waitForRun({ github, runId, timeoutMs, pollMs, sleep = sleepMs, now = Date.now, say }) {
  const started = now();
  let lastStatus = null;
  let lastNote = started;
  let failedPolls = 0;
  for (;;) {
    let run = null;
    try {
      run = await github.getRun(runId);
      failedPolls = 0;
    } catch (error) {
      // The reason is only printed when the driver gives up: a hiccup GitHub
      // recovered from must not read as an outage in the recording.
      failedPolls += 1;
      say(`  could not ask GitHub for the run's state (${failedPolls} in a row)`);
      if (failedPolls >= MAX_FAILED_POLLS) {
        throw new Error(`GitHub did not answer ${MAX_FAILED_POLLS} times in a row; the last time: ${error.message}`);
      }
    }
    const elapsed = formatDuration((now() - started) / 1000);
    if (run) {
      if (run.status === 'completed') {
        say(`  completed after ${elapsed}: ${run.conclusion}`);
        return run;
      }
      if (run.status !== lastStatus) {
        say(`  ${run.status} (${elapsed})`);
        lastStatus = run.status;
        lastNote = now();
      } else if (now() - lastNote >= 10 * 60 * 1000) {
        say(`  still ${run.status} (${elapsed})`);
        lastNote = now();
      }
    }
    if (now() - started >= timeoutMs) {
      throw new Error(`the Mac build was not done after ${formatDuration(timeoutMs / 1000)}; it may still be running: ${run?.html_url ?? `run ${runId}`}`);
    }
    await sleep(pollMs);
  }
}

/**
 * What a completed run means: 'built' (go on and compare), 'ftbfs' (the build
 * script itself failed), 'no_mac' (GitHub found no Mac for it, so nothing
 * ran; tried again later), or 'error' (anything else: no such Xcode on the
 * runner, a cancelled or timed-out run, a runner that died, a GitHub
 * failure), which is no verdict about the app. `log` is the Mac job's log: a
 * failed build step only counts as the script's failure when the log has the
 * line the workflow prints after the script, with its exit code.
 */
export function classifyRun(run, jobs, { buildStepName = IOS_BUILD_STEP_NAME, log = '' } = {}) {
  if (run.conclusion === 'success') {
    return { state: 'built' };
  }
  // GitHub gives up on a job no Mac took after about 15 minutes: the job is
  // cancelled without a runner or a step, and the run is a failure. A run that
  // a person cancelled while it waited ends as cancelled instead. The reason
  // is in words outage-retry.mjs looks for, so the build is tried again later.
  if (run.conclusion === 'failure' && jobs.length &&
      jobs.every(job => job.conclusion === 'cancelled' && !job.runner_name && !job.steps?.length)) {
    return { state: 'no_mac', reason: 'GitHub had no Mac available for the run, so nothing was built' };
  }
  const steps = jobs.flatMap(job => job.steps ?? []);
  const failed = steps.filter(step => step.conclusion === 'failure').map(step => step.name);
  if (run.conclusion === 'failure' && failed.length === 1 && failed[0] === buildStepName) {
    const exits = [...log.matchAll(BUILD_SCRIPT_EXIT)];
    if (exits.length && Number(exits[exits.length - 1][1]) !== 0) {
      return { state: 'ftbfs', reason: `the build script failed on the Mac (exit code ${Number(exits[exits.length - 1][1])})` };
    }
    return { state: 'error', reason: 'the build step failed, but the Mac\'s log does not show that the build script ended, so this is not taken as a failure of the script' };
  }
  const where = failed.length ? ` in step ${failed.map(name => plainText(name, 40)).join(', ')}` : '';
  return { state: 'error', reason: `the run ended as ${plainText(run.conclusion, 20)}${where}, which is not a failure of the build script` };
}

export function writeResults(outDir, { verdict, scriptVersion, notes, hashes }) {
  const file = path.join(outDir, RESULTS_FILE);
  fs.writeFileSync(file, yaml.dump({
    verdict,
    script_version: scriptVersion ?? null,
    hashes,
    notes: notes.join('\n')
  }, { lineWidth: -1 }));
  return file;
}

/**
 * The whole verification. Resolves to the outcome it wrote to
 * COMPARISON_RESULTS.yaml: reproducible, not_reproducible, ftbfs or
 * inconclusive. Throws when no result could be reached; the error then
 * carries `stage`, what the driver was doing in fixed words, and `runUrl`,
 * the Mac run when one was started.
 */
export async function verify(options, deps = {}) {
  const progress = { stage: 'reading the store copy and the build script', runUrl: null };
  try {
    return await verifySteps(options, deps, progress);
  } catch (error) {
    throw Object.assign(error, progress);
  }
}

async function verifySteps(options, {
  say = line => process.stdout.write(`${line}\n`),
  write = chunk => process.stdout.write(chunk),
  fetchImpl = globalThis.fetch,
  sleep = sleepMs,
  githubFactory = createGithubActions
}, progress) {
  const {
    appId,
    recipePath,
    storeCopy,
    version = null,
    outDir = process.cwd(),
    recordPath = path.join(path.dirname(storeCopy), 'record.json'),
    tokenFile = IOS_BUILDS_TOKEN_FILE,
    apiUrl = GITHUB_API_URL,
    comparerDir = IOS_COMPARER_DIR,
    comparer = IOS_COMPARER,
    repo = IOS_BUILDS_REPO,
    workflow = IOS_BUILDS_WORKFLOW,
    ref = IOS_BUILDS_REF,
    runner = IOS_BUILDS_RUNNER,
    buildTimeoutMs = IOS_BUILD_TIMEOUT_MINUTES * 60 * 1000,
    pollMs = IOS_BUILD_POLL_SECONDS * 1000,
    startTimeoutMs = IOS_RUN_START_TIMEOUT_SECONDS * 1000
  } = options;

  say('=== WalletScrutiny iOS verification ===');
  const record = await readStoreRecord({ recordPath, storeCopy, appId, version });
  const recipe = fs.readFileSync(recipePath);
  const recipeSha256 = sha256Hex(recipe);
  const scriptVersion = recipeVersion(recipe.toString('utf8'));
  const hashes = [record.executable_sha256];
  say(`App:           ${appId} ${record.version} (build ${record.build ?? 'unknown'})`);
  say(`Store copy:    ${path.basename(storeCopy)}, built with Xcode ${record.xcode_build}`);
  say(`  executable:  ${plainText(record.executable, 80)}, SHA-256 ${record.executable_sha256}`);
  say(`  encrypted:   ${record.encrypted ? 'yes' : 'no'}, pre-encryption hashes: ${record.pre_encryption_hashes ? 'yes' : 'no'}`);
  say(`Build script:  ${path.basename(recipePath)}${scriptVersion ? ` ${scriptVersion}` : ''}, SHA-256 ${recipeSha256}`);
  say(`Mac build:     ${repo}, ${workflow} on ${ref}, runner ${runner}`);

  const finish = (verdict, notes) => {
    const file = writeResults(outDir, { verdict, scriptVersion, notes, hashes });
    say('');
    say('=== Result ===');
    for (const note of notes) {
      say(note);
    }
    say(`verdict: ${verdict}`);
    say(`written to ${path.basename(file)}`);
    return verdict;
  };

  if (record.encrypted && !record.pre_encryption_hashes) {
    return finish('inconclusive', [
      `App Store copy ${record.version} (build ${record.build ?? 'unknown'}), executable SHA-256 ${record.executable_sha256}.`,
      'Its code is encrypted and its signature carries no pre-encryption hashes, so a rebuild has nothing to be compared with. Nothing was built.'
    ]);
  }

  progress.stage = 'starting the Mac build';
  const github = githubFactory({ token: readSecretFile(tokenFile, 'GitHub token'), repo, apiUrl, fetchImpl });
  const requestId = `ws-${randomUUID().slice(0, 13)}`;

  say('');
  say('=== Build on the Mac ===');
  const started = await startBuild({
    github,
    workflow,
    ref,
    requestId,
    startTimeoutMs,
    sleep,
    say,
    inputs: workflowInputs({ appId, record, recipe, requestId, runner })
  });
  say(`Run: ${runAddress(started, repo)}`);
  progress.runUrl = RUN_URL.test(started.html_url ?? '') ? started.html_url : null;
  progress.stage = 'waiting for the Mac build';
  const run = await waitForRun({ github, runId: started.id, timeoutMs: buildTimeoutMs, pollMs, sleep, say });
  progress.stage = 'reading the outcome of the Mac build';
  const jobs = await github.listJobs(run.id);
  for (const job of jobs) {
    for (const step of job.steps ?? []) {
      say(`  ${String(step.number).padStart(2)}. ${step.name}: ${step.conclusion ?? step.status}`);
    }
  }
  let macLog = '';
  for (const job of jobs) {
    try {
      const log = await github.jobLog(job.id);
      macLog += `${log}\n`;
      say('');
      say(`--- log of the Mac job "${job.name}" ---`);
      write(capText(log, IOS_BUILD_LOG_MAX_BYTES).replace(/\r?\n?$/, '\n'));
      say('--- end of the log ---');
    } catch (error) {
      say(`(the log of the Mac job could not be fetched: ${error.message})`);
    }
  }

  const runNote = `Rebuilt on a GitHub-hosted Mac with Xcode ${record.xcode_build}: ${runAddress(run, repo)}`;
  const storeNote = `Compared with App Store copy ${record.version} (build ${record.build ?? 'unknown'}), executable SHA-256 ${record.executable_sha256}.`;
  const built = classifyRun(run, jobs, { log: macLog });
  if (built.state === 'ftbfs') {
    return finish('ftbfs', [runNote, `Nothing to compare: ${built.reason}.`]);
  }
  if (built.state === 'no_mac') {
    progress.stage = 'waiting for a Mac: GitHub had none available';
    throw new Error(built.reason);
  }
  if (built.state !== 'built') {
    progress.stage = 'building on the Mac: the run failed outside the build script';
    throw new Error(built.reason);
  }
  progress.stage = 'fetching the rebuilt app';

  say('');
  say('=== Rebuilt app ===');
  const artifact = (await github.listArtifacts(run.id)).find(found => found.name === IOS_ARTIFACT_NAME && !found.expired);
  if (!artifact) {
    throw new Error(`the run has no artifact named ${IOS_ARTIFACT_NAME}`);
  }
  if (artifact.size_in_bytes > IOS_ARTIFACT_MAX_BYTES) {
    throw new Error(`the rebuilt app is ${artifact.size_in_bytes} bytes, more than the ${IOS_ARTIFACT_MAX_BYTES} allowed`);
  }
  const zipPath = path.join(outDir, 'rebuilt-artifact.zip');
  const rebuilt = path.join(outDir, 'rebuilt.ipa');
  await github.downloadArtifact(artifact.id, zipPath);
  try {
    await extractZipEntry(zipPath, IOS_ARTIFACT_FILE, rebuilt, { maxBytes: IOS_ARTIFACT_MAX_BYTES });
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
  say(`rebuilt.ipa: ${fs.statSync(rebuilt).size} bytes, SHA-256 ${await sha256OfFile(rebuilt)}`);

  // Two things ABS looks at itself, because the comparer's report cannot be
  // trusted without them. Its report is text with one line per file: a name
  // with a line break in it could write lines of its own. And it does not
  // compare code that both apps mark as encrypted, which a rebuild never is.
  progress.stage = 'checking the rebuilt app';
  const rebuiltFacts = await inspectIpa(rebuilt);
  const storeFacts = await inspectIpa(storeCopy);
  for (const [which, facts] of [['rebuilt app', rebuiltFacts], ['store copy', storeFacts]]) {
    if (facts.oddNames) {
      throw new Error(`${facts.oddNames} of the ${facts.files} file names in the ${which} hold a line break, another control character or a leading space, which the comparer's report cannot carry`);
    }
  }
  if (rebuiltFacts.encrypted.length) {
    const names = rebuiltFacts.encrypted.map(name => plainText(name.split('/').slice(2).join('/'), 80));
    return finish('not_reproducible', [
      runNote,
      storeNote,
      `Result: the rebuilt app marks the code of ${names.length === 1 ? '1 file' : `${names.length} files`} as encrypted, which no build does, so that code cannot be compared.`,
      `Differing: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}`
    ]);
  }

  say('');
  say('=== Comparison with the App Store copy ===');
  progress.stage = 'comparing the rebuilt app with the store copy';
  const script = await ensureComparer({ baseDir: comparerDir, source: comparer, fetchImpl });
  say(`Comparer: ${comparer.dir}/compare.py of ${comparer.baseUrl.replace(/^https:\/\/raw\.githubusercontent\.com\//, 'github.com/')} at ${comparer.commit}`);
  say(`$ compare.py --app-store rebuilt.ipa ${path.basename(storeCopy)}`);
  const comparison = await runComparer({ script, rebuilt, storeCopy, env: { PATH: `${CATALOG_READER_DIR}${path.delimiter}${process.env.PATH ?? ''}` }, onOutput: write });
  say(`(exit code ${comparison.code})`);
  const outcome = classifyComparison(comparison);

  // The comparer leaves the signature out, and with it the entitlements: the
  // powers the store copy is granted. They are compared with the source's.
  say('');
  say('=== Entitlements ===');
  progress.stage = 'comparing the entitlements';
  // The store copy is Apple's: a failure to read it is ABS's, and gives no
  // result. The rebuild's files come from the build script: a failure there
  // leaves the entitlements uncompared and the comparer's verdict standing.
  const storeEntitlements = await readEntitlements({ ipa: storeCopy });
  const rebuiltEntitlements = await readEntitlements({ ipa: rebuilt, declaredOnly: true })
    .catch(error => ({ bundles: [], declared: [], problems: [error.message] }));
  for (const bundle of storeEntitlements.bundles) {
    say(`Store copy, ${plainText(bundle.path, 80)}:`);
    write(`${JSON.stringify(bundle.entitlements, null, 2)}\n`);
  }
  for (const entry of rebuiltEntitlements.declared) {
    say(`Source, ${plainText(entry.name, 80)}.entitlements:`);
    write(`${entry.error ? `(${plainText(entry.error, 200)})` : JSON.stringify(entry.entitlements, null, 2)}\n`);
  }
  const granted = compareEntitlements({ store: storeEntitlements, rebuilt: rebuiltEntitlements });
  say(`Entitlements: ${granted.outcome}`);
  const verdict = VERDICT_RANK[granted.outcome] > VERDICT_RANK[outcome.outcome] ? granted.outcome : outcome.outcome;

  const notes = [runNote, storeNote, `${outcome.counts}. Result: ${outcome.reason}.`, `Entitlements: ${granted.reason}.`];
  // File names and entitlements are the app's own text: cleaned, and on lines
  // of their own (FILE_NAMES_NOTE), which the Buzz message leaves out.
  const cleanName = name => plainText(name, 80);
  // An entitlement is named "<bundle>: <key>": each part is cleaned on its own.
  const cleanEntitlement = name => name.split(': ').map(cleanName).join(': ');
  const listed = (names, clean = cleanName) => {
    const shown = names.map(clean);
    return `${shown.slice(0, 10).join(', ')}${shown.length > 10 ? ` and ${shown.length - 10} more` : ''}`;
  };
  if (outcome.outcome !== 'reproducible' && outcome.different.length) {
    notes.push(`Differing: ${listed(outcome.different.map(file => file.name))}`);
  }
  if (outcome.questioned.length) {
    notes.push(`Accepted by name only: ${listed(outcome.questioned.map(file => file.name))}`);
  }
  if (granted.differing.length) {
    notes.push(`Differing entitlements: ${listed(granted.differing, cleanEntitlement)}`);
  }
  if (granted.undeclared.length || granted.unreadable.length) {
    notes.push(`Entitlements not compared: ${listed([...granted.undeclared, ...granted.unreadable], cleanEntitlement)}`);
  }
  if (granted.onlyDeclared.length) {
    notes.push(`Entitlements only in the source: ${listed(granted.onlyDeclared, cleanEntitlement)}`);
  }
  return finish(verdict, notes);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options = null;
  try {
    options = parseDriverArgs(process.argv.slice(2));
    await verify(options);
    process.exit(0);
  } catch (error) {
    process.stdout.write(`\nERROR while ${error?.stage ?? 'reading the arguments'}: ${error?.message ?? error}\n`);
    try {
      fs.writeFileSync(path.join(options?.outDir ?? process.cwd(), FAILURE_FILE), `${JSON.stringify({ stage: error?.stage ?? null, runUrl: error?.runUrl ?? null })}\n`);
    } catch {
      // The message above is in the recording either way.
    }
    process.exit(1);
  }
}
