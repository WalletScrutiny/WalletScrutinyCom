import { subscribeEvents, getRelayUrls } from '../../src/nostr-client.mjs';
import { assetRegistrationKind, assetBundleRegistrationKind } from './nostr-constants.mjs';
import { ASSET_WATCH_WATCHDOG_MINUTES, ASSET_WATCH_RETRY_SECONDS } from './config/config.mjs';
import { appLog } from './logger.mjs';
import { getFirstTagValue } from './utils.mjs';

export const WS_CLIENT_TAG = 'WalletScrutiny.com';

const watchedKinds = [assetRegistrationKind, assetBundleRegistrationKind];
// A subscription that closes after staying open this long was a working one.
const ASSET_WATCH_STABLE_SECONDS = 60;

/**
 * True for Asset Registry events written by WalletScrutiny.com. Relays only
 * index single-letter tags, so the `client` tag cannot go into the REQ filter
 * and is checked here, exactly like getAllAssetsForTheseAppIds() does.
 */
export function isWatchedAssetEvent(event) {
  if (!event || !watchedKinds.includes(event.kind) || !Array.isArray(event.tags)) {
    return false;
  }
  return getFirstTagValue(event, 'client') === WS_CLIENT_TAG;
}

/**
 * Debounced wake request: the first `request()` arms a timer, further requests
 * within the window are coalesced, `onWake` fires once when it elapses.
 * `reset()` drops the pending wake (used at the start of every cycle).
 */
export function createWakeDebounce({
  delayMs,
  onWake,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let requested = false;
  let timer = null;

  return {
    request() {
      requested = true;
      if (timer) {
        return;
      }
      timer = setTimeoutFn(() => {
        timer = null;
        if (requested) {
          onWake();
        }
      }, delayMs);
      timer?.unref?.();
    },
    reset() {
      requested = false;
      if (timer) {
        clearTimeoutFn(timer);
        timer = null;
      }
    },
    get requested() {
      return requested;
    },
    get pending() {
      return timer !== null;
    },
  };
}

/**
 * Keeps a live subscription on the Asset Registry kinds and calls
 * `onNewAsset(event)` for every WalletScrutiny registration that arrives.
 *
 * The subscription is a latency optimisation only: the periodic scan in
 * mainProcess stays the source of truth, so a wedged subscription costs at
 * most one scan interval.
 *
 * Reconnecting is done here, not by nostr-tools (its `enableReconnect` ended
 * the process once, see closed-connection-guard.mjs). Each relay has its own
 * subscription, so its end is seen per relay:
 *   - When a relay's subscription closes (the connection failed or dropped,
 *     a ping found the socket dead, the relay closed it), it is opened again
 *     after a pause that grows with every failure in a row
 *     (`ASSET_WATCH_RETRY_SECONDS`). Opening connects to the relay if needed.
 *   - A close is the only thing a relay reports. For a fault that comes
 *     without one, requestReopen() makes the next watchdog check open every
 *     subscription again (at most once per check, so a fault that repeats
 *     cannot turn into a loop).
 *
 * Dependencies are injectable for tests.
 */
export function createAssetWatcher({
  onNewAsset,
  subscribe = subscribeEvents,
  relayUrls = getRelayUrls,
  watchdogMs = ASSET_WATCH_WATCHDOG_MINUTES * 60 * 1000,
  retryDelaysMs = ASSET_WATCH_RETRY_SECONDS.map(seconds => seconds * 1000),
  now = () => Math.floor(Date.now() / 1000),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = appLog,
} = {}) {
  if (typeof onNewAsset !== 'function') {
    throw new Error('createAssetWatcher requires an onNewAsset callback');
  }

  // Inclusive lower bound for (re)subscriptions. Starting slightly in the past
  // covers events published while the process was starting up; duplicates are
  // harmless because the scan deduplicates against the database.
  let since = now() - 60;
  let watchdog = null;
  let stopped = false;
  let reopenCount = 0;
  // Set by requestReopen(): the next watchdog check re-opens every subscription.
  let reopenRequest = null;
  // Re-subscribing from an inclusive `since` re-delivers the last event seen,
  // and several relays deliver the same event; neither must wake the loop twice.
  const seenIds = new Set();
  const MAX_SEEN_IDS = 1000;
  const relays = new Map(relayUrls().map(url => [url, {
    url,
    subscription: null,
    openedAt: 0,
    failures: 0,
    retryTimer: null,
  }]));

  function closeQuietly(relay) {
    const previous = relay.subscription;
    relay.subscription = null;
    if (!previous) {
      return;
    }
    try {
      // pool.subscribe() closes asynchronously: catch a rejection too.
      Promise.resolve(previous.close()).catch((error) => {
        log.warn(`Asset watch: error closing the subscription on ${relay.url}:`, error);
      });
    } catch (error) {
      log.warn(`Asset watch: error closing the subscription on ${relay.url}:`, error);
    }
  }

  function cancelRetry(relay) {
    if (relay.retryTimer) {
      clearTimeoutFn(relay.retryTimer);
      relay.retryTimer = null;
    }
  }

  function scheduleRetry(relay, why) {
    if (stopped || relay.retryTimer) {
      return;
    }
    // A subscription that stayed open for a while was a working one: start
    // over with the shortest pause.
    if (relay.openedAt && now() - relay.openedAt >= ASSET_WATCH_STABLE_SECONDS) {
      relay.failures = 0;
    }
    const delayMs = retryDelaysMs[Math.min(relay.failures, retryDelaysMs.length - 1)];
    relay.failures++;
    log.warn(`Asset watch: subscription on ${relay.url} closed (${why}); opening it again in ${Math.round(delayMs / 1000)} s.`);
    relay.retryTimer = setTimeoutFn(() => {
      relay.retryTimer = null;
      reopenCount++;
      open(relay, `retry #${relay.failures}`);
    }, delayMs);
    relay.retryTimer?.unref?.();
  }

  function open(relay, reason) {
    if (stopped) {
      return;
    }
    cancelRetry(relay);
    closeQuietly(relay);
    relay.openedAt = now();
    try {
      const current = subscribe({ kinds: watchedKinds, since }, {
        relayUrls: [relay.url],
        onevent: handleEvent,
        onclose: (reasons) => {
          // Closes we caused (replace or stop) are not failures.
          if (stopped || relay.subscription !== current) {
            return;
          }
          relay.subscription = null;
          // nostr-tools >= 2.24 passes { url, reason } objects, older versions plain strings.
          scheduleRetry(relay, [].concat(reasons).map(r => r?.reason ?? r).join(', '));
        },
      });
      relay.subscription = current;
      log.info(`Asset watch: opening the subscription on ${relay.url} (${reason}), since=${since}`);
    } catch (error) {
      log.error(`Asset watch: failed to open the subscription on ${relay.url}:`, error);
      scheduleRetry(relay, error?.message ?? String(error));
    }
  }

  function handleEvent(event) {
    if (!isWatchedAssetEvent(event)) {
      return;
    }
    if (Number.isFinite(event.created_at) && event.created_at > since) {
      since = event.created_at;
    }
    if (seenIds.has(event.id)) {
      return;
    }
    seenIds.add(event.id);
    if (seenIds.size > MAX_SEEN_IDS) {
      seenIds.delete(seenIds.values().next().value);
    }
    log.info(`Asset watch: new asset ${event.id} (kind ${event.kind}, ${getFirstTagValue(event, 'i')})`);
    try {
      onNewAsset(event);
    } catch (error) {
      log.error('Asset watch: onNewAsset handler failed:', error);
    }
  }

  function check() {
    if (stopped) {
      return;
    }
    if (!reopenRequest) {
      return;
    }
    const why = reopenRequest;
    reopenRequest = null;
    for (const relay of relays.values()) {
      reopenCount++;
      log.warn(`Asset watch: watchdog re-opening the subscription on ${relay.url} (${why})`);
      open(relay, `watchdog #${reopenCount}`);
    }
  }

  for (const relay of relays.values()) {
    open(relay, 'startup');
  }
  if (watchdogMs > 0) {
    watchdog = setInterval(check, watchdogMs);
    watchdog.unref?.();
  }

  return {
    check,
    /**
     * Makes the next watchdog check re-open every subscription. For faults no
     * close reports, such as a subscription request that was never sent.
     */
    requestReopen(why = 'requested') {
      reopenRequest = why;
    },
    stop() {
      stopped = true;
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      for (const relay of relays.values()) {
        cancelRetry(relay);
        closeQuietly(relay);
      }
    },
    get since() {
      return since;
    },
    get reopenCount() {
      return reopenCount;
    },
  };
}
