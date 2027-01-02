// Run by test/fallback-ftbfs-jobs.test.mjs as `node fallback-ftbfs-jobs.mjs --debug`,
// so the jobs build in build_server_build_dir. Gives verifyAssetsFromRegistry
// one new file per app and the app's scripts, newest first, and prints, as
// JSON, how each script's run ended, what was published and which alerts were
// recorded.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { queue, verifyAssetsFromRegistry } from '../../verifications.mjs';
import { initDb } from '../../ddbbUtils.mjs';
import { connectNostr, getPool } from '../../../../src/nostr-client.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR } from '../../config/config.mjs';
import { assetRegistrationKind } from '../../nostr-constants.mjs';

const PREFIX = `test.fallback.${process.pid}`;
const db = initDb();
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

// Blossom stand-in: serves each file under its sha256 and takes every upload.
const blobs = new Map();
globalThis.fetch = async (url, options) => {
  if (options?.method === 'PUT') return new Response('{}', { status: 200 });
  const bytes = blobs.get(String(url).split('/').pop());
  return bytes ? new Response(bytes) : new Response(null, { status: 404 });
};

// Relay stand-in: answers from `events`, and notes what would be published. No
// relay is configured, so nothing leaves this process.
const events = [];
const published = [];
const tagOf = (event, name) => event.tags.find(tag => tag[0] === name)?.[1];
await connectNostr({ relayUrls: [], readRelayUrls: [], privateKey: '7a'.repeat(32) });
const matching = filter => events.filter(event =>
  (!filter.ids || filter.ids.includes(event.id)) && (!filter.kinds || filter.kinds.includes(event.kind)));
getPool().querySync = async (_urls, filter) => matching(filter);
getPool().subscribeEose = (_urls, filter, { onevent, onclose }) => {
  matching(filter).forEach(onevent);
  onclose(['closed automatically on eose']);
};
getPool().publish = (_urls, event) => {
  published.push(event);
  return [];
};

const NO_VERDICT = 'echo "no tag for this version"; exit 2';
const writes = verdict => `printf "verdict: ${verdict}\\n" > COMPARISON_RESULTS.yaml`;
// The scripts of each app, newest first.
const apps = {
  olderFtbfs: [NO_VERDICT, writes('ftbfs')],
  olderFtbfsThenReproducible: [NO_VERDICT, writes('ftbfs'), writes('reproducible')],
  olderNotReproducible: [NO_VERDICT, writes('not_reproducible')],
  newestFtbfs: [writes('ftbfs'), writes('reproducible')],
};

const verifications = new Map();
for (const [name, scripts] of Object.entries(apps)) {
  const appId = `${PREFIX}.${name}`;
  const file = `official file of ${name}`;
  blobs.set(sha256(file), Buffer.from(file));
  events.push({
    id: sha256(`asset ${name}`),
    pubkey: 'f'.repeat(64),
    kind: assetRegistrationKind,
    created_at: 1000,
    content: '',
    tags: [['client', 'WalletScrutiny.com'], ['i', appId], ['version', '2.0.0'], ['platform', 'android'], ['x', sha256(file)], ['file-name', 'app.apk']]
  });
  scripts.forEach((body, index) => {
    const script = {
      id: sha256(`script ${name} ${index}`),
      pubkey: 'f'.repeat(64),
      kind: 1063,
      created_at: 900 - index,
      content: Buffer.from(`#!/bin/sh\n${body}\n`).toString('base64'),
      tags: [['name', `${name.toLowerCase()}-v0.${9 - index}.0_build`], ['extension', 'sh']]
    };
    events.push(script);
    verifications.set(sha256(`verified file ${name} ${index}`), [{
      id: sha256(`verification ${name} ${index}`),
      pubkey: 'f'.repeat(64),
      created_at: 900 - index,
      content: '{}',
      tags: [['i', appId], ['version', `1.${9 - index}.0`], ['platform', 'android'], ['file-attachment', script.id]]
    }]);
  });
}

const settled = () => !db.prepare("SELECT 1 FROM verifications WHERE endResult = 'queued'").get();
async function round() {
  await verifyAssetsFromRegistry(verifications, {});
  // A given-up script queues the next one once its result is handled.
  for (let quiet = 0; quiet < 10;) {
    await queue.onIdle();
    await new Promise(resolve => setTimeout(resolve, 20));
    quiet = settled() ? quiet + 1 : 0;
  }
  // The next round finds the published results.
  for (const event of published) {
    verifications.set(tagOf(event, 'x'), [event]);
  }
  db.prepare("UPDATE verifications SET updatedAt = datetime('now', '-7 hours') WHERE endResult = 'no_verdict'").run();
}

const out = {};
try {
  // Three runs without a verdict give the newest script up; the fourth round
  // finds nothing left to build.
  for (let i = 0; i < 4; i++) {
    await round();
  }
  for (const [name, scripts] of Object.entries(apps)) {
    out[name] = {
      runs: scripts.map((_, index) => db.prepare('SELECT endResult FROM verifications WHERE buildScriptEventId = ? ORDER BY id').all(sha256(`script ${name} ${index}`)).map(row => row.endResult)),
      published: published.filter(event => tagOf(event, 'i') === `${PREFIX}.${name}`).map(event => tagOf(event, 'status')),
      alerts: ['failed_build_alerts', 'no_verdict_alerts'].flatMap(table => (
        db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)
          ? db.prepare(`SELECT * FROM ${table} WHERE appId = ?`).all(`${PREFIX}.${name}`).map(({ scripts: tried, reason }) => ({ table, scripts: tried, reason }))
          : []))
    };
  }
} finally {
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(PREFIX)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
