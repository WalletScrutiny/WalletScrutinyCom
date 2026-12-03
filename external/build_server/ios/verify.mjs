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
import yaml from 'js-yaml';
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
  IOS_CATALOG_ARTIFACT_NAME,
  IOS_CATALOG_JOB_NAME,
  IOS_CATALOG_MAX_BYTES,
  IOS_CATALOG_RELEASE_MAX_AGE_HOURS,
  IOS_CATALOG_RELEASE_PREFIX,
  IOS_COMPARER,
  IOS_COMPARER_DIR,
  IOS_RECIPE_INPUT_MAX_CHARS,
  IOS_RUN_START_TIMEOUT_SECONDS
} from './config.mjs';
import { classifyComparison, ensureComparer, runComparer } from './comparer.mjs';
import { createGithubActions } from './github-actions.mjs';
import { capText, encodeRecipe, extractZipEntry, FAILURE_FILE, formatDuration, inspectIpa, isAssetCatalog, plainText, readSecretFile, readZipEntries, sha256Hex, sha256OfFile } from './ios-utils.mjs';

export const RESULTS_FILE = 'COMPARISON_RESULTS.yaml';
// Polls of a running build that may fail in a row (GitHub hiccups) before the
// driver gives up.
const MAX_FAILED_POLLS = 10;

// The line the workflow prints when the build script has ended, with its exit
// code (workflow/build.yml). GitHub puts a timestamp before every log line.
const BUILD_SCRIPT_EXIT = /(?:^|\s)WS_BUILD_SCRIPT_EXIT=(\d+)\s*$/gm;
const RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/;

// The xcrun stand-in that answers the comparer from the Mac's catalog listings.
const XCRUN_STANDIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'catalog-listings');
const CATALOG_LISTING = /^[0-9a-f]{64}\.json$/;

const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The address of a run as GitHub gave it, when it is one; a note may carry nothing else. */
const runAddress = (run, repo) => (RUN_URL.test(run?.html_url ?? '') ? run.html_url : `${repo} run ${Number(run?.id)}`);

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
export function workflowInputs({ appId, record, recipe, requestId, runner, catalogsRelease = null }) {
  return {
    app_id: appId,
    version: record.version,
    build_number: String(record.build ?? ''),
    xcode_build: record.xcode_build,
    recipe: encodeRecipe(recipe, IOS_RECIPE_INPUT_MAX_CHARS),
    recipe_sha256: sha256Hex(recipe),
    request_id: requestId,
    catalogs_release: catalogsRelease ? String(catalogsRelease) : '',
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
 * script itself failed), or 'error' (anything else: no such Xcode on the
 * runner, a cancelled or timed-out run, a runner that died, a GitHub
 * failure), which is no verdict about the app. `log` is the Mac job's log: a
 * failed build step only counts as the script's failure when the log has the
 * line the workflow prints after the script, with its exit code.
 */
export function classifyRun(run, jobs, { buildStepName = IOS_BUILD_STEP_NAME, catalogJobName = IOS_CATALOG_JOB_NAME, log = '' } = {}) {
  if (run.conclusion === 'success') {
    return { state: 'built' };
  }
  // The catalog job comes after the build and only adds listings: when it
  // alone failed, the app was built all the same.
  const buildJobs = jobs.filter(job => job.name !== catalogJobName);
  if (buildJobs.length && buildJobs.every(job => job.conclusion === 'success')) {
    return { state: 'built' };
  }
  const steps = buildJobs.flatMap(job => job.steps ?? []);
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

/**
 * Delete the catalog drafts an earlier verification left behind (ABS stopped
 * while its run was going). Only drafts with ABS's prefix that are older than
 * any run can be; a failure is said and left for the next time.
 */
export async function removeStaleCatalogReleases({ github, say, now = Date.now, maxAgeHours = IOS_CATALOG_RELEASE_MAX_AGE_HOURS }) {
  try {
    const stale = (await github.listReleases()).filter(release =>
      release.draft &&
      String(release.tag_name ?? '').startsWith(IOS_CATALOG_RELEASE_PREFIX) &&
      now() - Date.parse(release.created_at) > maxAgeHours * 3600 * 1000);
    for (const release of stale) {
      await github.deleteRelease(release.id);
      say(`Deleted a catalog draft left by an earlier run: ${plainText(release.tag_name, 60)}`);
    }
  } catch (error) {
    say(`(could not look for catalog drafts left by earlier runs: ${error.message})`);
  }
}

/**
 * Put the store copy's asset catalogs on a draft release for the workflow's
 * catalog job, each under its SHA-256. Resolves to { release, count, note }:
 * release is null when the store copy has no catalog or they could not be
 * sent, and note then says why, for the results (no catalog: no note). The
 * build goes ahead either way; its catalogs just stay uncompared.
 */
export async function sendStoreCatalogs({ github, storeCopy, requestId, say }) {
  let catalogs = [];
  let release = null;
  try {
    catalogs = await readZipEntries(storeCopy, isAssetCatalog, { maxBytes: IOS_CATALOG_MAX_BYTES });
    if (!catalogs.length) {
      return { release: null, count: 0, note: null };
    }
    const unique = new Map(catalogs.map(catalog => [catalog.sha256, catalog.data]));
    say(`Asset catalogs: ${catalogs.length} in the store copy, sent to the Mac on a draft release for assetutil`);
    release = await github.createDraftRelease(`${IOS_CATALOG_RELEASE_PREFIX}${requestId}`, 'Asset catalogs of an App Store copy, for one run of the iOS build. The WalletScrutiny build server deletes this draft when the run is over.');
    for (const [hash, data] of unique) {
      await github.uploadReleaseAsset(release, `${hash}.car`, data);
    }
    return { release, count: catalogs.length, note: null };
  } catch (error) {
    say(`Asset catalogs: could not send them to the Mac: ${error.message}`);
    if (release?.id) {
      await github.deleteRelease(release.id).catch(deleteError => say(`  and could not delete the draft ${release.id}: ${deleteError.message}`));
    }
    return { release: null, count: catalogs.length, note: 'The store copy\'s asset catalogs could not be sent to the Mac, so assetutil did not list them.' };
  }
}

/**
 * The environment that lets the comparer compare asset catalogs: the xcrun
 * stand-in on its PATH and the folder with the Mac's listings, or null with a
 * note when the listings do not cover every catalog of both apps. They are
 * only taken from a catalog job that succeeded: the job uploads them under a
 * name the build job cannot take first without making it fail.
 */
export async function readCatalogListings({ github, run, jobs, outDir, rebuilt, storeCopy, say }) {
  const uncompared = reason => {
    say(`Asset catalogs: ${reason}; they stay uncompared`);
    return { env: null, note: `Asset catalogs: ${reason}.` };
  };
  const job = jobs.find(found => found.name === IOS_CATALOG_JOB_NAME);
  if (job?.conclusion !== 'success') {
    return uncompared(`the Mac's catalog job ended as ${plainText(job?.conclusion ?? 'missing', 20)}`);
  }
  const artifacts = (await github.listArtifacts(run.id)).filter(found => found.name === IOS_CATALOG_ARTIFACT_NAME && !found.expired);
  if (artifacts.length !== 1) {
    return uncompared(`the run has ${artifacts.length} artifacts named ${IOS_CATALOG_ARTIFACT_NAME}, not one`);
  }
  const zipPath = path.join(outDir, 'catalog-listings.zip');
  const dir = path.join(outDir, 'catalog-listings');
  let listings;
  let catalogs;
  try {
    await github.downloadArtifact(artifacts[0].id, zipPath, { timeoutMs: 5 * 60 * 1000 });
    listings = await readZipEntries(zipPath, name => CATALOG_LISTING.test(name), { maxBytes: IOS_CATALOG_MAX_BYTES, maxEntries: 400 });
    // Only the hashes: the rebuilt app is the build script's output.
    catalogs = [
      ...await readZipEntries(rebuilt, isAssetCatalog, { maxBytes: IOS_CATALOG_MAX_BYTES, keepData: false }),
      ...await readZipEntries(storeCopy, isAssetCatalog, { maxBytes: IOS_CATALOG_MAX_BYTES, keepData: false })
    ];
  } catch (error) {
    return uncompared(`the listings could not be read (${plainText(error.message, 160)})`);
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const listing of listings) {
    fs.writeFileSync(path.join(dir, listing.name), listing.data, { mode: 0o600 });
  }
  const listed = new Set(listings.map(listing => listing.name.slice(0, 64)));
  const missing = catalogs.filter(catalog => !listed.has(catalog.sha256));
  if (missing.length) {
    fs.rmSync(dir, { recursive: true, force: true });
    return uncompared(`assetutil on the Mac listed ${catalogs.length - missing.length} of the ${catalogs.length} catalogs of both apps`);
  }
  say(`Asset catalogs: assetutil on the Mac listed all ${catalogs.length} of both apps; the comparer reads those listings`);
  return {
    env: { PATH: `${XCRUN_STANDIN_DIR}${path.delimiter}${process.env.PATH ?? ''}`, WS_CATALOG_LISTINGS: dir },
    note: null
  };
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
  // What has to be undone however the verification ends (the catalog draft).
  const cleanups = [];
  try {
    return await verifySteps(options, deps, progress, cleanups);
  } catch (error) {
    throw Object.assign(error, progress);
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
}

async function verifySteps(options, {
  say = line => process.stdout.write(`${line}\n`),
  write = chunk => process.stdout.write(chunk),
  fetchImpl = globalThis.fetch,
  sleep = sleepMs,
  githubFactory = createGithubActions
}, progress, cleanups) {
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
  await removeStaleCatalogReleases({ github, say });
  progress.stage = 'sending the store copy\'s asset catalogs to the Mac';
  const sent = await sendStoreCatalogs({ github, storeCopy, requestId, say });
  // The draft is deleted once the run is over, or however the verification
  // ends before that.
  let draft = sent.release;
  const deleteDraft = async () => {
    if (draft) {
      const id = draft.id;
      draft = null;
      await github.deleteRelease(id).catch(error => say(`(could not delete the catalog draft ${id}: ${error.message}; a later verification will)`));
    }
  };
  cleanups.push(deleteDraft);
  progress.stage = 'starting the Mac build';
  const started = await startBuild({
    github,
    workflow,
    ref,
    requestId,
    startTimeoutMs,
    sleep,
    say,
    inputs: workflowInputs({ appId, record, recipe, requestId, runner, catalogsRelease: sent.release?.id })
  });
  say(`Run: ${runAddress(started, repo)}`);
  progress.runUrl = RUN_URL.test(started.html_url ?? '') ? started.html_url : null;
  progress.stage = 'waiting for the Mac build';
  const run = await waitForRun({ github, runId: started.id, timeoutMs: buildTimeoutMs, pollMs, sleep, say });
  await deleteDraft();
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

  let catalogs = { env: null, note: sent.note };
  if (sent.release) {
    progress.stage = 'reading the Mac\'s listings of the asset catalogs';
    catalogs = await readCatalogListings({ github, run, jobs, outDir, rebuilt, storeCopy, say });
  }

  say('');
  say('=== Comparison with the App Store copy ===');
  progress.stage = 'comparing the rebuilt app with the store copy';
  const script = await ensureComparer({ baseDir: comparerDir, source: comparer, fetchImpl });
  say(`Comparer: ${comparer.dir}/compare.py of ${comparer.baseUrl.replace(/^https:\/\/raw\.githubusercontent\.com\//, 'github.com/')} at ${comparer.commit}`);
  say(`$ compare.py --app-store rebuilt.ipa ${path.basename(storeCopy)}`);
  const comparison = await runComparer({ script, rebuilt, storeCopy, env: catalogs.env ?? {}, onOutput: write });
  say(`(exit code ${comparison.code})`);
  const outcome = classifyComparison(comparison);

  const notes = [runNote, storeNote, `${outcome.counts}. Result: ${outcome.reason}.`];
  // File names are the app's own text: cleaned, and on lines of their own
  // (FILE_NAMES_NOTE), which the Buzz message leaves out.
  const listed = files => {
    const names = files.map(file => plainText(file.name, 80));
    return `${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}`;
  };
  if (outcome.outcome !== 'reproducible' && outcome.different.length) {
    notes.push(`Differing: ${listed(outcome.different)}`);
  }
  // Why the catalogs were not compared, where that is what kept the result
  // from being reproducible.
  if (catalogs.note && outcome.outcome === 'inconclusive' && /asset catalog/.test(outcome.reason)) {
    notes.splice(3, 0, catalogs.note);
  }
  if (outcome.questioned.length) {
    notes.push(`Accepted by name only: ${listed(outcome.questioned)}`);
  }
  return finish(outcome.outcome, notes);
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
