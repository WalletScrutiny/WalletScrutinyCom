import '../../test/setup.mjs';
import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { gunzipSync } from 'zlib';
import yaml from 'js-yaml';

import { IOS_COMPARER } from '../config.mjs';
import { hasPython, makeStoreCopy, makeZip, removeTempDirs, sha256, tempDir } from './helpers.mjs';

// The driver as ABS starts it, a process of its own, against two local
// servers that stand in for GitHub: its API, and the other host its logs and
// artifacts are served from.
const DRIVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'verify.mjs');
const TOKEN = 'github_pat_sekrit';

let api;
let downloads;
let scenario;
const listen = handler => new Promise(resolve => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});
const urlOf = server => `http://127.0.0.1:${server.address().port}`;

before(async () => {
  downloads = await listen((request, response) => {
    scenario.downloadHeaders.push(request.headers);
    const body = scenario.files[request.url];
    response.writeHead(body ? 200 : 404).end(body ?? 'not found');
  });
  api = await listen((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      scenario.requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body });
      const json = value => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      const redirect = file => response.writeHead(302, { Location: `${urlOf(downloads)}${file}` }).end();
      const run = { id: 31, status: 'completed', conclusion: scenario.conclusion, html_url: 'https://github.com/Owner/builds/actions/runs/31' };
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        response.writeHead(401).end('{"message":"Bad credentials"}');
      } else if (request.method === 'GET' && request.url.startsWith('/repos/Owner/builds/releases?')) {
        json([]);
      } else if (request.method === 'POST' && request.url === '/repos/Owner/builds/releases') {
        json({ id: 41, upload_url: `${urlOf(api)}/repos/Owner/builds/releases/41/assets{?name,label}` });
      } else if (request.method === 'POST' && request.url.startsWith('/repos/Owner/builds/releases/41/assets?name=')) {
        scenario.uploaded.push({ name: decodeURIComponent(request.url.split('=')[1]), body });
        json({ id: 42 });
      } else if (request.method === 'DELETE' && request.url === '/repos/Owner/builds/releases/41') {
        response.writeHead(204).end();
      } else if (request.method === 'POST' && request.url === '/repos/Owner/builds/actions/workflows/build.yml/dispatches') {
        json({ workflow_run_id: 31, run_url: 'x', html_url: run.html_url });
      } else if (request.url === '/repos/Owner/builds/actions/runs/31') {
        json(run);
      } else if (request.url.startsWith('/repos/Owner/builds/actions/runs/31/jobs')) {
        json({ jobs: [{ id: 32, name: 'build', steps: scenario.steps }, ...scenario.catalogJobs] });
      } else if (request.url === '/repos/Owner/builds/actions/jobs/32/logs') {
        redirect('/log.txt');
      } else if (request.url.startsWith('/repos/Owner/builds/actions/runs/31/artifacts')) {
        json({ artifacts: [{ id: 33, name: 'unsigned-app', expired: false, size_in_bytes: 1000 }, ...scenario.catalogArtifacts] });
      } else if (request.url === '/repos/Owner/builds/actions/artifacts/33/zip') {
        redirect('/artifact.zip');
      } else if (request.url === '/repos/Owner/builds/actions/artifacts/34/zip') {
        redirect('/listings.zip');
      } else {
        response.writeHead(404).end('{"message":"Not Found"}');
      }
    });
  });
});
after(() => {
  api.close();
  downloads.close();
});
afterEach(removeTempDirs);

const steps = failed => ['Build script', 'Xcode', 'Build', 'Package'].map((name, index) => ({ number: index + 1, name, status: 'completed', conclusion: name === failed ? 'failure' : 'success' }));

// What assetutil lists of a catalog, in its layout: a header, then renditions.
const listing = digest => JSON.stringify([
  { AssetStorageVersion: 'Xcode 27', Timestamp: Math.floor(Math.random() * 1e9) },
  { AssetType: 'Image', RenditionName: 'logo.png', Scale: 2, SHA1Digest: digest, SizeOnDisk: 120 }
]);

/**
 * catalogs: what the Mac's catalog job gave for the fixture's catalogs
 * (tamper: 'catalog'): 'same' or 'other' listings of the two, or null for no
 * catalog job.
 */
function runDriver({ conclusion, failedStep = null, tamper = null, comparerDir = null, catalogs = null, log = 'log line from the Mac\n' }) {
  const copy = makeStoreCopy({ tamper });
  const dir = tempDir('cli');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir);
  const recipe = path.join(dir, 'demo_build.sh');
  fs.writeFileSync(recipe, '#!/bin/bash\nSCRIPT_VERSION="v0.3.0"\necho building\n');
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const artifact = path.join(dir, 'artifact.zip');
  makeZip(artifact, { 'unsigned.ipa': fs.readFileSync(copy.rebuilt) });
  scenario = {
    conclusion,
    steps: steps(failedStep),
    requests: [],
    downloadHeaders: [],
    uploaded: [],
    catalogJobs: [],
    catalogArtifacts: [],
    files: { '/log.txt': log, '/artifact.zip': fs.readFileSync(artifact) }
  };
  if (catalogs) {
    const listings = path.join(dir, 'listings.zip');
    makeZip(listings, {
      [`${sha256('catalog as built\n')}.json`]: listing('aa'),
      [`${sha256('catalog as shipped\n')}.json`]: listing(catalogs === 'same' ? 'aa' : 'bb')
    });
    scenario.catalogJobs = [{ id: 35, name: 'Asset catalogs', conclusion: 'success', steps: [] }];
    scenario.catalogArtifacts = [{ id: 34, name: 'catalog-listings', expired: false, size_in_bytes: 500 }];
    scenario.files['/listings.zip'] = fs.readFileSync(listings);
  }
  const args = [
    DRIVER, '--app-id', copy.appId, '--recipe', recipe, '--record', copy.recordPath, '--out', outDir,
    '--token-file', tokenFile, '--api-url', urlOf(api), '--comparer-dir', comparerDir ?? path.join(dir, 'comparer'),
    '--repo', 'Owner/builds', '--version', copy.version, '--binary', copy.ipaPath
  ];
  return new Promise(resolve => {
    execFile(process.execPath, args, { encoding: 'utf8', timeout: 120000, cwd: dir }, (error, stdout, stderr) => {
      const read = name => (fs.existsSync(path.join(outDir, name)) ? fs.readFileSync(path.join(outDir, name), 'utf8') : null);
      resolve({ code: error ? error.code : 0, stdout, stderr, copy, results: read('COMPARISON_RESULTS.yaml'), failure: read('IOS_FAILURE.json'), files: fs.readdirSync(outDir).sort() });
    });
  });
}

describe('the driver as a command', { skip: !hasPython && 'needs python3 for the fixture apps' }, () => {
  test('a failed build script: exit 0 with verdict ftbfs', async () => {
    const run = await runDriver({ conclusion: 'failure', failedStep: 'Build', log: '2026-01-01T00:00:00.0000000Z log line from the Mac\n2026-01-01T00:00:01.0000000Z WS_BUILD_SCRIPT_EXIT=1\n' });
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const results = yaml.load(run.results);
    assert.equal(results.verdict, 'ftbfs');
    assert.equal(results.script_version, 'v0.3.0');
    assert.deepEqual(results.hashes, [run.copy.record.executable_sha256]);
    assert.equal(run.failure, null);
    assert.match(run.stdout, /log line from the Mac/);
    assert.match(run.stdout, / 3\. Build: failure/);

    // What GitHub was asked to build is the script, and the store copy's facts.
    const dispatch = scenario.requests.find(request => request.method === 'POST');
    const { ref, inputs, return_run_details: wantsRun } = JSON.parse(dispatch.body);
    assert.equal(ref, 'main');
    assert.equal(wantsRun, true);
    assert.equal(gunzipSync(Buffer.from(inputs.recipe, 'base64')).toString(), '#!/bin/bash\nSCRIPT_VERSION="v0.3.0"\necho building\n');
    assert.deepEqual({ ...inputs, recipe: null, recipe_sha256: null, request_id: null }, {
      app_id: 'info.example.demo', version: '1.2.3', build_number: '45', xcode_build: '27B52', recipe: null, recipe_sha256: null, request_id: null, catalogs_release: '', runner: 'xcode-27'
    });

    // The token goes to the API and nowhere else: not to the host the log
    // comes from, not into the recording.
    assert.ok(scenario.requests.every(request => request.authorization === `Bearer ${TOKEN}`));
    assert.equal(scenario.downloadHeaders.length, 1);
    assert.equal(scenario.downloadHeaders[0].authorization, undefined);
    assert.doesNotMatch(run.stdout + run.stderr, /sekrit/);
  });

  test('a run that fails outside the build script: exit 1, no result, a note of where it stopped', async () => {
    const run = await runDriver({ conclusion: 'failure', failedStep: 'Xcode' });
    assert.equal(run.code, 1);
    assert.equal(run.results, null);
    assert.deepEqual(JSON.parse(run.failure), { stage: 'building on the Mac: the run failed outside the build script', runUrl: 'https://github.com/Owner/builds/actions/runs/31' });
    assert.match(run.stdout, /ERROR while building on the Mac: the run failed outside the build script: the run ended as failure in step Xcode/);
    assert.deepEqual(run.files, ['IOS_FAILURE.json']);
  });

  test('a rebuild that marks its changed code as encrypted: not reproducible, and the comparer is not asked', async () => {
    // The comparer would skip that code ("both are encrypted") and find no difference.
    const run = await runDriver({ conclusion: 'success', tamper: 'flag' });
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const results = yaml.load(run.results);
    assert.equal(results.verdict, 'not_reproducible');
    assert.match(results.notes, /marks the code of 1 file as encrypted, which no build does/);
    assert.doesNotMatch(run.stdout, /compare\.py/);
  });

  test('the store copy\'s catalogs go to the Mac on a draft release, which is deleted when the run is over', async () => {
    // A run that fails outside the script: everything up to the deletion, and no comparer needed.
    const run = await runDriver({ conclusion: 'failure', failedStep: 'Xcode', tamper: 'catalog' });
    assert.equal(run.code, 1);
    const created = scenario.requests.find(request => request.method === 'POST' && request.url === '/repos/Owner/builds/releases');
    assert.match(JSON.parse(created.body).tag_name, /^ws-catalogs-ws-[0-9a-f-]{13}$/);
    assert.equal(JSON.parse(created.body).draft, true);
    assert.deepEqual(scenario.uploaded, [{ name: `${sha256('catalog as shipped\n')}.car`, body: 'catalog as shipped\n' }]);
    const dispatch = scenario.requests.find(request => request.url.endsWith('/dispatches'));
    assert.equal(JSON.parse(dispatch.body).inputs.catalogs_release, '41');
    const methods = scenario.requests.map(request => `${request.method} ${request.url.split('?')[0]}`);
    assert.ok(methods.indexOf('DELETE /repos/Owner/builds/releases/41') > methods.indexOf('GET /repos/Owner/builds/actions/runs/31'));
    assert.ok(scenario.requests.every(request => request.authorization === `Bearer ${TOKEN}`));
  });

  test('a token GitHub refuses: exit 1 before any build', async () => {
    const copy = makeStoreCopy();
    const dir = tempDir('cli');
    fs.writeFileSync(path.join(dir, 'r_build.sh'), '#!/bin/bash\n');
    fs.writeFileSync(path.join(dir, 'token'), 'github_pat_wrong\n');
    scenario = { requests: [], downloadHeaders: [], uploaded: [], catalogJobs: [], catalogArtifacts: [], files: {} };
    const result = await new Promise(resolve => {
      execFile(process.execPath, [DRIVER, '--app-id', copy.appId, '--recipe', path.join(dir, 'r_build.sh'), '--out', dir, '--token-file', path.join(dir, 'token'), '--api-url', urlOf(api), '--repo', 'Owner/builds', '--binary', copy.ipaPath],
        { encoding: 'utf8', timeout: 60000 }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout }));
    });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /ERROR while starting the Mac build: POST \/actions\/workflows\/build\.yml\/dispatches: HTTP 401/);
    assert.doesNotMatch(result.stdout, /github_pat_wrong/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'IOS_FAILURE.json'), 'utf8')).stage, 'starting the Mac build');
    // The look for catalog drafts left behind, refused too, then the start.
    assert.deepEqual(scenario.requests.map(request => request.method), ['GET', 'POST']);
  });
});

// The whole way with the real comparer, which is downloaded from GitHub at the
// pinned commit: IOS_NETWORK_TESTS=1 npm test
describe('the driver with the real comparer', { skip: (!hasPython && 'needs python3') || (process.env.IOS_NETWORK_TESTS !== '1' && 'set IOS_NETWORK_TESTS=1 (downloads the pinned comparer)') }, () => {
  test('a rebuild equal to the store copy is reproducible; changed code or a changed file is not', async () => {
    const comparerDir = tempDir('real-comparer');
    const same = await runDriver({ conclusion: 'success', comparerDir });
    assert.equal(same.code, 0, same.stdout + same.stderr);
    assert.equal(yaml.load(same.results).verdict, 'reproducible', same.stdout);
    assert.match(same.stdout, /bytes of encrypted code match/);
    assert.match(same.stdout, new RegExp(`Comparer: .* at ${IOS_COMPARER.commit}`));
    assert.deepEqual(same.files, ['COMPARISON_RESULTS.yaml', 'rebuilt.ipa']);
    assert.equal(scenario.downloadHeaders.length, 2);
    assert.ok(scenario.downloadHeaders.every(headers => headers.authorization === undefined));

    for (const tamper of ['code', 'file']) {
      const changed = await runDriver({ conclusion: 'success', tamper, comparerDir });
      assert.equal(changed.code, 0, changed.stdout + changed.stderr);
      const results = yaml.load(changed.results);
      assert.equal(results.verdict, 'not_reproducible', changed.stdout);
      assert.match(results.notes, tamper === 'code' ? /Differing: Demo/ : /Differing: strings\.txt/);
    }
  });

  test('a file the comparer lets differ for its name alone does not pass as reproducible', async () => {
    const run = await runDriver({ conclusion: 'success', tamper: 'named', comparerDir: tempDir('real-comparer') });
    assert.equal(run.code, 0, run.stdout + run.stderr);
    // The comparer itself is content: it calls the file a signing file.
    assert.match(run.stdout, /main\.jsbundle\.embedded\.mobileprovision\s+\d+\s+\d+ signing file/);
    assert.match(run.stdout, /\(exit code 0\)/);
    const results = yaml.load(run.results);
    assert.equal(results.verdict, 'inconclusive');
    assert.match(results.notes, /Accepted by name only: main\.jsbundle\.embedded\.mobileprovision/);
  });

  test('asset catalogs are compared through the Mac\'s assetutil listings', async () => {
    const comparerDir = tempDir('real-comparer');
    const same = await runDriver({ conclusion: 'success', tamper: 'catalog', catalogs: 'same', comparerDir });
    assert.equal(same.code, 0, same.stdout + same.stderr);
    assert.match(same.stdout, /Style\.bundle\/Assets\.car\s+\d+\s+\d+ same contents\n\s+compared as the renditions assetutil lists/);
    assert.equal(yaml.load(same.results).verdict, 'reproducible', same.stdout);

    const other = await runDriver({ conclusion: 'success', tamper: 'catalog', catalogs: 'other', comparerDir });
    assert.equal(yaml.load(other.results).verdict, 'not_reproducible', other.stdout);
    assert.match(yaml.load(other.results).notes, /Differing: Style\.bundle\/Assets\.car/);

    // Without listings the comparer is not given the stand-in: as before.
    const none = await runDriver({ conclusion: 'success', tamper: 'catalog', comparerDir });
    const results = yaml.load(none.results);
    assert.equal(results.verdict, 'inconclusive', none.stdout);
    assert.match(results.notes, /Asset catalogs: the Mac's catalog job ended as missing\.\n/);
  });
});
