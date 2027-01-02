import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hasBuilds } from '../../scripts/refresh_common.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = path.join(root, 'scripts', 'refreshHardware.mjs');
const BUILDS = 'builds:\n- arch: arm\n  types:\n    universal:\n    - trezor-*.bin\n';
const NO_BUILDS = 'builds: \n';

function page(appId, meta, builds) {
  return `---\ntitle: ${appId}\nappId: ${appId}\nupdated: 2026-03-02\nversion: 1.0.0\n` +
    'repository: https://github.com/trezor/trezor-firmware\n' +
    `meta: ${meta}\nverdict: sourceavailable\n${builds}features:\n- hd\n\n---\n\nText\n`;
}

// Runs the real script on its own _hardware folder. A stand-in "node" first on
// PATH answers like trezor_fextractor.mjs --json, so nothing goes online.
function refresh(pages, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-hardware-discontinued-'));
  try {
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\necho \'{"version":"2.9.4","date":"2026-12-01"}\'\n', { mode: 0o755 });
    fs.symlinkSync(path.join(root, '_data'), path.join(dir, '_data')); // read by helper.mjs
    fs.mkdirSync(path.join(dir, '_hardware'));
    for (const [appId, content] of Object.entries(pages)) {
      fs.writeFileSync(path.join(dir, '_hardware', `${appId}.md`), content);
    }
    const run = spawnSync(process.execPath, [script, ...options], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_TOKEN: 'test-token-not-real', PATH: `${dir}${path.delimiter}${process.env.PATH}` }
    });
    assert.equal(run.status, 0, run.stderr);
    const after = Object.fromEntries(Object.keys(pages).map(appId =>
      [appId, fs.readFileSync(path.join(dir, '_hardware', `${appId}.md`), 'utf8')]));
    // The line that the build server reads in refresh_apps.mjs
    const apps = Object.fromEntries([...run.stdout.matchAll(/appId:\s+(\S+)\s+Current:\s+\S+\s+Latest:\s+(.+)/g)]
      .map(([, appId, latest]) => [appId, latest]));
    return { apps, after };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const pages = {
  trezorSafe7: page('trezorSafe7', 'ok', BUILDS),
  trezorSafe5: page('trezorSafe5', 'ok', NO_BUILDS),
  trezorOne: page('trezorOne', 'discontinued', BUILDS),
  trezorT: page('trezorT', 'discontinued', NO_BUILDS),
  trezorSafe3: page('trezorSafe3', 'defunct', BUILDS)
};

// Before #1080 a discontinued device was never checked, so new firmware went unseen.
test('refreshHardware checks a discontinued device only if its page has builds', () => {
  const { apps, after } = refresh(pages, ['-r', '-n']);
  assert.deepEqual(Object.keys(apps).sort(), ['trezorOne', 'trezorSafe5', 'trezorSafe7']);
  assert.equal(apps.trezorOne, '2.9.4');
  assert.deepEqual(after, pages, 'a dry run changed a page');
});

test('refreshHardware writes the new version on the same pages', () => {
  const { after } = refresh(pages, []);
  for (const appId of ['trezorOne', 'trezorSafe5', 'trezorSafe7']) {
    assert.equal(after[appId], pages[appId].replace('version: 1.0.0', 'version: 2.9.4').replace('updated: 2026-03-02', 'updated: 2026-12-01'));
  }
  for (const appId of ['trezorT', 'trezorSafe3']) {
    assert.equal(after[appId], pages[appId]);
  }
});

test('hasBuilds looks only at entries under builds: in the front matter', () => {
  assert.equal(hasBuilds(page('a', 'discontinued', BUILDS)), true);
  assert.equal(hasBuilds(page('a', 'discontinued', BUILDS.replace('\n- arch', '\n  - arch'))), true);
  assert.equal(hasBuilds(page('a', 'discontinued', NO_BUILDS)), false);
  assert.equal(hasBuilds(page('a', 'discontinued', '')), false);
  assert.equal(hasBuilds(page('a', 'discontinued', NO_BUILDS) + BUILDS), false);
});
