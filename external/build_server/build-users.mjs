import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { appLog } from './logger.mjs';
import { BUILD_USER, TOKEN_BUILD_USER, BUILD_USER_RESET_STEP_TIMEOUT_MINUTES, BUILD_USER_STUCK_ALERT_AFTER } from './config/config.mjs';
import { alertBuildUserCleared, alertBuildUserStuck } from './regression-alert.mjs';

// POSIX-safe single-quote escaping: wrap in '...' and turn embedded ' into '\''.
export const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

export function groupIdOf(name) {
  const entry = execFileSync('getent', ['group', name], { encoding: 'utf8' }).trim();
  const gid = Number.parseInt(entry.split(':')[2], 10);
  if (!Number.isInteger(gid)) {
    throw new Error(`no group ${name}`);
  }
  return gid;
}

function removeAcl(buildDir) {
  const acl = spawnSync('setfacl', ['-b', '-k', buildDir], { encoding: 'utf8' });
  if (acl.error?.code !== 'ENOENT' && acl.status !== 0) {
    throw new Error(`setfacl -b -k ${buildDir} failed: ${acl.stderr || acl.error}`);
  }
}

/**
 * Close a fresh build folder to everyone but ABS while ABS fills it. The ACL
 * goes first: one inherited from the builds folder could let a build user in.
 */
export function lockBuildDir(buildDir) {
  removeAcl(buildDir);
  fs.chmodSync(buildDir, 0o700);
}

/**
 * Give a filled build folder to one build user: owned by ABS, group of that
 * user, rwxrws---. The user can write in it, ABS can read what it writes
 * (ABS is in both users' groups), and the other build user cannot enter it.
 * Any ACL is removed, so one inherited from the builds folder cannot open the
 * folder to the other user.
 */
export function prepareBuildDirForUser(buildDir, user, { gidOf = groupIdOf } = {}) {
  // ACL first: removing it puts the group bits back to the owning group's
  // entry, which would undo the chmod.
  removeAcl(buildDir);
  fs.chownSync(buildDir, process.getuid(), gidOf(user));
  fs.chmodSync(buildDir, 0o2770);
}

/**
 * A build folder ABS runs itself (no build user): ABS's own group, setgid
 * cleared. The builds folder is setgid with a shared group, and every file a
 * build creates would inherit that group. Rootless podman has no mapping for
 * it, so a chown inside a container fails with "Operation not permitted" (the
 * last step of Trezor's build-docker.sh, after a good build).
 * Any ACL is removed: a default ACL overrides the umask, so every file a build
 * creates would be group-writable (664 and 775 instead of 644 and 755), and a
 * package that stores permissions would differ from the official one.
 */
export function prepareBuildDirForAbs(buildDir) {
  // ACL first, as in prepareBuildDirForUser.
  removeAcl(buildDir);
  fs.chownSync(buildDir, process.getuid(), process.getgid());
  fs.chmodSync(buildDir, fs.statSync(buildDir).mode & 0o5777);
}

/**
 * The command asciinema records: the script run as `user` through sudo, in the
 * build folder. sudo resets the environment, so only the variables in passEnv
 * are passed on (sudoers needs SETENV for that); PATH, with the user's own Nix
 * profile, and the runtime dir that rootless podman needs are set again inside. -n makes a missing sudoers rule
 * fail the build at once instead of waiting for a password.
 */
export function buildUserCommand({ user, buildDir, scriptInvocation, envPath, passEnv = [] }) {
  const inner = [
    `export PATH="$HOME/.nix-profile/bin":${shQuote(envPath)}`,
    'export XDG_RUNTIME_DIR=/run/user/$(id -u)',
    'export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus',
    `cd ${shQuote(buildDir)} || exit 97`,
    `exec ${scriptInvocation}`,
  ].join('; ');
  return [
    'sudo', '-n', '-H', '-u', user,
    ...(passEnv.length ? [`--preserve-env=${passEnv.join(',')}`] : []),
    '--', '/bin/bash', '-c', inner,
  ].map(shQuote).join(' ');
}

// A command that outlasts timeoutMs is killed and counts as failed, so a hung
// reset ends and is retried instead of holding both users forever.
export function run(args, { timeoutMs = BUILD_USER_RESET_STEP_TIMEOUT_MINUTES * 60 * 1000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, timedOut: true, output: `timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', error => { clearTimeout(timer); resolve({ code: null, output: error.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
  });
}

/**
 * The commands that clear what a build user left behind, so a later build as
 * the same user cannot be watched or tampered with by an earlier one. All but
 * one run as the user itself, so nothing a build planted in its home is ever
 * touched by root; root only restarts the user's systemd, which is a fixed
 * command in sudoers (Bob, 2026-11-27).
 */
export function buildUserResetCommands(user, uid) {
  const runtimeDir = `/run/user/${uid}`;
  const asUser = (...command) => ['sudo', '-n', '-H', '-u', user, ...command];
  const leftovers = [
    '~/.config/systemd', '~/.local/share/systemd', '~/.config/environment.d',
    // Podman quadlets, which the restart below would start again.
    '~/.config/containers/systemd',
    `${runtimeDir}/systemd/transient`, `${runtimeDir}/systemd/user`, `${runtimeDir}/systemd/user.control`,
  ].join(' ');
  return [
    // Everything the user can signal, its user systemd included. That covers
    // processes in user namespaces it created (containers under its sub-uids):
    // their owner holds CAP_KILL in them.
    { step: 'kill its processes', args: asUser('/usr/bin/kill', '-KILL', '--', '-1'), mayFail: true },
    // What would start again: units, quadlets and their environment, cron and
    // at jobs. A folder owned by one of its sub-uids (podman unshare) needs
    // podman unshare to delete; whatever is left fails the reset. The home goes
    // back to 0700: adduser --system makes it 0755, which would let the other
    // build user read files a token build leaves there.
    {
      step: 'delete its units and jobs',
      args: asUser('/bin/sh', '-c', [
        'chmod 700 ~',
        `export XDG_RUNTIME_DIR=${runtimeDir}`,
        `rm -rf ${leftovers} 2>/dev/null`,
        `for f in ${leftovers}; do if [ -e "$f" ] || [ -L "$f" ]; then podman system migrate >/dev/null 2>&1; podman unshare rm -rf "$f"; fi; done`,
        `for f in ${leftovers}; do if [ -e "$f" ] || [ -L "$f" ]; then echo "cannot delete $f" >&2; exit 1; fi; done`,
        'if command -v crontab >/dev/null; then crontab -r 2>/dev/null; fi',
        'if command -v atq >/dev/null; then atq | cut -f1 | xargs -r atrm; fi',
        'true',
      ].join('; ')),
    },
    // Starts a fresh manager: rootless podman needs it for the next build.
    { step: 'restart its user systemd', args: ['sudo', '-n', '/usr/bin/systemctl', 'restart', `user@${uid}.service`] },
    // podman still lists the killed containers as running, and on 4.9.3 its
    // rm fails after the kill and leaves podman broken until a migrate (Dan's
    // lab, 2026-11-27). rm -fa leaves the working container of a killed
    // image build, which only --external lists; it holds its base image, so
    // the cleanup never prunes that either.
    { step: 'remove its podman containers', args: asUser('/bin/sh', '-c', `cd ~ && if command -v podman >/dev/null; then export XDG_RUNTIME_DIR=${runtimeDir} && podman system migrate && podman rm -fa && podman ps -aq --external | xargs -r podman rm -f; fi`) },
  ];
}

const uidOf = (user) => execFileSync('id', ['-u', user], { encoding: 'utf8' }).trim();

/**
 * Stop everything a build user left behind and start its user systemd afresh.
 * Resolves to true on success; never rejects, because a failed reset must not
 * fail the build that ended. On a failure, report gets a short reason made
 * only of fixed text, never the command output, which a build can write.
 */
export async function resetBuildUser(user, { runCommand = run, uid = null, report = () => {} } = {}) {
  // kill -1 as any other user would be a disaster.
  if (![BUILD_USER, TOKEN_BUILD_USER].includes(user)) {
    appLog.error(`[BUILD_USERS] refusing to reset ${user}: not a build user`);
    return false;
  }
  try {
    uid ??= uidOf(user);
  } catch (error) {
    appLog.warn(`[BUILD_USERS] could not reset ${user}: ${error.message}`);
    report('its uid could not be read');
    return false;
  }
  for (const { step, args, mayFail } of buildUserResetCommands(user, uid)) {
    const { code, timedOut, output } = await runCommand(args);
    if (code !== 0 && !mayFail) {
      appLog.warn(`[BUILD_USERS] reset ${user} failed at "${args.join(' ')}" with code ${code}: ${output}`);
      report(timedOut ? `"${step}" timed out` : `"${step}" failed with code ${code}`);
      return false;
    }
  }
  appLog.info(`[BUILD_USERS] reset ${user}`);
  return true;
}

/**
 * Lets builds of only one user run at a time, and clears that user before a
 * build of the other one starts. A second user closes files, not command
 * lines: a script that passes its token on a command line (podman run -e
 * GITHUB_TOKEN=...) shows it to every account on the host, so a plain build
 * must never run next to a token build. Up to QUEUE_CONCURRENCY builds of the
 * same user still run at once.
 *
 * A user that ran since its last successful reset is dirty, and the other
 * user's builds wait until a reset clears it. A failed reset leaves it dirty
 * and is retried every retryMs, and until a reset succeeds no build of either
 * user starts: the other user would run next to its leftovers, and the user
 * itself next to a reset step that outlasted its time limit. While a
 * build of the other user waits, no build of the running user queued after it
 * starts, so neither user can starve the other.
 *
 * The gate never waits itself: the queue claims a user with tryClaim when it
 * picks a job, and leaves the job queued when the claim fails. So the wait
 * neither runs on the job's timeout nor holds one of the queue's slots (Bob,
 * 2026-11-27). onChange tells the queue when a claim may succeed again.
 *
 * A user whose reset failed alertAfter times in a row gets one onStuck alert,
 * and one onCleared once a reset succeeds again (Danny, 2026-12-02). Both
 * resolve to whether the message went out; a stuck alert that did not go out
 * is tried again with the next failed reset.
 */
export function createBuildUserGate({ reset = resetBuildUser, retryMs = 5 * 60 * 1000, alertAfter = BUILD_USER_STUCK_ALERT_AFTER, onStuck = async () => false, onCleared = async () => false } = {}) {
  const running = new Map();
  const dirty = new Set();
  const resets = new Map();
  const retryTimers = new Map();
  const listeners = new Set();
  const failures = new Map();
  const alerted = new Set();

  const count = (map, user) => map.get(user) ?? 0;
  // Alerts go out on the side, so a slow relay never holds the gate.
  const noteResult = async (user, ok, reason) => {
    if (ok) {
      failures.delete(user);
      if (alerted.delete(user)) {
        await onCleared(user).catch(() => false);
      }
      return;
    }
    const n = count(failures, user) + 1;
    failures.set(user, n);
    if (n >= alertAfter && !alerted.has(user)) {
      alerted.add(user);
      if (!await onStuck(user, { failures: n, reason, retryMs }).catch(() => false)) {
        // Not sent: the next failed reset tries again.
        alerted.delete(user);
      }
    }
  };
  // On a microtask: a listener restarts the queue, which must not happen from
  // inside the queue's own dequeue.
  const changed = () => {
    queueMicrotask(() => {
      for (const listener of listeners) listener();
    });
  };
  const canStart = (user, usersAhead) => {
    // Nor while its last reset failed: the time limit kills only sudo, so the
    // step itself may still run as the user (or wait in systemd) and would
    // hit the new build: podman rm -fa, the restart of its user systemd.
    if (resets.has(user) || count(failures, user) > 0) return false;
    for (const other of new Set([...running.keys(), ...dirty, ...resets.keys()])) {
      if (other === user) continue;
      if (count(running, other) > 0 || dirty.has(other) || resets.has(other)) return false;
    }
    // A build of the other user queued ahead goes first once this one has run
    // since its last reset.
    return !(dirty.has(user) && [...usersAhead].some(other => other !== user));
  };

  const resetIfIdle = (user) => {
    if (count(running, user) > 0) {
      return Promise.resolve(false);
    }
    if (resets.has(user)) {
      return resets.get(user);
    }
    clearTimeout(retryTimers.get(user));
    retryTimers.delete(user);
    // Dirty until the reset succeeds: it may already have run (ABS restarted).
    dirty.add(user);
    let reason = 'the reset failed';
    const pending = Promise.resolve()
      .then(() => reset(user, { report: text => { reason = text; } }))
      .catch(() => false)
      .then(ok => {
        void noteResult(user, ok, reason);
        resets.delete(user);
        if (ok) {
          dirty.delete(user);
        } else if (count(running, user) === 0) {
          appLog.warn(`[BUILD_USERS] ${user} stays dirty; builds of the other user wait, retrying the reset in ${Math.round(retryMs / 1000)}s`);
          const timer = setTimeout(() => {
            retryTimers.delete(user);
            void resetIfIdle(user);
          }, retryMs);
          retryTimers.set(user, timer);
        }
        changed();
        return ok;
      });
    resets.set(user, pending);
    return pending;
  };

  return {
    /**
     * Claims `user` for one build if it may start now, and says whether it
     * did. usersAhead are the build users of the jobs queued ahead of this
     * one, so a build of the other user that waits longer holds it back.
     */
    tryClaim(user, usersAhead = []) {
      if (!canStart(user, new Set(usersAhead))) {
        return false;
      }
      clearTimeout(retryTimers.get(user));
      retryTimers.delete(user);
      dirty.add(user);
      running.set(user, count(running, user) + 1);
      return true;
    },
    release(user) {
      running.set(user, Math.max(0, count(running, user) - 1));
      return resetIfIdle(user);
    },
    resetIfIdle,
    running: (user) => count(running, user),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const buildUserGate = createBuildUserGate({ onStuck: alertBuildUserStuck, onCleared: alertBuildUserCleared });

export const BUILD_USERS = [BUILD_USER, TOKEN_BUILD_USER];
