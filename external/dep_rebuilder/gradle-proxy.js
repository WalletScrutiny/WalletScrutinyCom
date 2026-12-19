// The only way out of a Gradle or Maven build (rebuild-gradle.mjs): an HTTP proxy in a container of its own that
// sits on the build's internal network and on the default one. The build container is on the internal network
// only, so whatever the repository's code does, this is all it can reach. It opens a tunnel (CONNECT) to port 443
// of a host on the list below and to nothing else: no plain HTTP, no other port, no address written as a number.
// Inside the tunnel, the TLS handshake has to name that same host (its server name, SNI): many hosts share the
// front ends of dl.google.com or jitpack.io, and the name in the handshake is what picks one of them.
// What it allows and refuses is printed one line per request: "== proxy allowed host" / "== proxy refused host:port".
//
// Maven Central (CACHED_HOSTS) is the exception: the proxy answers those requests itself, from files it keeps in
// CACHE_DIR, and asks Maven Central only for what it does not have. Maven Central blocks an address that downloads
// too much (HTTP 429, https://central.sonatype.org/faq/429-error/), and every build here starts with empty caches.
// For that the proxy is the TLS server of those hosts, under a certificate it makes when it starts: valid for
// these names only, no certificate authority, its key never leaves this process. The build is told to trust it
// (gradle-sandbox.sh). What is kept comes from Maven Central over TLS, checked as usual, under the address it was
// asked for; a build can ask for a file, it cannot put one there.
const net = require("net");
const http = require("http");
const https = require("https");
const tls = require("tls");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

// Maven repositories and the downloads of the build tools they serve. Exact names only.
const ALLOWED = new Set((process.env.ALLOWED_HOSTS || "").split(",").filter(Boolean));
// Hosts of the list that no longer exist (old builds still name them among their repositories): answered as "not found".
const GONE = new Set((process.env.GONE_HOSTS || "").split(",").filter(Boolean));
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

// ---- Maven Central, answered from the cache ----
const CACHED = new Set((process.env.CACHED_HOSTS || "").split(",").filter((h) => ALLOWED.has(h)));
const CACHE_DIR = process.env.CACHE_DIR || "";
const STATE_DIR = process.env.STATE_DIR || ""; // where ready.json and cache.json go, for rebuild-gradle.mjs
const HOUR = 3600 * 1000;
const NOT_FOUND_MS = 24 * HOUR; // how long "Maven Central does not have it" is believed
const CHANGING_MS = HOUR; // and a file that can change: maven-metadata.xml, a snapshot
const MAX_KEPT_BYTES = 1024 * 2 ** 20;
// What one build may do, whatever its code is: add this much to the cache (which is outside the disk limit of its
// steps), ask Maven Central this often, and have this many downloads going that nobody reads (after a HEAD).
const MAX_RUN_BYTES = Number(process.env.CACHE_RUN_BYTES || 8 * 2 ** 30);
const MAX_RUN_FILES = 200000;
const MAX_RUN_REQUESTS = Number(process.env.CENTRAL_RUN_REQUESTS || 20000);
const MAX_FETCHING = 4;
// To Maven Central: connections that are used again, and no more than this many at a time (the rest wait their turn).
const central = new https.Agent({ keepAlive: true, maxSockets: 16 });
let addedBytes = 0, addedFiles = 0, fetchingNow = 0;
const stats = { cache: 0, central: 0, tooMany: 0 };
let statsChanged = false;
const count = (k) => { stats[k]++; statsChanged = true; };
const writeState = (name, value) => {
  if (!STATE_DIR) return;
  try { fs.writeFileSync(path.join(STATE_DIR, `${name}.tmp`), JSON.stringify(value)); fs.renameSync(path.join(STATE_DIR, `${name}.tmp`), path.join(STATE_DIR, name)); } catch { /* the build goes on without it */ }
};

/** A key and a certificate of its own for `hosts`: these names, a server, three days. Not a certificate authority. */
function makeCertificate(hosts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-"));
  try {
    fs.writeFileSync(path.join(dir, "c.cnf"), `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=dep-rebuilder build proxy\n[ext]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=${hosts.map((h) => `DNS:${h}`).join(",")}\n`);
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "3", "-config", path.join(dir, "c.cnf"),
      "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")], { stdio: "ignore", timeout: 30000 });
    return { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem"), "utf8") };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
let secure = null, certificate = null;
if (CACHED.size && CACHE_DIR) {
  try {
    const made = makeCertificate([...CACHED]);
    secure = tls.createSecureContext({ key: made.key, cert: made.cert });
    certificate = made.cert;
    console.log(`== proxy cache: ${[...CACHED].join(", ")}`);
  } catch (e) {
    console.log(`== proxy cache off, no certificate: ${String(e.code || e.message).replace(/[^\w .:-]/g, "?").slice(0, 80)}`);
  }
}

// Where a file is kept: by the host and the address exactly as it was asked for.
const kept = (host, url) => {
  const key = crypto.createHash("sha256").update(url).digest("hex");
  return path.join(CACHE_DIR, host, key.slice(0, 2), key);
};
const fileOf = (file) => { try { const st = fs.statSync(file); return st.isFile() ? st : null; } catch { return null; } };

/**
 * One request to a cached host. GET and HEAD only. A file Maven Central gave once is answered from the cache from
 * then on (a released file never changes there), "not found" for a day, maven-metadata.xml and snapshots (found or
 * not) for an hour. Whatever the cache answers looks the same as the first answer did: status, length, nothing else.
 * Any other answer of Maven Central (429 among them) goes to the build as it is and is not kept; nor is an answer
 * without a length (a directory listing), which could not be told from one cut short. A HEAD for a file that is
 * not kept yet fetches the file too (Gradle asks that way about a file it has from another repository, in every
 * build again): the build gets the answer at once, the file is kept for the next one.
 */
function answer(req, res) {
  const host = String(req.headers.host || "").toLowerCase().replace(/:443$/, "");
  const url = String(req.url);
  if (!CACHED.has(host) || !/^\/[\x21-\x7e]{0,2000}$/.test(url)) { res.writeHead(403); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
  const head = req.method === "HEAD";
  const keep = !url.includes("?");
  const changing = /\/maven-metadata\.xml[^/]*$|-SNAPSHOT/.test(url);
  const file = kept(host, url);
  if (keep) {
    // (opened first, then looked at: the file may get another one's name, or go, at any moment)
    let fd = null, have = null;
    try { fd = fs.openSync(file, "r"); have = fs.fstatSync(fd); } catch { have = null; }
    if (have && have.isFile() && (!changing || Date.now() - have.mtimeMs < CHANGING_MS)) {
      count("cache");
      try { fs.futimesSync(fd, new Date(), have.mtime); } catch { /* read now: what the cleanup goes by */ }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": have.size });
      if (head) { fs.closeSync(fd); res.end(); return; }
      const body = fs.createReadStream(file, { fd });
      body.on("error", () => res.destroy());
      res.on("close", () => body.destroy());
      body.pipe(res);
      return;
    }
    if (fd !== null) fs.closeSync(fd);
    const none = fileOf(`${file}.404`);
    if (none && Date.now() - none.mtimeMs < (changing ? CHANGING_MS : NOT_FOUND_MS)) { count("cache"); res.writeHead(404, { "content-length": 0 }); res.end(); return; }
  }
  if (stats.central >= MAX_RUN_REQUESTS) {
    say(`== proxy cache: over the limit of ${MAX_RUN_REQUESTS} requests to Maven Central in one build`);
    res.writeHead(503); res.end();
    return;
  }
  let up = null, over = false, fetching = false; // fetching: for the cache alone, the build has its answer
  res.on("close", () => { over = true; if (up && !fetching) up.destroy(); });
  const attempt = (left) => {
    count("central");
    up = https.request({ agent: central, host, port: UPSTREAM_PORT, servername: host, path: url, method: keep ? "GET" : req.method, timeout: 120000,
      headers: { "user-agent": String(req.headers["user-agent"] || "walletscrutiny-dep-rebuilder").replace(/[^\x20-\x7e]/g, "?").slice(0, 200), accept: "*/*" } }, (r) => {
      const status = r.statusCode;
      if (status === 200 && keep) {
        const want = /^\d{1,15}$/.test(r.headers["content-length"] || "") ? Number(r.headers["content-length"]) : null;
        res.writeHead(200, { "content-type": "application/octet-stream", ...(want === null ? {} : { "content-length": want }) });
        const plain = () => { if (head) { res.end(); up.destroy(); } else { r.on("error", () => res.destroy()); r.pipe(res); } };
        if (want === null || want > MAX_KEPT_BYTES || addedBytes + want > MAX_RUN_BYTES || addedFiles >= MAX_RUN_FILES || (head && fetchingNow >= MAX_FETCHING)) { plain(); return; }
        // To the build and to a file of this request at once. The file gets its name when every byte Maven Central
        // announced has arrived and is written; a write that fails, at its very end too, leaves nothing.
        const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
        let out = null;
        try { fs.mkdirSync(path.dirname(file), { recursive: true }); out = fs.createWriteStream(tmp, { mode: 0o644 }); } catch { out = null; }
        if (!out) { plain(); return; }
        addedBytes += want; addedFiles++;
        let got = 0, bad = false;
        const giveUp = () => {
          if (bad) return;
          bad = true;
          r.unpipe(out); out.destroy();
          fs.rm(tmp, { force: true }, () => {});
          if (fetching) up.destroy();
        };
        out.on("error", giveUp);
        out.on("finish", () => {
          if (bad || !r.complete || got !== want) { fs.rm(tmp, { force: true }, () => {}); return; }
          fs.stat(tmp, (e, st) => { if (e || st.size !== want) fs.rm(tmp, { force: true }, () => {}); else fs.rename(tmp, file, () => {}); });
        });
        r.on("data", (d) => { got += d.length; });
        r.on("error", () => { giveUp(); res.destroy(); });
        r.on("aborted", giveUp);
        r.pipe(out);
        if (head) {
          fetching = true; fetchingNow++;
          out.on("close", () => { fetchingNow--; });
          res.end();
          return;
        }
        res.on("close", () => { if (!r.complete) giveUp(); });
        r.pipe(res);
        return;
      }
      if (status === 404) {
        if (keep && addedFiles < MAX_RUN_FILES) {
          try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.404`, ""); addedFiles++; } catch { /* asked again next time */ }
        }
        r.resume(); res.writeHead(404, { "content-length": 0 }); res.end();
        return;
      }
      if (status === 429) { count("tooMany"); say(`== proxy cache: ${host} answered 429 (too many requests)`); }
      const pass = {};
      for (const h of ["content-type", "content-length", "location", "retry-after"]) if (r.headers[h] !== undefined) pass[h] = r.headers[h];
      res.writeHead(status, pass);
      if (head) { r.resume(); res.end(); } else { r.on("error", () => res.destroy()); r.pipe(res); }
    });
    up.on("timeout", () => up.destroy(new Error("ETIMEDOUT")));
    up.on("error", (e) => {
      if (over) return;
      if (res.headersSent) { res.destroy(); return; }
      if (left > 0) { setTimeout(() => { if (!over) attempt(left - 1); }, 1000); return; }
      say(`== proxy cache: could not reach ${host}: ${String(e.code || e.message).replace(/[^\w.:-]/g, "?").slice(0, 60)}`);
      res.writeHead(502); res.end();
    });
    up.end();
  };
  attempt(2);
}
const inner = http.createServer(answer);
inner.keepAliveTimeout = 120000;
inner.on("clientError", (e, socket) => socket.destroy());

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
  if (GONE.has(host)) {
    // Gradle then asks the next repository, as it does when a repository does not have a file, and as it does
    // without a proxy when a name does not resolve. Any other answer here (a 502) ends the build.
    say(`== proxy answered "not found" for ${host}, a host that no longer exists`);
    client.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return;
  }
  say(`== proxy allowed ${host}`);
  if (secure && CACHED.has(host)) {
    // The proxy is the server here: TLS under its own certificate, then plain requests (answer).
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) client.unshift(head);
    const t = new tls.TLSSocket(client, { isServer: true, secureContext: secure, ALPNProtocols: ["http/1.1"] });
    t.on("error", () => client.destroy());
    client.on("error", () => t.destroy());
    inner.emit("connection", t);
    return;
  }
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
setInterval(() => { if (statsChanged) { statsChanged = false; writeState("cache.json", stats); } }, 1000);
server.listen(3128, "0.0.0.0", () => {
  writeState("ready.json", { certificate }); // (rebuild-gradle.mjs waits for it, and hands the certificate to the build)
  console.log("== proxy listening");
});
