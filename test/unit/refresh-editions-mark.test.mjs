import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'fs';
import os from 'os';
import path from 'path';

const MIGRATE = fileURLToPath(new URL('../../scripts/migrate.mjs', import.meta.url));
const ROOT = path.resolve(path.dirname(MIGRATE), '..');

// What the refresh itself writes for a hardware page, so a rewrite must return it unchanged.
const page = (appId, mark) => `---
title: ${appId}
appId: ${appId}
authors:
- danny
released: 2024-01-01
discontinued: 
updated: 2026-01-01
version: 1.0.0
binaries: 
dimensions: 
weight: 
provider: 
providerWebsite: 
website: https://example.com/
shop: 
country: 
price: 
repository: https://example.com/repo
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-01-01
signer: 
twitter: 
social: 
${mark}builds:
- arch: arm
  types:
    btc-only:
    - '*-bitcoinonly.bin'
    universal:
    - '*-universal.bin'
features: 

---

Body text.
`;

// migrate.mjs rewrites every page during a refresh and drops the keys it does
// not know. It works on the current folder, so it runs on a small copy here.
test('a refresh keeps "editions: true" and adds no empty line to other pages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-editions-'));
  try {
    for (const folder of ['_data', '_mobile', '_hardware', '_bearer', '_desktop', '_others']) {
      fs.mkdirSync(path.join(dir, folder));
    }
    for (const file of ['platformMeta.yml', 'defunct.yaml']) {
      fs.copyFileSync(path.join(ROOT, '_data', file), path.join(dir, '_data', file));
    }
    const pages = { marked: page('marked', 'editions: true\n'), plain: page('plain', '') };
    for (const [appId, text] of Object.entries(pages)) {
      fs.writeFileSync(path.join(dir, '_hardware', `${appId}.md`), text);
    }
    const run = spawnSync(process.execPath, [MIGRATE], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    for (const [appId, text] of Object.entries(pages)) {
      assert.equal(fs.readFileSync(path.join(dir, '_hardware', `${appId}.md`), 'utf8'), text);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
