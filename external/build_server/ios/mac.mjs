#!/usr/bin/env node
// Builds the parts of a desktop release that need a Mac: runs a build script on
// a GitHub-hosted Mac (workflow/mac.yml) and fetches the files it leaves.
//
// It compares nothing and gives no verdict. The files go into the app's build
// script, which builds the rest in a container and compares there.
//
// Nothing of ABS starts it: a person does, through try-script.sh (README.md,
// "Building the Mac part of a desktop release").
//
//   mac.mjs --name <app> --version <version> --xcode <Xcode build>
//           --recipe <build.sh> [--out <folder>]
//
// With exit code 0 the output folder holds files/ with what the Mac built,
// mac-job.log with the whole log of the Mac job, and MAC_BUILD.json. GitHub
// deletes its own copies (the files after 14 days, the log after 90), so keep
// all three with the result. Every other exit code means there are no files.

import { randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  GITHUB_API_URL,
  IOS_ARTIFACT_MAX_BYTES,
  IOS_BUILD_POLL_SECONDS,
  IOS_BUILD_TIMEOUT_MINUTES,
  IOS_BUILDS_REF,
  IOS_BUILDS_REPO,
  IOS_BUILDS_TOKEN_FILE,
  IOS_RECIPE_INPUT_MAX_CHARS,
  IOS_RUN_START_TIMEOUT_SECONDS,
  MAC_ARTIFACT_NAME,
  MAC_BUILDS_RUNNER,
  MAC_BUILDS_WORKFLOW
} from './config.mjs';
import { createGithubActions } from './github-actions.mjs';
import { encodeRecipe, extractZipEntry, readSecretFile, sha256Hex, sha256OfFile } from './ios-utils.mjs';
import { classifyRun, recipeVersion, runAddress, startBuild, waitForRun } from './verify.mjs';

export const RECORD_FILE = 'MAC_BUILD.json';
export const LOG_FILE = 'mac-job.log';
export const FILES_DIR = 'files';

// The line the workflow prints for each file it uploads, after GitHub's
// timestamp. Its names are plain, so none can leave the output folder.
const FILE_SHA256 = /^(?:\S+Z )?WS_FILE_SHA256=([0-9a-f]{64}) ([A-Za-z0-9][A-Za-z0-9._-]*)\r?$/gm;

export function parseMacArgs(argv) {
  const names = {
    '--name': 'name',
    '--version': 'version',
    '--xcode': 'xcodeBuild',
    '--recipe': 'recipePath',
    '--out': 'outDir'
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
  for (const [flag, key, form] of [
    ['--name', 'name', /^[a-z0-9][a-z0-9._-]{0,59}$/],
    ['--version', 'version', /^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/],
    ['--xcode', 'xcodeBuild', /^[0-9A-Za-z]{3,12}$/],
    ['--recipe', 'recipePath', /./]
  ]) {
    if (!form.test(options[key] ?? '')) {
      throw new Error(`${flag} is missing or not usable`);
    }
  }
  return options;
}

/** The inputs of workflow/mac.yml for one build. */
export function macWorkflowInputs({ name, version, xcodeBuild, recipe, requestId }) {
  return {
    name,
    version,
    xcode_build: xcodeBuild,
    recipe: encodeRecipe(recipe, IOS_RECIPE_INPUT_MAX_CHARS),
    recipe_sha256: sha256Hex(recipe),
    request_id: requestId
  };
}

/** The files the workflow says it uploaded: { name, sha256 }. Throws when it names none, or one twice. */
export function filesInLog(log) {
  const files = [...log.matchAll(FILE_SHA256)].map(([, sha256, name]) => ({ name, sha256 }));
  if (!files.length) {
    throw new Error('the Mac\'s log names no file');
  }
  if (new Set(files.map(file => file.name)).size !== files.length) {
    throw new Error('the Mac\'s log names a file twice');
  }
  return files;
}

/**
 * Build on the Mac and leave the files, the log and the record in outDir.
 * Resolves to the record; throws when there are no files, for whatever reason.
 */
export async function buildOnMac(options, {
  say = line => process.stdout.write(`${line}\n`),
  fetchImpl = globalThis.fetch,
  sleep = undefined,
  githubFactory = createGithubActions
} = {}) {
  const {
    name,
    version,
    xcodeBuild,
    recipePath,
    outDir = process.cwd(),
    tokenFile = IOS_BUILDS_TOKEN_FILE,
    apiUrl = GITHUB_API_URL,
    repo = IOS_BUILDS_REPO,
    ref = IOS_BUILDS_REF,
    buildTimeoutMs = IOS_BUILD_TIMEOUT_MINUTES * 60 * 1000,
    pollMs = IOS_BUILD_POLL_SECONDS * 1000,
    startTimeoutMs = IOS_RUN_START_TIMEOUT_SECONDS * 1000
  } = options;
  const recipe = fs.readFileSync(recipePath);
  const recipeSha256 = sha256Hex(recipe);
  const scriptVersion = recipeVersion(recipe.toString('utf8'));

  say('=== WalletScrutiny Mac build ===');
  say(`App:           ${name} ${version}`);
  say(`Build script:  ${path.basename(recipePath)}${scriptVersion ? ` ${scriptVersion}` : ''}, SHA-256 ${recipeSha256}`);
  say(`Mac build:     ${repo}, ${MAC_BUILDS_WORKFLOW} on ${ref}, runner ${MAC_BUILDS_RUNNER}, Xcode ${xcodeBuild}`);

  const github = githubFactory({ token: readSecretFile(tokenFile, 'GitHub token'), repo, apiUrl, fetchImpl });
  const requestId = `ws-${randomUUID().slice(0, 13)}`;
  const started = await startBuild({
    github,
    workflow: MAC_BUILDS_WORKFLOW,
    ref,
    requestId,
    startTimeoutMs,
    sleep,
    say,
    inputs: macWorkflowInputs({ name, version, xcodeBuild, recipe, requestId })
  });
  say(`Run: ${runAddress(started, repo)}`);
  const run = await waitForRun({ github, runId: started.id, timeoutMs: buildTimeoutMs, pollMs, sleep, say });

  const jobs = await github.listJobs(run.id);
  for (const job of jobs) {
    for (const step of job.steps ?? []) {
      say(`  ${String(step.number).padStart(2)}. ${step.name}: ${step.conclusion ?? step.status}`);
    }
  }
  // The log is part of the evidence, so it is kept whole, and a build whose
  // log cannot be fetched is of no use. A job no Mac took has none.
  // Kept and hashed as GitHub's bytes, so that anyone can compare the kept
  // log with the one GitHub serves.
  const logParts = [];
  for (const job of jobs.filter(found => found.steps?.length)) {
    logParts.push(await github.jobLogBytes(job.id));
  }
  const logBytes = Buffer.concat(logParts);
  const log = logBytes.toString('utf8');
  fs.writeFileSync(path.join(outDir, LOG_FILE), logBytes);
  say(`Log of the Mac job: ${LOG_FILE}, ${logBytes.length} bytes`);

  const outcome = classifyRun(run, jobs, { log });
  if (outcome.state !== 'built') {
    throw new Error(outcome.reason);
  }

  const files = filesInLog(log);
  const artifact = (await github.listArtifacts(run.id)).find(found => found.name === MAC_ARTIFACT_NAME && !found.expired);
  if (!artifact) {
    throw new Error(`the run has no artifact named ${MAC_ARTIFACT_NAME}`);
  }
  if (artifact.size_in_bytes > IOS_ARTIFACT_MAX_BYTES) {
    throw new Error(`the files are ${artifact.size_in_bytes} bytes, more than the ${IOS_ARTIFACT_MAX_BYTES} allowed`);
  }
  const zipPath = path.join(outDir, 'mac-artifact.zip');
  // Filled under another name, so that files/ only ever holds checked files.
  const unchecked = path.join(outDir, `${FILES_DIR}.unchecked`);
  fs.mkdirSync(unchecked);
  await github.downloadArtifact(artifact.id, zipPath);
  try {
    for (const file of files) {
      const target = path.join(unchecked, file.name);
      await extractZipEntry(zipPath, file.name, target, { maxBytes: IOS_ARTIFACT_MAX_BYTES });
      if (await sha256OfFile(target) !== file.sha256) {
        throw new Error(`${file.name} is not the file the Mac's log names (SHA-256 differs)`);
      }
      // extractZipEntry keeps it to its owner; whoever started the try is another user.
      fs.chmodSync(target, 0o644);
      file.size = fs.statSync(target).size;
    }
    fs.renameSync(unchecked, path.join(outDir, FILES_DIR));
  } finally {
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(unchecked, { recursive: true, force: true });
  }

  const record = {
    name,
    version,
    run_url: runAddress(run, repo),
    // The commit of the builds repository, which says which mac.yml ran.
    workflow_commit: run.head_sha ?? null,
    runner: MAC_BUILDS_RUNNER,
    xcode_build: xcodeBuild,
    script_version: scriptVersion,
    script_sha256: recipeSha256,
    log_sha256: sha256Hex(logBytes),
    files
  };
  fs.writeFileSync(path.join(outDir, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
  say('');
  say('=== Files from the Mac ===');
  for (const file of files) {
    say(`${file.sha256}  ${FILES_DIR}/${file.name} (${file.size} bytes)`);
  }
  say(`Record: ${RECORD_FILE}. This is no verdict: nothing was compared yet.`);
  return record;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await buildOnMac(parseMacArgs(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    process.stdout.write(`\nERROR: ${error?.message ?? error}\nThere are no files from the Mac.\n`);
    process.exit(1);
  }
}
