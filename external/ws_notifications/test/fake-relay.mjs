// A local Nostr relay for publish tests, on 127.0.0.1 only: no test reaches a
// real relay. It answers EVENT with OK (true, or false with `reason`) and REQ
// with EOSE. `unreachableRelayUrl()` gives a port nothing listens on, where
// nostr-tools fails to connect at once. A copy of
// external/source_analysis/test/fixtures/fake-relay.mjs, as this folder is
// tested and deployed alone.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    let length = buffer[offset + 1] & 0x7f;
    let header = 2;
    if (length === 126) { length = buffer.readUInt16BE(offset + 2); header = 4; }
    else if (length === 127) { length = Number(buffer.readBigUInt64BE(offset + 2)); header = 10; }
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    const start = offset + header + (masked ? 4 : 0);
    if (start + length > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(start, start + length));
    if (masked) {
      const mask = buffer.subarray(offset + header, offset + header + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ opcode, payload });
    offset = start + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text);
  let header;
  if (payload.length < 126) header = Buffer.from([0x80 | opcode, payload.length]);
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([header, payload]);
}

/**
 * @param {{ accept?: boolean, reason?: string }} [options]
 * @returns {Promise<{ url: string, events: object[], close: () => Promise<void> }>}
 */
export async function startFakeRelay({ accept = true, reason = 'blocked: test relay refuses' } = {}) {
  const events = [];
  const sockets = new Set();
  const server = http.createServer((_, res) => { res.writeHead(426); res.end(); });
  server.on('upgrade', (req, socket) => {
    const acceptKey = crypto.createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const { frames, rest } = decodeFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const { opcode, payload } of frames) {
        if (opcode === 0x8) { socket.end(encodeFrame('', 0x8)); continue; }
        if (opcode === 0x9) { socket.write(encodeFrame(payload.toString(), 0xa)); continue; }
        if (opcode !== 0x1) continue;
        const msg = JSON.parse(payload.toString());
        if (msg[0] === 'EVENT') {
          if (accept) events.push(msg[1]);
          socket.write(encodeFrame(JSON.stringify(['OK', msg[1].id, accept, accept ? '' : reason])));
        } else if (msg[0] === 'REQ') {
          socket.write(encodeFrame(JSON.stringify(['EOSE', msg[1]])));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}/`,
    events,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A relay URL on a local port nothing listens on: the connection is refused at once. */
export async function unreachableRelayUrl() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => srv.once('listening', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return `ws://127.0.0.1:${port}/`;
}
