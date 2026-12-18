// The only way out of a Gradle or Maven build (rebuild-gradle.mjs): an HTTP proxy in a container of its own that
// sits on the build's internal network and on the default one. The build container is on the internal network
// only, so whatever the repository's code does, this is all it can reach. It opens a tunnel (CONNECT) to port 443
// of a host on the list below and to nothing else: no plain HTTP, no other port, no address written as a number.
// What it allows and refuses is printed one line per request: "== proxy allowed host" / "== proxy refused host:port".
const net = require("net");
const http = require("http");

// Maven repositories and the downloads of the build tools they serve. Exact names only.
const ALLOWED = new Set((process.env.ALLOWED_HOSTS || "").split(",").filter(Boolean));
const seen = new Map();
const say = (line) => { if (!seen.has(line)) { seen.set(line, 1); console.log(line); } };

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
    upstream = net.connect(443, host, () => {
      open = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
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
