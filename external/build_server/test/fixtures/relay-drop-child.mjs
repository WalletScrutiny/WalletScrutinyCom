// Child process for the relay-drop tests: a local fake relay and the real
// nostr-tools pool replay the sequence that ended the build server on
// 2026-12-05. A relay drops, and the next connection to it finishes its
// handshake only after a query's connect timeout.
//
//   (no flag)            The build server's setup: no library reconnect, the
//                        asset watcher re-opens its subscriptions itself. No
//                        guard is installed, so any unhandled rejection ends
//                        this process and fails the test. A second relay that
//                        refuses every connection is retried all along.
//   --library-reconnect  nostr-tools' enableReconnect, which the build server
//                        no longer uses, to raise the real
//                        SendingOnClosedConnection for the guard. Add
//                        --no-guard to see the process die.
import http from 'node:http';
import crypto from 'node:crypto';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { connectNostr, getPool, getRelayConnectionStatus } from '../../../../src/nostr-client.mjs';
import { createAssetWatcher, WS_CLIENT_TAG } from '../../asset-watch.mjs';
import { installClosedConnectionGuard } from '../../closed-connection-guard.mjs';
import { assetBundleRegistrationKind } from '../../nostr-constants.mjs';
import { NOSTR_POOL_OPTIONS } from '../../nostr-utils.mjs';

const libraryReconnect = process.argv.includes('--library-reconnect');
const useGuard = libraryReconnect && !process.argv.includes('--no-guard');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = (step, data = {}) => console.log(JSON.stringify({ step, ...data }));
async function until(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await sleep(20);
  }
  return condition();
}

// --- Fake relay: answers the WebSocket handshake after `handshakeDelayMs`,
// records REQ frames and can push an EVENT to the newest subscription.
let handshakeDelayMs = 0;
let handshakes = 0;
const sockets = new Set();
const requests = [];

function decodeClientTextFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 6 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    let length = buffer[offset + 1] & 0x7f;
    let header = 2;
    if (length === 126) {
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    }
    const mask = buffer.subarray(offset + header, offset + header + 4);
    const start = offset + header + 4;
    if (start + length > buffer.length) {
      break;
    }
    if (opcode === 1) {
      const payload = Buffer.from(buffer.subarray(start, start + length));
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i % 4];
      }
      messages.push(payload.toString('utf8'));
    }
    offset = start + length;
  }
  return messages;
}

function serverTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

const server = http.createServer();
server.on('upgrade', (req, socket) => {
  const accept = crypto.createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    for (const text of decodeClientTextFrames(chunk)) {
      const message = JSON.parse(text);
      if (message[0] === 'REQ') {
        requests.push({ socket, subId: message[1], filter: message[2] });
      }
    }
  });
  setTimeout(() => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    handshakes++;
  }, handshakeDelayMs);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `ws://127.0.0.1:${server.address().port}`;

// A port nothing listens on: every connection to it is refused.
const refused = http.createServer();
await new Promise(resolve => refused.listen(0, '127.0.0.1', resolve));
const deadUrl = `ws://127.0.0.1:${refused.address().port}`;
await new Promise(resolve => refused.close(resolve));

const lines = [];
const record = (...args) => lines.push(args.join(' '));
const log = { info() {}, debug() {}, warn: record, error: record };
const received = [];
const watchedRequests = () => requests.filter(r => r.filter.kinds?.includes(assetBundleRegistrationKind));
const dropConnections = () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
};
/** A query whose connect timeout is shorter than the relay's handshake. */
const queryTimesOut = () => getPool().ensureRelay(url, { connectionTimeout: 150 }).then(() => false, () => true);
async function deliverRegistration(request) {
  const event = finalizeEvent({
    kind: assetBundleRegistrationKind,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['i', 'com.example.wallet'], ['client', WS_CLIENT_TAG]],
    content: '',
  }, generateSecretKey());
  request?.socket.write(serverTextFrame(JSON.stringify(['EVENT', request.subId, event])));
  return until(() => received.includes(event.id), 2000);
}

if (!libraryReconnect) {
  // --- The build server's setup: its pool options and its watcher.
  await connectNostr({
    relayUrls: [url, deadUrl],
    connectTimeoutMs: 2000,
    poolOptions: NOSTR_POOL_OPTIONS,
  });
  const watcher = createAssetWatcher({
    onNewAsset: event => received.push(event.id),
    watchdogMs: 0,
    retryDelaysMs: [400],
    log,
  });
  await until(() => watchedRequests().length === 1);
  report('subscribed', { requests: watchedRequests().length });

  // 1. The relay becomes slow and drops the connection. A query is the first
  //    to connect again and gives up before the handshake is done.
  handshakeDelayMs = 500;
  dropConnections();
  await sleep(50);
  report('connect-timeout', { timedOut: await queryTimesOut() });

  // 2. The handshake of that abandoned connection completes late, and the
  //    watcher's own retry opens the subscription again.
  await until(() => watchedRequests().length === 2);
  // Three handshakes: the first connection, the abandoned one, the retry.
  await until(() => handshakes === 3);
  report('resubscribed', { requests: watchedRequests().length, handshakes });
  report('event-delivered', { delivered: await deliverRegistration(watchedRequests().at(-1)) });

  // 3. The relay that refuses connections was retried the whole time.
  const deadRetries = () => lines.filter(line => line.includes(`subscription on ${deadUrl} closed`)).length;
  await until(() => deadRetries() >= 3);
  report('dead-relay', { retriedAtLeast3Times: deadRetries() >= 3 });

  watcher.stop();
  process.exit(received.length === 1 ? 0 : 2);
}

// --- nostr-tools' own reconnect, to raise the real error for the guard.
let watcher = null;
if (useGuard) {
  installClosedConnectionGuard({
    log,
    onIgnored: () => watcher?.requestReopen('a send on a closed relay connection was ignored'),
  });
}
await connectNostr({
  relayUrls: [url],
  connectTimeoutMs: 2000,
  poolOptions: { enablePing: true, enableReconnect: true },
});
watcher = createAssetWatcher({ onNewAsset: event => received.push(event.id), watchdogMs: 0, log });
await until(() => watchedRequests().length === 1);
report('subscribed', { requests: watchedRequests().length });

// 1. The relay drops the connection: nostr-tools keeps the subscription and
//    schedules a reconnect.
dropConnections();
await sleep(200);

// 2. The relay is slow now and a query gives up before the handshake is done.
handshakeDelayMs = 500;
report('connect-timeout', { timedOut: await queryTimesOut() });

// 3. The handshake completes late. Without the guard the process dies here.
await sleep(700);
report('survived-late-open', { ignored: lines.filter(line => line.includes('Ignored a nostr-tools send')).length });

// 4. The relay is fast again and a later query reconnects, so the relay looks
//    connected although the subscription was never sent on it.
handshakeDelayMs = 0;
await getPool().ensureRelay(url, { connectionTimeout: 2000 });
report('reconnected', { allConnected: getRelayConnectionStatus().every(s => s.connected) });

// 5. The guard asked for a re-open: the next watchdog check sends the
//    subscription, and a registration reaches the watcher again.
const before = watchedRequests().length;
watcher.check();
await until(() => watchedRequests().length > before, 2000);
const reopened = watchedRequests().slice(before);
report('reopened', { newRequests: reopened.length, reopenCount: watcher.reopenCount });
report('event-delivered', { delivered: await deliverRegistration(reopened.at(-1)) });

// 6. Closing the old subscription fails once more on the abandoned connection,
//    which asks for one more re-open. After that the watchdog stays quiet.
const counts = [];
for (let i = 0; i < 3; i++) {
  watcher.check();
  await sleep(300);
  counts.push(watcher.reopenCount);
}
report('settled', { reopenCounts: counts });

process.exit(received.length === 1 ? 0 : 2);
