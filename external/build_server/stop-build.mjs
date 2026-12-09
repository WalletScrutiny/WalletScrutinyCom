import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { appLog } from './logger.mjs';
import { run } from './build-users.mjs';

/**
 * Stopping a build at the time limit (#1050). asciinema ignores SIGTERM and
 * goes on recording, and the containers a script starts are not its child
 * processes: conmon (podman) and containerd (docker) adopt them. So ABS kills
 * the whole process tree itself and removes the containers it can tie to the
 * job.
 */

// Set in the script's environment to a value of its own per run. podman hands
// the environment of its client on to conmon, so a podman container of the
// job is found by its conmon. docker does not, so the docker shim on the
// script's PATH labels the containers with it.
export const JOB_MARK_ENV = 'WS_ABS_JOB';
export const JOB_LABEL = 'ws.abs.job';

// Holds the docker shim, which adds --label ws.abs.job=$WS_ABS_JOB to docker run and create.
export const SHIM_DIR = fileURLToPath(new URL('./bin', import.meta.url));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readProcFile(pid, name) {
  try {
    return fs.readFileSync(`/proc/${pid}/${name}`);
  } catch {
    return null;
  }
}

/** Parent pid of every process, from /proc/<pid>/stat. */
export function readParentPids() {
  const parents = new Map();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readProcFile(entry, 'stat')?.toString('utf8');
    if (!stat) continue;
    // The command name may hold spaces and parentheses; the fields after it do not.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    parents.set(Number(entry), Number(fields[1]));
  }
  return parents;
}

/** rootPid and every process below it. */
export function processTree(rootPid, parents = readParentPids()) {
  const tree = new Set([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ppid] of parents) {
      if (!tree.has(pid) && tree.has(ppid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  return tree;
}

/** Sends sig to pid; returns null when it was sent, else the error code. */
function signal(pid, sig, kill) {
  try {
    kill(pid, sig);
    return null;
  } catch (error) {
    return error?.code ?? 'unknown';
  }
}

/**
 * Kills rootPid and everything below it. The tree is first frozen with
 * SIGSTOP, so that no process forks a new child or is handed to init when its
 * parent dies before the kill reaches it.
 * Processes of another user, such as sudo and a build user's build, cannot
 * be signalled (EPERM); the build user's reset after the job ends those.
 * @returns {{killed: number, denied: number}} Processes killed, and those not
 *   killed for lack of permission
 */
export async function killProcessTree(rootPid, { kill = (pid, sig) => process.kill(pid, sig) } = {}) {
  const stopped = new Set();
  for (let round = 0; round < 50; round++) {
    const fresh = [...processTree(rootPid)].filter(pid => !stopped.has(pid));
    if (fresh.length === 0) break;
    for (const pid of fresh) {
      void signal(pid, 'SIGSTOP', kill);
      stopped.add(pid);
    }
    await sleep(20);
  }
  let killed = 0;
  let denied = 0;
  for (const pid of stopped) {
    const failure = signal(pid, 'SIGKILL', kill);
    if (failure === null) killed++;
    else if (failure === 'EPERM') denied++;
  }
  return { killed, denied };
}

/** Ids of the podman containers whose conmon carries the job's mark. */
export function podmanContainersOfJob(mark, { uid = process.getuid() } = {}) {
  const needle = Buffer.from(`\0${JOB_MARK_ENV}=${mark}\0`);
  const ids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    if (readProcFile(entry, 'comm')?.toString('utf8').trim() !== 'conmon') continue;
    try {
      if (fs.statSync(`/proc/${entry}`).uid !== uid) continue;
    } catch {
      continue;
    }
    const args = readProcFile(entry, 'cmdline')?.toString('utf8').split('\0') ?? [];
    // A podman exec has a conmon of its own, for a container that may not be the job's.
    if (args.includes('--exec')) continue;
    const environ = readProcFile(entry, 'environ');
    if (!environ || !Buffer.concat([Buffer.from('\0'), environ]).includes(needle)) continue;
    const id = args[args.indexOf('-c') + 1];
    if (args.includes('-c') && /^[0-9a-f]{12,64}$/.test(id)) ids.push(id);
  }
  return ids;
}

/** The first docker on PATH that is not the shim, or null. */
export function findRealDocker(searchPath = process.env.PATH ?? '') {
  for (const dir of searchPath.split(':')) {
    if (!dir || path.resolve(dir) === SHIM_DIR) continue;
    const candidate = path.join(dir, 'docker');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * Removes the containers the job started, podman and docker.
 * @returns {Promise<string[]>} Ids of the containers removed
 */
export async function removeJobContainers(mark, { runCommand = run } = {}) {
  const removed = [];
  for (const id of podmanContainersOfJob(mark)) {
    const result = await runCommand(['podman', 'rm', '-f', '-t', '0', id]);
    if (result.code === 0) removed.push(id);
    else appLog.warn(`[QUEUE_INFO] Could not remove podman container ${id} of job ${mark}: ${result.output}`);
  }
  const docker = findRealDocker();
  if (docker) {
    const listed = await runCommand([docker, 'ps', '-aq', '--no-trunc', '--filter', `label=${JOB_LABEL}=${mark}`]);
    const ids = listed.code === 0 ? listed.output.split('\n').filter(Boolean) : [];
    if (listed.code !== 0) appLog.warn(`[QUEUE_INFO] Could not list docker containers of job ${mark}: ${listed.output}`);
    if (ids.length) {
      const result = await runCommand([docker, 'rm', '-f', ...ids]);
      if (result.code === 0) removed.push(...ids);
      else appLog.warn(`[QUEUE_INFO] Could not remove docker containers of job ${mark}: ${result.output}`);
    }
  }
  return removed;
}

/**
 * Ends a build that hit the time limit: its processes, then its containers.
 * Containers go second, so the killed client cannot start a new one.
 */
export async function stopBuild(rootPid, mark) {
  const { killed, denied } = rootPid ? await killProcessTree(rootPid) : { killed: 0, denied: 0 };
  const containers = await removeJobContainers(mark);
  const deniedNote = denied ? `, could not kill ${denied} process(es) of another user (EPERM; a build user's reset ends them after the job)` : '';
  appLog.warn(`[QUEUE_INFO] Stopped build ${mark}: killed ${killed} process(es)${deniedNote}, removed ${containers.length} container(s)${containers.length ? ` (${containers.map(id => id.slice(0, 12)).join(', ')})` : ''}.`);
  return { killed, denied, containers };
}
