import { appLog } from './logger.mjs';

/**
 * True for the error nostr-tools rejects with when it sends on a relay
 * connection it has already marked closed. Matched by name: the class is not
 * part of the library's public exports.
 */
export function isSendOnClosedConnection(reason) {
  return reason instanceof Error && reason.name === 'SendingOnClosedConnection';
}

/**
 * Keeps one known nostr-tools fault from ending the process. A safety net: the
 * build server no longer uses `enableReconnect`, the one way known to raise it.
 *
 * With `enableReconnect`, nostr-tools 2.23.8 keeps a relay's subscriptions
 * while it reconnects. If a query then connects to that relay with a timeout
 * and the handshake finishes after the timeout, the library has dropped the
 * connection promise but not the socket; the late `onopen` re-sends every open
 * subscription through an async `send()` nobody awaits, and the rejection
 * (SendingOnClosedConnection) is unhandled. Node ends the process on an
 * unhandled rejection, which cuts off whatever the build server was doing.
 *
 * Only that error is ignored. Any other unhandled rejection is thrown again,
 * so the process still dies with the original error, as without this guard.
 *
 * `onIgnored(reason)` lets the caller repair what the lost message was for.
 * Returns a function that removes the guard.
 */
export function installClosedConnectionGuard({ proc = process, log = appLog, onIgnored } = {}) {
  const handler = (reason) => {
    if (!isSendOnClosedConnection(reason)) {
      throw reason;
    }
    log.warn(`Ignored a nostr-tools send on a closed relay connection: ${reason.message}`);
    try {
      onIgnored?.(reason);
    } catch (error) {
      log.error('Closed-connection guard: onIgnored handler failed:', error);
    }
  };
  proc.on('unhandledRejection', handler);
  return () => proc.off('unhandledRejection', handler);
}
