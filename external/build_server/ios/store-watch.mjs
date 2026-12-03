// ABS's side of the store watch: runs store-watch/ios_store_watch.py, which
// asks the App Store for the current version of each app and downloads the
// ones not on disk yet with ipatool, and reads back what it stored.

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { compareVersions } from '../utils.mjs';

const WATCH_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'store-watch', 'ios_store_watch.py');

// App Store bundle ids: letters, digits, dots and hyphens. An id is used as a
// folder name, so anything else is refused, not cleaned.
export const isBundleId = value => /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/.test(value ?? '') && !value.includes('..');

/**
 * Check the App Store for these apps and download every version that is not
 * in storeDir yet. Resolves to { ok, output }: ok is false when a lookup or a
 * download failed (an expired ipatool login, an app that left the store);
 * whatever is on disk afterwards can still be used. Never rejects.
 */
export function runStoreWatch(apps, { storeDir, passphrase = null, timeoutMs, python = 'python3', script = WATCH_SCRIPT, spawnImpl = spawn }) {
  return new Promise(resolve => {
    let appsFile;
    try {
      fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      appsFile = path.join(storeDir, '.watched-apps.json');
      fs.writeFileSync(appsFile, `${JSON.stringify(apps.map(app => ({ bundle_id: app.appId, country: app.country })), null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      resolve({ ok: false, output: `cannot write to ${storeDir}: ${error.message}` });
      return;
    }

    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    if (passphrase) {
      env.IPATOOL_KEYCHAIN_PASSPHRASE = passphrase;
    }
    const child = spawnImpl(python, ['-E', '-s', '-B', script, 'run', '--apps', appsFile, '--state', storeDir], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => { output += chunk; });
    }
    child.on('error', error => resolve({ ok: false, output: `${output}could not run the store watch: ${error.message}` }));
    child.on('close', (code, signal) => resolve({
      ok: code === 0,
      output: signal ? `${output}the store watch was killed (${signal})` : output
    }));
  });
}

/**
 * The store copies of an app on disk, newest version first: for each its
 * record.json and the path of the IPA. Folders the store watch has not
 * finished (no record, no IPA) are left out.
 */
export function listStoreCopies(storeDir, appId) {
  if (!isBundleId(appId)) {
    return [];
  }
  const appDir = path.join(storeDir, appId);
  let entries;
  try {
    entries = fs.readdirSync(appDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const copies = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) {
      continue;
    }
    const dir = path.join(appDir, entry.name);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(dir, 'record.json'), 'utf8'));
    } catch {
      continue;
    }
    const ipaPath = path.join(dir, `${appId}-${entry.name}.ipa`);
    if (record.bundle_id !== appId || record.version !== entry.name || !fs.existsSync(ipaPath)) {
      continue;
    }
    copies.push({ record, ipaPath, recordPath: path.join(dir, 'record.json') });
  }
  return copies.sort((a, b) => compareVersions(a.record.version, b.record.version));
}
