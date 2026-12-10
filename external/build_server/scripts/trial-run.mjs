#!/usr/bin/env node
// Trial run of an Android app's build script as its build user (abs-token or
// abs-runner), started the way ABS starts it, without publishing anything.
// Run one before adding the app to BUILD_USER_APP_IDS (README, "Build users").
//
//   trial-run.mjs <appId> <version> <expected verdict> <script event id> <script sha256> <file>...
//
// <file> is <sha256>:<file name>, fetched from Blossom, or
// <sha256>:<file name>@<url>. One file is passed to the script as --binary
// <file>; several go into binary/ and the folder is passed, as ABS does.
//
// Run it as the ABS user in a transient unit. systemd then loads the token,
// so it is never on a command line, and the fixed unit name allows only one
// trial at a time:
//
//   sudo systemd-run --unit=abs-trial --collect -p User=build-server -p Group=build-server \
//     -p LoadCredentialEncrypted=build-server-gh-token:/etc/credstore.encrypted/build-server-gh-token \
//     -p LoadCredentialEncrypted=build-server-gh-public-token:/etc/credstore.encrypted/build-server-gh-public-token \
//     -p LoadCredentialEncrypted=build-server-gh-packages-token:/etc/credstore.encrypted/build-server-gh-packages-token \
//     /usr/bin/node /opt/build-server/walletScrutinyCom/external/build_server/scripts/trial-run.mjs <arguments>
//   journalctl -fu abs-trial
//
// A trial is not in ABS's queue. It refuses to start while ABS builds as a
// build user, and it leaves the build user alone at the end when ABS has
// started a build as that user meanwhile (ABS clears the user after its own
// build). Do not restart ABS during a trial: ABS clears both build users when
// it starts, which ends the trial's script.
// The build folder (trial_<appId>_<version>_<time>) and the cast stay until the
// daily cleanup removes them.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ABS_USER = 'build-server';
const STATE_DIR = '/var/lib/walletscrutiny-build-server';

const say = (message) => console.log(`[trial] ${message}`);
function fail(message) {
  console.error(`[trial] FAILED: ${message}`);
  process.exit(2);
}

const [appId, version, expectedVerdict, scriptEventId, scriptSha256, ...fileSpecs] = process.argv.slice(2);
if (!appId || !version || !expectedVerdict || !/^[0-9a-f]{64}$/.test(scriptEventId ?? '') || !/^[0-9a-f]{64}$/.test(scriptSha256 ?? '') || fileSpecs.length === 0) {
  fail('usage: trial-run.mjs <appId> <version> <expected verdict> <script event id> <script sha256> <sha256>:<file name>[@<url>]...');
}
const files = fileSpecs.map(spec => {
  const match = /^([0-9a-f]{64}):([^@/]+)(?:@(https:\/\/.+))?$/.exec(spec);
  if (!match) fail(`not <sha256>:<file name>[@<url>]: ${spec}`);
  return { hash: match[1], fileName: match[2], url: match[3] ?? null };
});
if (os.userInfo().username !== ABS_USER) {
  fail(`run this as ${ABS_USER} (see the top of this file), not as ${os.userInfo().username}`);
}

// This is not the service: no file log, no queue timer, no database. The
// modules read these when they are imported, so they are imported below.
process.env.BUILD_SERVER_TEST = '1';
process.env.BUILD_SERVER_DB_PATH = ':memory:';
process.env.STATE_DIRECTORY ??= STATE_DIR;
const credentials = process.env.CREDENTIALS_DIRECTORY;
if (credentials && !process.env.GITHUB_PUBLIC_TOKEN_FILE) {
  process.env.GITHUB_PUBLIC_TOKEN_FILE = path.join(credentials, 'build-server-gh-public-token');
}
if (credentials && !process.env.GITHUB_PACKAGES_TOKEN_FILE) {
  process.env.GITHUB_PACKAGES_TOKEN_FILE = path.join(credentials, 'build-server-gh-packages-token');
}

const { BUILD_DIR_PREFIX, BLOSSOM_SERVER_URL, CAST_DIR, GITHUB_TOKEN_APP_IDS, REAL_GITHUB_TOKEN_APP_IDS, buildUserFor } = await import('../config/config.mjs');
const { mainRelayUrl } = await import('../nostr-constants.mjs');
const { BUILD_USERS, lockBuildDir, prepareBuildDirForUser, resetBuildUser } = await import('../build-users.mjs');
const { saveScriptFromEventMakeExecutable, sanitizeFilesystemSegment } = await import('../utils.mjs');
const { startCompilationJob, readComparisonResults } = await import('../verifications.mjs');

// The user ABS will use once the app is on the list.
const buildUser = buildUserFor(appId, [appId]);
const isTokenApp = GITHUB_TOKEN_APP_IDS.includes(appId);
const isRealTokenApp = REAL_GITHUB_TOKEN_APP_IDS.includes(appId);
// githubToken is the real token, which startCompilationJob passes on only to
// REAL_GITHUB_TOKEN_APP_IDS; scriptToken is the private token the script gets.
let githubToken = null;
let scriptToken = null;
if (isTokenApp && !isRealTokenApp) {
  // startCompilationJob reads the read:packages-only token itself.
  const packagesTokenFile = process.env.GITHUB_PACKAGES_TOKEN_FILE;
  if (!packagesTokenFile || !fs.existsSync(packagesTokenFile)) {
    fail(`${appId} is a token app, but there is no packages token file; start the trial with LoadCredentialEncrypted=build-server-gh-packages-token (see the top of this file)`);
  }
  scriptToken = fs.readFileSync(packagesTokenFile, 'utf8').trim();
  if (!scriptToken) fail(`${packagesTokenFile} is empty`);
} else if (isTokenApp) {
  const tokenFile = process.env.GITHUB_TOKEN_FILE ?? (credentials ? path.join(credentials, 'build-server-gh-token') : null);
  if (!tokenFile || !fs.existsSync(tokenFile)) {
    fail(`${appId} is a token app, but there is no token file; start the trial with LoadCredentialEncrypted=build-server-gh-token (see the top of this file)`);
  }
  githubToken = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!githubToken) fail(`${tokenFile} is empty`);
  scriptToken = githubToken;
}

// sudo writes every variable named in --preserve-env to the system log, with
// its value ("ENV=GITHUB_TOKEN=..."), and ABS passes the token that way. So
// sudoers must switch that log line off for commands run as the build users:
//   Defaults>abs-runner,abs-token !log_allowed
function sudoLogsBuildsOf(user) {
  let listing;
  try {
    listing = execFileSync('sudo', ['-n', '-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    fail(`"sudo -n -l" failed, so the sudo rules cannot be checked: ${String(error.stderr || error.message).trim()}`);
  }
  const matching = /Matching Defaults entries[^\n]*\n([\s\S]*?)(?:\n\s*\n|$)/.exec(listing)?.[1] ?? '';
  if (/(^|[\s,])!log_allowed\b/.test(matching)) {
    return false;
  }
  return ![...listing.matchAll(/Defaults>([^!\n]*?)\s*!log_allowed\b/g)]
    .some(match => match[1].split(',').map(name => name.trim()).includes(user));
}
if (sudoLogsBuildsOf(buildUser)) {
  fail(`sudo would write the token to the system log. Add this line with "sudo visudo", then start the trial again:\n  Defaults>abs-runner,abs-token !log_allowed\nNothing was run.`);
}

// The build users ABS itself is building as right now: such a build's script
// runs in the cgroup of the ABS service. ABS's gate does not know about trials,
// so a trial must not start next to one of those builds, and must not clear a
// user ABS is building as: the reset kills every process of the user.
const ABS_UNIT = 'walletscrutiny-build-server.service';
function usersAbsBuildsAs() {
  const userOfUid = new Map(BUILD_USERS.map(user => [Number(execFileSync('id', ['-u', user], { encoding: 'utf8' })), user]));
  const users = new Set();
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const user = userOfUid.get(fs.statSync(`/proc/${pid}`).uid);
      if (user && fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes(`/${ABS_UNIT}`)) {
        users.add(user);
      }
    } catch {
      // The process ended.
    }
  }
  return [...users];
}
const absBuildsAs = usersAbsBuildsAs();
if (absBuildsAs.length) {
  fail(`ABS is building as ${absBuildsAs.join(' and ')} right now. Start the trial again when that build is done. Nothing was run.`);
}

const sha256OfFile = async (filePath) => {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
};

async function download({ hash, fileName, url }, destination) {
  const source = url ?? `${BLOSSOM_SERVER_URL}/${hash}`;
  const response = await fetch(source, { signal: AbortSignal.timeout(30 * 60 * 1000) });
  if (!response.ok || !response.body) {
    throw new Error(`${fileName}: ${source} answered ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination));
  const found = await sha256OfFile(destination);
  if (found !== hash) {
    throw new Error(`${fileName}: sha256 is ${found}, not ${hash}`);
  }
}

function fetchEvent(id, relay) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(relay);
    const end = (error, event) => {
      clearTimeout(timer);
      socket.close();
      if (error) reject(error); else resolve(event);
    };
    const timer = setTimeout(() => end(new Error(`${relay} did not answer in 30 s`)), 30000);
    socket.onopen = () => socket.send(JSON.stringify(['REQ', 'trial', { ids: [id] }]));
    socket.onmessage = ({ data }) => {
      const [type, , event] = JSON.parse(data);
      if (type === 'EVENT') end(null, event);
      if (type === 'EOSE') end(new Error(`event ${id} is not on ${relay}`));
    };
    socket.onerror = () => end(new Error(`cannot reach ${relay}`));
  });
}

// Every account on the host can read command lines, so a script that passes
// the token by value shows it to all of them. A sample every second can miss
// a short process, so "not seen" is evidence, not proof. Never prints the
// command line itself.
const programsWithToken = new Set();
function sampleCommandLines() {
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const commandLine = fs.readFileSync(`/proc/${pid}/cmdline`);
      if (commandLine.includes(scriptToken)) {
        const end = commandLine.indexOf(0);
        const program = commandLine.subarray(0, end === -1 ? commandLine.length : end).toString();
        programsWithToken.add(path.basename(program).split(scriptToken).join('***').slice(0, 40));
      }
    } catch {
      // The process ended.
    }
  }
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const buildDir = path.join(BUILD_DIR_PREFIX, `trial_${sanitizeFilesystemSegment(appId)}_${sanitizeFilesystemSegment(version)}_${stamp}`);

say(`${appId} ${version} as ${buildUser}, ${isRealTokenApp ? 'real token' : isTokenApp ? 'read:packages token' : 'public token'}, expecting ${expectedVerdict}`);
say(`build folder ${buildDir}`);

// The same order as ABS: closed folder, files, script, then the folder goes to
// the build user.
fs.mkdirSync(buildDir);
lockBuildDir(buildDir);
let binaryPath;
let scriptPath;
try {
  const downloadDir = files.length > 1 ? path.join(buildDir, 'binary') : buildDir;
  fs.mkdirSync(downloadDir, { recursive: true });
  for (const file of files) {
    const destination = path.join(downloadDir, sanitizeFilesystemSegment(path.basename(file.fileName)));
    await download(file, destination);
    say(`fetched ${file.fileName}, sha256 as expected`);
    binaryPath = files.length > 1 ? downloadDir : destination;
  }
  scriptPath = path.join(buildDir, `${sanitizeFilesystemSegment(appId)}_trial_script.sh`);
  saveScriptFromEventMakeExecutable(await fetchEvent(scriptEventId, mainRelayUrl), scriptPath);
  const found = await sha256OfFile(scriptPath);
  if (found !== scriptSha256) {
    throw new Error(`script: sha256 is ${found}, not ${scriptSha256}`);
  }
  say('fetched the script, sha256 as expected');
} catch (error) {
  // Still closed to the build users, so ABS's own delete is safe here.
  fs.rmSync(buildDir, { recursive: true, force: true });
  fail(`${error.message}. Nothing was run.`);
}
prepareBuildDirForUser(buildDir, buildUser);

say(`starting the script as ${buildUser}; this takes as long as a build`);
const sampler = scriptToken ? setInterval(sampleCommandLines, 1000) : null;
let jobError = null;
try {
  await startCompilationJob(buildDir, scriptPath, version, null, null, binaryPath, 'android', appId, githubToken, { buildUser });
} catch (error) {
  jobError = error;
}
clearInterval(sampler);

let verdict = null;
try {
  verdict = readComparisonResults(buildDir, null, appId, version, null)?.verdict ?? null;
} catch (error) {
  say(`could not read COMPARISON_RESULTS.yaml: ${error.message}`);
}

const castFolder = path.join(CAST_DIR, path.basename(buildDir));
const castFile = fs.existsSync(castFolder)
  ? fs.readdirSync(castFolder).filter(name => name.endsWith('.cast')).map(name => path.join(castFolder, name))[0]
  : null;
const cast = castFile ? fs.readFileSync(castFile, 'utf8') : '';
const exitCodes = [...cast.matchAll(/scriptrc=(\d+)/g)];
const scriptExit = exitCodes.length ? exitCodes[exitCodes.length - 1][1] : 'unknown';
const unauthorized = (cast.match(/\b401 Unauthorized|status code:? 401|error:? 401|E401|HTTP\/[\d.]+ 401|Bad credentials/gi) ?? []).length;
const tokenInCast = scriptToken ? cast.includes(scriptToken) : false;

// Not while ABS builds as the same user: the reset would kill that build. ABS
// clears the user itself when its build ends.
const leftToAbs = usersAbsBuildsAs().includes(buildUser);
const resetOk = leftToAbs || await resetBuildUser(buildUser);

say('---------- result ----------');
say(`app:                 ${appId} ${version} as ${buildUser}`);
say(`script exit code:    ${scriptExit}${jobError && !jobError.message.startsWith('Recorded script exited') ? ` (${jobError.message.slice(0, 120)})` : ''}`);
say(`verdict:             ${verdict ?? 'none written'} (expected ${expectedVerdict})`);
say(`GitHub 401 lines in the cast: ${unauthorized}`);
if (scriptToken) {
  say(`token in the cast:   ${tokenInCast ? 'YES' : 'no'}`);
  say(`token on a command line: ${programsWithToken.size ? `YES, in ${[...programsWithToken].join(', ')}` : 'not seen (sampled every second)'}`);
}
say(`${buildUser} cleared after the run: ${leftToAbs ? 'left to ABS, which is building as it now' : resetOk ? 'yes' : 'NO'}`);
say(`cast:                ${castFile ?? 'none'}`);
const passed = verdict === expectedVerdict && !tokenInCast && programsWithToken.size === 0 && resetOk;
say(passed ? 'TRIAL PASSED' : 'TRIAL FAILED');
process.exit(passed ? 0 : 1);
