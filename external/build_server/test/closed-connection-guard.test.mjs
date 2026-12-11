import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { installClosedConnectionGuard, isSendOnClosedConnection } from '../closed-connection-guard.mjs';

/** The error as nostr-tools builds it: a plain Error subclass with this name. */
function sendOnClosedConnection() {
  const error = new Error("Tried to send message '[\"REQ\",\"sub:1\",{}] on a closed connection to wss://relay.example/.");
  error.name = 'SendingOnClosedConnection';
  return error;
}

function fakeProcess() {
  const listeners = new Map();
  return {
    listeners,
    on(name, fn) { listeners.set(name, fn); },
    off(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
  };
}

function recordingLog() {
  const lines = { warn: [], error: [] };
  return {
    lines,
    info() {},
    debug() {},
    warn: (...args) => lines.warn.push(args.join(' ')),
    error: (...args) => lines.error.push(args.join(' ')),
  };
}

describe('isSendOnClosedConnection', () => {
  test('matches the nostr-tools error by name', () => {
    assert.equal(isSendOnClosedConnection(sendOnClosedConnection()), true);
  });

  test('rejects other errors and non-errors', () => {
    assert.equal(isSendOnClosedConnection(new Error('boom')), false);
    assert.equal(isSendOnClosedConnection(new TypeError('SendingOnClosedConnection')), false);
    assert.equal(isSendOnClosedConnection({ name: 'SendingOnClosedConnection' }), false);
    assert.equal(isSendOnClosedConnection('connection timed out'), false);
    assert.equal(isSendOnClosedConnection(undefined), false);
  });
});

describe('installClosedConnectionGuard', () => {
  test('logs the closed-connection rejection and tells the caller', () => {
    const proc = fakeProcess();
    const log = recordingLog();
    const ignored = [];
    installClosedConnectionGuard({ proc, log, onIgnored: reason => ignored.push(reason) });

    const error = sendOnClosedConnection();
    proc.listeners.get('unhandledRejection')(error);

    assert.equal(log.lines.warn.length, 1);
    assert.match(log.lines.warn[0], /closed relay connection.*wss:\/\/relay\.example/);
    assert.deepEqual(ignored, [error]);
  });

  test('throws every other rejection again, unchanged', () => {
    const proc = fakeProcess();
    const log = recordingLog();
    const ignored = [];
    installClosedConnectionGuard({ proc, log, onIgnored: reason => ignored.push(reason) });
    const handler = proc.listeners.get('unhandledRejection');

    const error = new Error('database is locked');
    assert.throws(() => handler(error), thrown => thrown === error);
    assert.throws(() => handler('connection timed out'), thrown => thrown === 'connection timed out');
    assert.deepEqual(log.lines.warn, []);
    assert.deepEqual(ignored, []);
  });

  test('survives a failing onIgnored handler', () => {
    const proc = fakeProcess();
    const log = recordingLog();
    installClosedConnectionGuard({ proc, log, onIgnored: () => { throw new Error('watcher gone'); } });

    proc.listeners.get('unhandledRejection')(sendOnClosedConnection());

    assert.equal(log.lines.error.length, 1);
  });

  test('the returned function removes the guard', () => {
    const proc = fakeProcess();
    const remove = installClosedConnectionGuard({ proc, log: recordingLog() });
    assert.equal(proc.listeners.has('unhandledRejection'), true);
    remove();
    assert.equal(proc.listeners.has('unhandledRejection'), false);
  });
});

describe('closed-connection guard on real processes', () => {
  function runNode(args) {
    return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000 });
  }

  test('another unhandled rejection still ends the process with its own error', () => {
    const guardUrl = new URL('../closed-connection-guard.mjs', import.meta.url).href;
    const script = `
      const { installClosedConnectionGuard } = await import(${JSON.stringify(guardUrl)});
      installClosedConnectionGuard({ log: { warn() {}, error() {} } });
      Promise.reject(new Error('unrelated failure'));
      setTimeout(() => console.log('still alive'), 300);
    `;
    const result = runNode(['--input-type=module', '-e', script]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /unrelated failure/);
    assert.doesNotMatch(result.stdout, /still alive/);
  });

  // Real nostr-tools pool against a local fake relay, with the library's own
  // reconnect switched on (the build server no longer uses it): see the
  // fixture. Under 2.23.8 the late handshake raised SendingOnClosedConnection
  // and the guard re-opened the subscription. 2.25.1 detaches the abandoned
  // socket, so nothing is raised and nothing is re-opened, but the library's
  // reconnect does not send the subscription again either, so no event
  // arrives. The build server re-opens subscriptions itself (asset-watch.test.mjs).
  // Another version behaves differently here and fails, which is the cue to
  // re-check the guard.
  test('nostr-tools 2.25.1 raises no closed-connection error in the relay-drop sequence', () => {
    const child = fileURLToPath(new URL('./fixtures/relay-drop-child.mjs', import.meta.url));
    const result = runNode([child, '--library-reconnect']);
    const steps = Object.fromEntries(result.stdout.trim().split('\n').filter(Boolean).map((line) => {
      const { step, ...data } = JSON.parse(line);
      return [step, data];
    }));

    // Exit code 2: the child ran to the end but received no event.
    assert.equal(result.status, 2, `child failed:\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(steps.subscribed, { requests: 1 });
    assert.deepEqual(steps['connect-timeout'], { timedOut: true });
    assert.deepEqual(steps['survived-late-open'], { ignored: 0 });
    assert.deepEqual(steps.reconnected, { allConnected: true });
    assert.deepEqual(steps.reopened, { newRequests: 0, reopenCount: 0 });
    assert.deepEqual(steps['event-delivered'], { delivered: false });
    assert.deepEqual(steps.settled, { reopenCounts: [0, 0, 0] });
  });
});
