import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { assetRegistrationKind, assetBundleRegistrationKind } from '../nostr-constants.mjs';
import { createAssetWatcher, createWakeDebounce, isWatchedAssetEvent, WS_CLIENT_TAG } from '../asset-watch.mjs';

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

function registration(overrides = {}) {
  return {
    id: 'e'.repeat(64),
    kind: assetBundleRegistrationKind,
    created_at: 1_700_000_100,
    tags: [['i', 'io.horizontalsystems.bankwallet'], ['client', WS_CLIENT_TAG]],
    ...overrides,
  };
}

/** Fake subscribe() that records filters and lets tests inject events/closes. */
function fakeSubscribe() {
  const calls = [];
  return {
    calls,
    subscribe(filter, handlers) {
      const sub = { filter, handlers, closed: false, close() { sub.closed = true; } };
      calls.push(sub);
      return sub;
    },
  };
}

describe('isWatchedAssetEvent', () => {
  test('accepts WalletScrutiny asset and bundle registrations', () => {
    assert.equal(isWatchedAssetEvent(registration()), true);
    assert.equal(isWatchedAssetEvent(registration({ kind: assetRegistrationKind })), true);
  });

  test('rejects other kinds, other clients and malformed events', () => {
    assert.equal(isWatchedAssetEvent(registration({ kind: 1 })), false);
    assert.equal(isWatchedAssetEvent(registration({ tags: [['i', 'x'], ['client', 'other']] })), false);
    assert.equal(isWatchedAssetEvent(registration({ tags: [['i', 'x']] })), false);
    assert.equal(isWatchedAssetEvent(registration({ tags: undefined })), false);
    assert.equal(isWatchedAssetEvent(null), false);
  });
});

describe('createWakeDebounce', () => {
  function fakeTimers() {
    const timers = [];
    return {
      timers,
      setTimeoutFn(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
      clearTimeoutFn(t) { t.cleared = true; },
      fire() { const t = timers.find(x => !x.cleared && !x.fired); t.fired = true; t.fn(); },
    };
  }

  test('coalesces several requests into one wake after the delay', () => {
    const ft = fakeTimers();
    let wakes = 0;
    const wake = createWakeDebounce({ delayMs: 30_000, onWake: () => wakes++, ...ft });

    wake.request();
    wake.request();
    wake.request();
    assert.equal(ft.timers.length, 1);
    assert.equal(ft.timers[0].ms, 30_000);
    assert.equal(wake.requested, true);
    assert.equal(wake.pending, true);
    assert.equal(wakes, 0);

    ft.fire();
    assert.equal(wakes, 1);
    assert.equal(wake.pending, false);
    // The flag stays set until the next cycle resets it, so the main loop
    // skips the sleep after a cycle that was already running.
    assert.equal(wake.requested, true);
  });

  test('reset drops the pending wake and the flag', () => {
    const ft = fakeTimers();
    let wakes = 0;
    const wake = createWakeDebounce({ delayMs: 10, onWake: () => wakes++, ...ft });

    wake.request();
    wake.reset();
    assert.equal(wake.requested, false);
    assert.equal(wake.pending, false);
    assert.equal(ft.timers[0].cleared, true);

    // A request after reset arms a fresh timer.
    wake.request();
    assert.equal(ft.timers.length, 2);
    ft.timers[1].fn();
    assert.equal(wakes, 1);
  });
});

describe('createAssetWatcher', () => {
  const RELAY_A = 'wss://a/';
  const RELAY_B = 'wss://b/';

  /** Fake timers: `fire()` runs the oldest pending one. */
  function fakeTimers() {
    const timers = [];
    const pending = () => timers.filter(t => !t.cleared && !t.fired);
    return {
      timers,
      pending,
      setTimeoutFn(fn, ms) { const t = { fn, ms, cleared: false, fired: false }; timers.push(t); return t; },
      clearTimeoutFn(t) { t.cleared = true; },
      fire() { const t = pending()[0]; t.fired = true; t.fn(); },
    };
  }

  function setup(overrides = {}) {
    const fs = fakeSubscribe();
    const ft = fakeTimers();
    const clock = { seconds: 1_700_000_000 };
    const warnings = [];
    const seen = [];
    const watcher = createAssetWatcher({
      onNewAsset: event => seen.push(event.id),
      subscribe: fs.subscribe,
      relayUrls: () => [RELAY_A, RELAY_B],
      watchdogMs: 0,
      retryDelaysMs: [10_000, 30_000, 60_000],
      now: () => clock.seconds,
      setTimeoutFn: ft.setTimeoutFn,
      clearTimeoutFn: ft.clearTimeoutFn,
      log: { ...silentLog, warn: message => warnings.push(message) },
      ...overrides,
    });
    const callsFor = url => fs.calls.filter(call => call.handlers.relayUrls[0] === url);
    return { fs, ft, clock, warnings, seen, watcher, callsFor };
  }

  test('subscribes on startup, once per relay, to the asset kinds since shortly before now', () => {
    const { fs, watcher } = setup();

    assert.deepEqual(fs.calls.map(call => call.handlers.relayUrls), [[RELAY_A], [RELAY_B]]);
    for (const call of fs.calls) {
      assert.deepEqual(call.filter.kinds, [assetRegistrationKind, assetBundleRegistrationKind]);
      assert.equal(call.filter.since, 1_700_000_000 - 60);
      // The client tag is not in the filter: relays only index single-letter tags.
      assert.equal('#client' in call.filter, false);
    }
    watcher.stop();
    assert.deepEqual(fs.calls.map(call => call.closed), [true, true]);
  });

  test('forwards only WalletScrutiny registrations and advances since', () => {
    const { fs, seen, watcher } = setup();
    const { handlers } = fs.calls[0];

    handlers.onevent(registration({ id: 'a'.repeat(64), created_at: 1_700_000_050 }));
    handlers.onevent(registration({ id: 'b'.repeat(64), kind: 1063 + 1000 }));
    handlers.onevent(registration({ id: 'c'.repeat(64), tags: [['client', 'Amethyst']] }));
    handlers.onevent(registration({ id: 'd'.repeat(64), kind: assetRegistrationKind, created_at: 1_700_000_200 }));

    assert.deepEqual(seen, ['a'.repeat(64), 'd'.repeat(64)]);
    assert.equal(watcher.since, 1_700_000_200);
    watcher.stop();
  });

  test('delivers each registration once even if several relays or a resubscribe repeat it', () => {
    const { fs, ft, seen, watcher } = setup();

    const event = registration({ created_at: 1_700_000_300 });
    fs.calls[0].handlers.onevent(event);
    fs.calls[0].handlers.onevent(event);
    fs.calls[1].handlers.onevent(event);
    fs.calls[0].handlers.onclose(['relay connection closed']);
    ft.fire();
    // Inclusive since => the relay re-delivers the last event on resubscribe.
    fs.calls[2].handlers.onevent(event);

    assert.deepEqual(seen, [event.id]);
    watcher.stop();
  });

  test('a closed subscription is opened again after the pause, on that relay only, from the last event seen', () => {
    const { fs, ft, warnings, watcher, callsFor } = setup();

    fs.calls[0].handlers.onevent(registration({ created_at: 1_700_000_500 }));
    callsFor(RELAY_B)[0].handlers.onclose(['relay connection closed']);

    assert.equal(fs.calls.length, 2, 'nothing is opened before the pause is over');
    assert.deepEqual(ft.pending().map(t => t.ms), [10_000]);
    assert.match(warnings.at(-1), /wss:\/\/b\/ closed \(relay connection closed\); opening it again in 10 s/);

    ft.fire();

    assert.equal(fs.calls.length, 3);
    assert.deepEqual(fs.calls[2].handlers.relayUrls, [RELAY_B]);
    assert.equal(fs.calls[2].filter.since, 1_700_000_500, 'resubscribes from the last event seen');
    assert.equal(callsFor(RELAY_A)[0].closed, false, 'the other relay is left alone');
    assert.equal(watcher.reopenCount, 1);
    watcher.stop();
  });

  test('the pause grows with every failure in a row and starts over after the subscription stayed open', () => {
    const { ft, clock, watcher, callsFor } = setup();
    const failNewest = () => callsFor(RELAY_A).at(-1).handlers.onclose(['connection timed out']);
    const pauses = [];

    for (let i = 0; i < 4; i++) {
      failNewest();
      pauses.push(ft.pending()[0].ms);
      ft.fire();
    }
    assert.deepEqual(pauses, [10_000, 30_000, 60_000, 60_000], 'the last pause is kept');

    clock.seconds += 60;
    failNewest();
    assert.equal(ft.pending()[0].ms, 10_000, 'a subscription that stayed open starts over');
    watcher.stop();
  });

  test('a relay closing twice does not schedule two retries', () => {
    const { fs, ft, watcher } = setup();

    fs.calls[0].handlers.onclose(['relay connection closed']);
    fs.calls[0].handlers.onclose(['relay connection closed']);

    assert.equal(ft.pending().length, 1);
    watcher.stop();
  });

  test('retries when subscribing throws', () => {
    const fs = fakeSubscribe();
    let attempts = 0;
    const { ft, watcher } = setup({
      relayUrls: () => [RELAY_A],
      subscribe: (filter, handlers) => {
        attempts++;
        if (attempts === 1) {
          throw new Error('Pool not initialized');
        }
        return fs.subscribe(filter, handlers);
      },
    });

    assert.equal(fs.calls.length, 0);
    assert.deepEqual(ft.pending().map(t => t.ms), [10_000]);
    ft.fire();
    assert.equal(fs.calls.length, 1, 'the retry opened the subscription');
    watcher.stop();
  });

  test('closes caused by replace or stop are not failures', () => {
    const { fs, ft, watcher, callsFor } = setup();

    watcher.requestReopen('test');
    watcher.check();
    const [replaced, current] = callsFor(RELAY_A);
    assert.equal(replaced.closed, true);
    replaced.handlers.onclose(['closed by caller']);
    assert.equal(ft.pending().length, 0, 'a replaced subscription closing is not retried');

    watcher.stop();
    current.handlers.onclose(['closed by caller']);
    assert.equal(ft.pending().length, 0, 'nothing is retried after stop');
    assert.equal(fs.calls.length, 4);
  });

  test('stop cancels a pending retry', () => {
    const { fs, ft, watcher } = setup();

    fs.calls[0].handlers.onclose(['relay connection closed']);
    watcher.stop();

    assert.equal(ft.pending().length, 0);
    assert.equal(fs.calls.length, 2);
  });

  test('a throwing onNewAsset does not kill the subscription', () => {
    const { fs, watcher } = setup({ onNewAsset: () => { throw new Error('boom'); } });

    assert.doesNotThrow(() => fs.calls[0].handlers.onevent(registration()));
    assert.equal(fs.calls[0].closed, false);
    watcher.stop();
  });

  test('watchdog check does nothing without a request', () => {
    const { fs, watcher } = setup();

    watcher.check();

    assert.equal(fs.calls.length, 2);
    assert.equal(watcher.reopenCount, 0);
    watcher.stop();
  });

  test('watchdog check re-opens every subscription once after a request', () => {
    const { fs, ft, warnings, watcher, callsFor } = setup();

    // Relay B is waiting for its retry when the request comes in.
    callsFor(RELAY_B)[0].handlers.onclose(['relay connection closed']);
    watcher.requestReopen('a send on a closed relay connection was ignored');
    assert.equal(fs.calls.length, 2, 'the request waits for the watchdog check');

    watcher.check();

    assert.equal(callsFor(RELAY_A).length, 2);
    assert.equal(callsFor(RELAY_A)[0].closed, true, 'the previous subscription is closed first');
    assert.equal(callsFor(RELAY_B).length, 2);
    assert.equal(ft.pending().length, 0, 'the pending retry is cancelled, not run as well');
    assert.equal(watcher.reopenCount, 2);
    assert.match(warnings.at(-1), /a send on a closed relay connection was ignored/);

    watcher.check();
    assert.equal(fs.calls.length, 4, 'one request, one round of re-opens');
    watcher.stop();
    watcher.check();
    assert.equal(fs.calls.length, 4, 'no re-open after stop');
  });

  test('requires an onNewAsset callback', () => {
    assert.throws(() => createAssetWatcher({}), /onNewAsset/);
  });
});

describe('asset watcher on the real nostr-tools pool', () => {
  // The sequence that ended the build server on 2026-12-05, with the build
  // server's pool options and no guard installed: see the fixture.
  test('survives a relay drop with a late handshake and subscribes again by itself', () => {
    const child = fileURLToPath(new URL('./fixtures/relay-drop-child.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [child], { encoding: 'utf8', timeout: 30_000 });
    const steps = Object.fromEntries(result.stdout.trim().split('\n').filter(Boolean).map((line) => {
      const { step, ...data } = JSON.parse(line);
      return [step, data];
    }));

    assert.equal(result.status, 0, `child failed:\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(steps.subscribed, { requests: 1 });
    assert.deepEqual(steps['connect-timeout'], { timedOut: true });
    assert.deepEqual(steps.resubscribed, { requests: 2, handshakes: 3 });
    assert.deepEqual(steps['event-delivered'], { delivered: true });
    assert.deepEqual(steps['dead-relay'], { retriedAtLeast3Times: true });
  });
});
