// Child process for closed-connection-guard.test.mjs: replays, against a local
// fake relay and the real nostr-tools pool, the sequence that ended the build
// server (a relay handshake that finishes after the connect timeout while the
// library is in its reconnect cycle). Runs in its own process because without
// the guard the sequence kills it. Pass --no-guard to see that.
import http from 'node:http';
import crypto from 'node:crypto';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { connectNostr, getPool, getRelayConnectionStatus } from '../../../../src/nostr-client.mjs';
import { createAssetWatcher, WS_CLIENT_TAG } from '../../asset-watch.mjs';
import { installClosedConnectionGuard } from '../../closed-connection-guard.mjs';
import { assetBundleRegistrationKind } from '../../nostr-constants.mjs';

const useGuard = !process.argv.includes('--no-guard');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = (step, data = {}) => console.log(JSON.stringify({ step, ...data }));

// --- Fake relay: answers the WebSocket handshake after `handshakeDelayMs`,
// records REQ frames and can push an EVENT to the newest subscription.
let handshakeDelayMs = 0;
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
  }, handshakeDelayMs);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `ws://127.0.0.1:${server.address().port}`;

// --- Build server side: the same pool options, watcher and guard as index.mjs.
const warnings = [];
const log = { info() {}, debug() {}, warn: (...args) => warnings.push(args.join(' ')), error: (...args) => warnings.push(args.join(' ')) };
const received = [];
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
await sleep(200);
const watchedRequests = () => requests.filter(r => r.filter.kinds?.includes(assetBundleRegistrationKind));
report('subscribed', { requests: watchedRequests().length });

// 1. The relay drops the connection: nostr-tools keeps the subscription and
//    schedules a reconnect.
for (const socket of sockets) {
  socket.destroy();
}
sockets.clear();
await sleep(200);

// 2. The relay is slow now. A query connects with a timeout shorter than the
//    handshake (pool.subscribe/querySync do this through ensureRelay).
handshakeDelayMs = 500;
const timedOut = await getPool().ensureRelay(url, { connectionTimeout: 150 }).then(() => false, () => true);
report('connect-timeout', { timedOut });

// 3. The handshake completes late. Without the guard the process dies here.
await sleep(700);
report('survived-late-open', { ignored: warnings.filter(w => w.includes('Ignored a nostr-tools send')).length });

// 4. The relay is fast again and a later query reconnects, so every relay
//    looks connected: only the guard's reopen request tells the watchdog that
//    the subscription was never sent.
handshakeDelayMs = 0;
await getPool().ensureRelay(url, { connectionTimeout: 2000 });
report('reconnected', { allConnected: getRelayConnectionStatus().every(s => s.connected) });

// 5. The next watchdog check re-opens the subscription, and a registration
//    sent by the relay reaches the watcher again.
const before = watchedRequests().length;
watcher.check();
await sleep(300);
const reopened = watchedRequests().slice(before);
report('reopened', { newRequests: reopened.length, reopenCount: watcher.reopenCount });

const event = finalizeEvent({
  kind: assetBundleRegistrationKind,
  created_at: Math.floor(Date.now() / 1000),
  tags: [['i', 'com.example.wallet'], ['client', WS_CLIENT_TAG]],
  content: '',
}, generateSecretKey());
const target = reopened.at(-1);
target?.socket.write(serverTextFrame(JSON.stringify(['EVENT', target.subId, event])));
await sleep(300);
report('event-delivered', { delivered: received.includes(event.id) });

// 6. Closing the old subscription fails once more on the abandoned connection,
//    which asks for one more re-open. After that the watchdog stays quiet.
const counts = [];
for (let i = 0; i < 3; i++) {
  watcher.check();
  await sleep(300);
  counts.push(watcher.reopenCount);
}
report('settled', { reopenCounts: counts });

process.exit(received.includes(event.id) ? 0 : 2);
