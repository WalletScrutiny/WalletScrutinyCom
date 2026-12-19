// The only way out of a Gradle or Maven build (rebuild-gradle.mjs): an HTTP proxy in a container of its own that
// sits on the build's internal network and on the default one. The build container is on the internal network
// only, so whatever the repository's code does, this is all it can reach. It opens a tunnel (CONNECT) to port 443
// of a host on the list below and to nothing else: no plain HTTP, no other port, no address written as a number.
// Inside the tunnel, the TLS handshake has to name that same host (its server name, SNI): many hosts share the
// front ends of dl.google.com or jitpack.io, and the name in the handshake is what picks one of them.
// What it allows and refuses is printed one line per request: "== proxy allowed host" / "== proxy refused host:port".
const net = require("net");
const http = require("http");

// Maven repositories and the downloads of the build tools they serve. Exact names only.
const ALLOWED = new Set((process.env.ALLOWED_HOSTS || "").split(",").filter(Boolean));
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT || 443); // (another only in the tests)
const seen = new Map();
const say = (line) => { if (!seen.has(line)) { seen.set(line, 1); console.log(line); } };

/**
 * The server name of a TLS ClientHello that `buf` begins with: the name (lower case), null when the hello names
 * none, or undefined while `buf` holds less than the first record. Throws for anything that is not a ClientHello
 * in one record (Java's and curl's are a few KB; a record holds 16 KB).
 */
function serverName(buf) {
  if (buf.length < 5) return undefined;
  if (buf[0] !== 0x16 || buf[1] !== 3) throw new Error("no TLS handshake");
  const end = 5 + buf.readUInt16BE(3);
  if (buf.length < end) return undefined;
  let i = 5;
  const need = (n) => { if (i + n > end) throw new Error("a ClientHello cut short"); };
  need(4);
  if (buf[i] !== 1) throw new Error("no ClientHello");
  if (i + 4 + buf.readUIntBE(i + 1, 3) > end) throw new Error("a ClientHello in more than one record");
  i += 4 + 2 + 32; need(1); i += 1 + buf[i]; // version, random, session id
  need(2); i += 2 + buf.readUInt16BE(i); // cipher suites
  need(1); i += 1 + buf[i]; // compression
  if (i === end) return null;
  need(2); const extEnd = i + 2 + buf.readUInt16BE(i); i += 2;
  if (extEnd > end) throw new Error("a ClientHello cut short");
  while (i + 4 <= extEnd) {
    const type = buf.readUInt16BE(i), len = buf.readUInt16BE(i + 2); i += 4;
    if (i + len > extEnd) throw new Error("a ClientHello cut short");
    if (type === 0) { // server_name: list length, then entries of type (0 = host name), length, name
      let j = i + 2;
      while (j + 3 <= i + len) {
        const t = buf[j], l = buf.readUInt16BE(j + 1); j += 3;
        if (j + l > i + len) throw new Error("a ClientHello cut short");
        if (t === 0) return buf.toString("latin1", j, j + l).toLowerCase().replace(/\.$/, "");
        j += l;
      }
      return null;
    }
    i += len;
  }
  return null;
}

const server = http.createServer((req, res) => {
  say(`== proxy refused plain http ${String(req.headers.host || "").replace(/[^\w.:-]/g, "?").slice(0, 100)}`);
  res.writeHead(403); res.end();
});
server.on("connect", (req, client, head) => {
  const m = /^([a-z0-9.-]{1,253}):(\d{1,5})$/.exec(String(req.url).toLowerCase());
  const host = m && m[1], port = m && Number(m[2]);
  if (!m || port !== 443 || !ALLOWED.has(host)) {
    say(`== proxy refused ${String(req.url).replace(/[^\w.:-]/g, "?").slice(0, 100)}`);
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  say(`== proxy allowed ${host}`);
  // A host that cannot be reached is tried twice more; then the build gets a 502 and the log says why. (Closing
  // without an answer is what Gradle reports as "failed to respond", with no reason.)
  let upstream = null, open = false;
  client.on("error", () => { if (upstream) upstream.destroy(); });
  const attempt = (left) => {
    upstream = net.connect(UPSTREAM_PORT, host, () => {
      open = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      // Nothing goes on until the ClientHello is read and names the host of the CONNECT.
      let hello = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const check = () => {
        let name;
        try { name = serverName(hello); } catch (e) { name = e; }
        if (name === undefined) return false;
        client.removeListener("data", onData); clearTimeout(timer);
        if (name !== host) {
          say(`== proxy refused ${name instanceof Error ? name.message : name === null ? "a ClientHello without a server name" : `server name ${name.replace(/[^\w.-]/g, "?").slice(0, 100)}`} via ${host}`);
          upstream.destroy(); client.destroy();
          return true;
        }
        upstream.write(hello);
        upstream.pipe(client); client.pipe(upstream);
        return true;
      };
      const onData = (d) => { client.pause(); hello = Buffer.concat([hello, d]); if (!check()) client.resume(); };
      const timer = setTimeout(() => { client.removeListener("data", onData); upstream.destroy(); client.destroy(); }, 60000);
      if (!check()) client.on("data", onData);
    });
    upstream.on("error", (e) => {
      if (open) { client.destroy(); return; }
      if (left > 0 && !client.destroyed) { setTimeout(() => attempt(left - 1), 1000); return; }
      say(`== proxy could not reach ${host}: ${String(e.code || e.message).replace(/[^\w.:-]/g, "?").slice(0, 60)}`);
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    upstream.setTimeout(300000, () => { upstream.destroy(); client.destroy(); });
  };
  attempt(2);
});
server.on("clientError", (e, socket) => socket.destroy());
server.listen(3128, "0.0.0.0", () => console.log("== proxy listening"));
