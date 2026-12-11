// js-x-ray on the Node version the other apps use: its freejsobfuscator check
// calls RegExp.escape, which Node 22 lacks, so plugins/jsxray.mjs polyfills it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { analyzeCodeVulnerabilitiesJSXRay } from '../plugins/jsxray.mjs';

test('a file whose identifiers share one prefix is analysed, not skipped', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-jsxray-'));
  fs.writeFileSync(path.join(repo, 'index.js'),
    'var _ab1=1;var _ab2=2;var _ab3=3;var _ac1=_ab1+_ab2;var _ad1=_ac1+_ab3;console.log(_ad1);\n');
  try {
    const result = await analyzeCodeVulnerabilitiesJSXRay(repo);
    assert.equal(result.filesAnalyzed, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
