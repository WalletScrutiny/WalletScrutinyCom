// Run by test/shared-main-file-jobs.test.mjs as `node shared-main-file-jobs.mjs --debug`,
// so the jobs build in build_server_build_dir. Queues two file sets of one
// release that share their main file, as two Play split sets share base.apk,
// and prints, as JSON, the verdict each result step read.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { addJobToQueue, queue, readComparisonResults } from '../../verifications.mjs';
import { initDb } from '../../ddbbUtils.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR } from '../../config/config.mjs';
import { assetBundleRegistrationKind } from '../../nostr-constants.mjs';

const APP_ID = `test.sharedmain.${process.pid}`;
const db = initDb();

// Blossom stand-in: serves each blob under its sha256.
const blobs = new Map();
function blob(text) {
  const bytes = Buffer.from(text);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  blobs.set(hash, bytes);
  return hash;
}
globalThis.fetch = async url => {
  const bytes = blobs.get(String(url).split('/').pop());
  return bytes ? new Response(bytes) : new Response(null, { status: 404 });
};

const baseHash = blob('base');
const sets = { en: blob('split en'), xxhdpi: blob('split xxhdpi') };

const published = {};
function job(name) {
  const asset = {
    id: `asset-${name}`,
    kind: assetBundleRegistrationKind,
    tags: [['x', baseHash, 'base.apk'], ['x', sets[name], `split_${name}.apk`]],
  };
  // Each set's script writes its own verdict; the first one takes longer, as
  // builds of different sets do.
  const verdict = name === 'en' ? 'reproducible' : 'not_reproducible';
  const body = `${name === 'en' ? 'sleep 1; ' : ''}printf "verdict: ${verdict}\\n" > COMPARISON_RESULTS.yaml`;
  return {
    verification: { id: 'verif-1', pubkey: 'f'.repeat(64), tags: [] },
    appId: APP_ID,
    platform: 'linux',
    newWalletVersion: '1.0.0',
    architecture: 'x86_64',
    type: 'release',
    fileEventIdsForSHFiles: ['script'],
    fileHash: baseHash,
    assetHashes: [baseHash, sets[name]],
    assetKey: crypto.createHash('sha256').update([baseHash, sets[name]].sort().join(',')).digest('hex'),
    jobType: 'asset',
    asset,
    buildShFileEvent: { id: `script-${name}`, content: Buffer.from(`#!/bin/sh\n${body}\n`).toString('base64') },
    downloadedFileName: 'base.apk',
    githubToken: null,
    publishResult: async (result, _verification, version, appId, _platform, arch, type) => {
      published[name] = readComparisonResults(result.buildDirForThisVerification, arch, appId, version, type)?.verdict ?? null;
    },
  };
}

const out = {};
try {
  await addJobToQueue(job('en'));
  await addJobToQueue(job('xxhdpi'));
  await queue.onIdle();
  for (let i = 0; i < 100 && Object.keys(published).length < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  out.published = published;
  out.rows = db.prepare('SELECT endResult FROM verifications ORDER BY id').all().map(row => row.endResult);
} finally {
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(APP_ID)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
