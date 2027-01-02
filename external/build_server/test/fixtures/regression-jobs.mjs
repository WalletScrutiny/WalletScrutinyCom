// Run by test/regression-jobs.test.mjs as `node regression-jobs.mjs --debug`,
// so the jobs build in build_server_build_dir. Runs both build paths with the
// published LNbits results of #1082 and a script that never reproduces: 0.8.4
// is a registered file, 0.8.5 a release ABS found itself. Prints, as JSON, the
// regressions the database holds after each.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { processNewReleaseVerification, queue, resultsHandled, verifyAssetsFromRegistry } from '../../verifications.mjs';
import { initDb } from '../../ddbbUtils.mjs';
import { assetRegistrationKind } from '../../nostr-constants.mjs';
import { connectNostr, getPool } from '../../../../src/nostr-client.mjs';
import { BUILD_DIR_PREFIX, CAST_DIR } from '../../config/config.mjs';

const LNBITS = 'arcbtc.lnbits.hww';
const APP_ID = `test.regression.${process.pid}`;
const SCRIPT_ID = '5c'.repeat(32);
const data = JSON.parse(fs.readFileSync(new URL('./file-kind-results.json', import.meta.url), 'utf8'));
const appInfo = { hardware: { [APP_ID]: data.appInfo.hardware[LNBITS] } };
const results = data.results
  .filter(({ tags }) => tags.some(([name, value]) => name === 'i' && value === LNBITS))
  .map(result => ({
    ...result,
    pubkey: 'f'.repeat(64),
    tags: [...result.tags.map(tag => (tag[0] === 'i' ? ['i', APP_ID] : tag)), ['file-attachment', SCRIPT_ID]]
  }));
// The newest one, not_reproducible: its script runs for every board.
const scriptVerification = results.reduce((newest, result) => (result.created_at > newest.created_at ? result : newest));

const firmware = Buffer.from('T-Display 0.8.4');
const firmwareHash = crypto.createHash('sha256').update(firmware).digest('hex');
const asset = {
  id: 'a5'.repeat(32),
  pubkey: 'f'.repeat(64),
  kind: assetRegistrationKind,
  created_at: scriptVerification.created_at + 1,
  content: '',
  tags: [['i', APP_ID], ['version', '0.8.4'], ['platform', 'hardware'], ['x', firmwareHash], ['file-name', 'Bowser-Wallet-v0.8.4-lilygo_tdisplay.bin'], ['client', 'WalletScrutiny.com']]
};
// Reports a hash of its own for each board.
const script = {
  id: SCRIPT_ID,
  pubkey: 'f'.repeat(64),
  kind: 1063,
  created_at: 1,
  tags: [['name', 'lnbits'], ['extension', 'build.sh']],
  content: Buffer.from([
    '#!/bin/sh',
    'hash=$(printf "%s" "$*" | sha256sum | cut -c1-64)',
    'printf "verdict: not_reproducible\\nhashes:\\n  - $hash\\n" > COMPARISON_RESULTS.yaml',
    'exit 1',
    ''
  ].join('\n')).toString('base64')
};

// Nothing may reach a real server: Blossom gives the registered file and takes
// the recordings, one stand-in relay answers, and the alert key is not set up.
globalThis.fetch = async (url, options) => {
  if (String(url).endsWith(`/${firmwareHash}`)) return new Response(firmware);
  if (String(url).endsWith('/upload') && options?.method === 'PUT') return new Response('{}', { status: 200 });
  throw new Error('no network in this test');
};
await connectNostr({ relayUrls: [], readRelayUrls: [], privateKey: '7a'.repeat(32) });
Object.assign(getPool(), {
  ensureRelay: async () => { throw new Error('no relay in this test'); },
  querySync: async (urls, { ids }) => (ids?.includes(SCRIPT_ID) ? [script] : []),
  subscribeEose: (urls, { kinds }, { onevent, onclose }) => {
    if (kinds.includes(asset.kind)) onevent(asset);
    onclose(['closed automatically on eose']);
  },
  publish: urls => urls.map(async () => '')
});
await connectNostr({ relayUrls: ['wss://relay.invalid'], readRelayUrls: ['wss://relay.invalid'] });

const db = initDb();
const alerts = version => {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'regression_alerts'").get();
  return exists ? db.prepare('SELECT fileName, fileKey, fileKind, baseVerificationId, baseIsSameKind FROM regression_alerts WHERE version = ? ORDER BY fileKind').all(version) : [];
};
const settled = async version => {
  await queue.onIdle();
  await resultsHandled();
  return {
    rows: db.prepare('SELECT arch, endResult FROM verifications WHERE version = ? ORDER BY arch').all(version),
    alerts: alerts(version)
  };
};

const out = { firmwareHash };
try {
  const verifications = new Map(results.map(result => [result.tags.find(([name]) => name === 'x')[1], [result]]));
  const registered = await verifyAssetsFromRegistry(verifications, appInfo);
  out.registeredNames = [...(registered?.get(firmwareHash)?.names ?? [])];
  out.asset = await settled('0.8.4');
  await processNewReleaseVerification(scriptVerification, '0.8.5', appInfo, [], { verifications, registered });
  out.release = await settled('0.8.5');
} finally {
  for (const root of [BUILD_DIR_PREFIX, CAST_DIR]) {
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (entry.startsWith(APP_ID)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(out));
process.exit(0);
