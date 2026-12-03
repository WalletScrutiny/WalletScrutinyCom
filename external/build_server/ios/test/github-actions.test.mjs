import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import { createGithubActions, GithubError } from '../github-actions.mjs';
import { findOutageSigns } from '../../outage-retry.mjs';
import { removeTempDirs, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

const TOKEN = 'github_pat_SECRET';

// A fetch that answers from `routes` ("METHOD url" -> Response or function)
// and keeps what it was asked.
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const call = { url: String(url), method: options.method ?? 'GET', headers: options.headers ?? {}, body: options.body, redirect: options.redirect };
    calls.push(call);
    const route = routes[`${call.method} ${call.url}`];
    if (!route) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    return typeof route === 'function' ? route(call) : route;
  };
  return { fetchImpl, calls };
}

const client = fetchImpl => createGithubActions({ token: TOKEN, repo: 'Owner/builds', apiUrl: 'https://api.test/', fetchImpl });
const base = 'https://api.test/repos/Owner/builds';

describe('createGithubActions', () => {
  test('refuses to start without a token or with something that is not a repository', () => {
    assert.throws(() => createGithubActions({ token: '', repo: 'a/b', apiUrl: 'https://api.test' }), /no GitHub token/);
    assert.throws(() => createGithubActions({ token: TOKEN, repo: 'a/b/../c', apiUrl: 'https://api.test' }), /not a repository name/);
  });

  test('dispatch sends ref and inputs and returns the run id GitHub names', async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`POST ${base}/actions/workflows/build.yml/dispatches`]: () => new Response(JSON.stringify({ workflow_run_id: 4711, run_url: 'x', html_url: 'y' }))
    });
    assert.equal(await client(fetchImpl).dispatch('build.yml', 'main', { app_id: 'a.b' }), 4711);
    // return_run_details is what makes GitHub name the run; without it the answer is empty.
    assert.deepEqual(JSON.parse(calls[0].body), { ref: 'main', inputs: { app_id: 'a.b' }, return_run_details: true });
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[0].headers['X-GitHub-Api-Version'], '2022-11-28');
  });

  test('dispatch returns null for an answer that names no run', async () => {
    const { fetchImpl } = fakeFetch({
      [`POST ${base}/actions/workflows/build.yml/dispatches`]: () => new Response(null, { status: 204 })
    });
    assert.equal(await client(fetchImpl).dispatch('build.yml', 'main', {}), null);
  });

  test('an error carries the status and GitHub\'s message, never the token', async () => {
    const { fetchImpl } = fakeFetch({
      [`POST ${base}/actions/workflows/build.yml/dispatches`]: () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }),
      [`GET ${base}/actions/runs/1`]: () => new Response('upstream', { status: 503 })
    });
    await assert.rejects(client(fetchImpl).dispatch('build.yml', 'main', {}), error => {
      assert.ok(error instanceof GithubError);
      assert.equal(error.status, 401);
      assert.match(error.message, /HTTP 401 .*Bad credentials/);
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    });
    // "HTTP 503" is a line outage-retry.mjs reads as a package-server outage.
    await assert.rejects(client(fetchImpl).getRun(1), /GET \/actions\/runs\/1: HTTP 503/);
  });

  test('a network failure names its cause', async () => {
    const fetchImpl = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
    await assert.rejects(client(fetchImpl).getRun(1), /fetch failed \(ECONNRESET\)/);
  });

  test('every kind of network failure reads as an outage in the recording, a refusal does not', async () => {
    const failing = error => client(async () => { throw error; }).getRun(1).then(() => assert.fail('must reject'), caught => caught.message);
    const outage = message => findOutageSigns(`ERROR while waiting for the Mac build: ${message}`).length > 0;
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']) {
      const message = await failing(Object.assign(new TypeError('fetch failed'), { cause: { code } }));
      assert.ok(outage(message), `${code}: ${message}`);
    }
    // What AbortSignal.timeout() raises when GitHub does not answer in time.
    const timeout = await failing(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    assert.ok(outage(timeout), timeout);

    const { fetchImpl } = fakeFetch({
      [`GET ${base}/actions/runs/1`]: () => new Response('upstream', { status: 502 }),
      [`GET ${base}/actions/runs/2`]: () => new Response('{"message":"Not Found"}', { status: 404 })
    });
    assert.ok(outage(await client(fetchImpl).getRun(1).catch(error => error.message)));
    assert.ok(!outage(await client(fetchImpl).getRun(2).catch(error => error.message)));
    assert.ok(!outage(await failing(new TypeError('fetch failed'))));
  });

  test('findRun picks the run whose title carries the marker', async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`GET ${base}/actions/workflows/build.yml/runs?event=workflow_dispatch&per_page=30`]: () => new Response(JSON.stringify({
        workflow_runs: [
          { id: 3, display_title: 'a.b 1.0 [ws-other]', name: 'iOS build' },
          { id: 2, display_title: 'a.b 1.0 [ws-mine]', name: 'iOS build' }
        ]
      }))
    });
    assert.equal((await client(fetchImpl).findRun('build.yml', 'ws-mine')).id, 2);
    assert.equal(await client(fetchImpl).findRun('build.yml', 'ws-none'), null);
    assert.equal(calls.length, 2);
  });

  test('lists jobs and artifacts', async () => {
    const { fetchImpl } = fakeFetch({
      [`GET ${base}/actions/runs/9/jobs?per_page=100`]: () => new Response(JSON.stringify({ jobs: [{ id: 5, steps: [] }] })),
      [`GET ${base}/actions/runs/9/artifacts?per_page=100`]: () => new Response(JSON.stringify({ artifacts: [{ id: 6, name: 'unsigned-app' }] }))
    });
    assert.deepEqual(await client(fetchImpl).listJobs(9), [{ id: 5, steps: [] }]);
    assert.deepEqual(await client(fetchImpl).listArtifacts(9), [{ id: 6, name: 'unsigned-app' }]);
  });

  test('logs and artifacts are fetched from the redirect target without the token', async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`GET ${base}/actions/jobs/5/logs`]: () => new Response(null, { status: 302, headers: { location: 'https://blobs.test/log?sig=1' } }),
      'GET https://blobs.test/log?sig=1': () => new Response('line one\nline two\n'),
      [`GET ${base}/actions/artifacts/6/zip`]: () => new Response(null, { status: 302, headers: { location: 'https://blobs.test/zip?sig=2' } }),
      'GET https://blobs.test/zip?sig=2': () => new Response('ZIPBYTES')
    });
    const github = client(fetchImpl);
    assert.equal(await github.jobLog(5), 'line one\nline two\n');
    const destination = path.join(tempDir('artifact'), 'artifact.zip');
    await github.downloadArtifact(6, destination);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'ZIPBYTES');

    const toApi = calls.filter(call => call.url.startsWith('https://api.test/'));
    const toBlobs = calls.filter(call => call.url.startsWith('https://blobs.test/'));
    assert.equal(toApi.length, 2);
    assert.equal(toBlobs.length, 2);
    assert.ok(toApi.every(call => call.headers.Authorization === `Bearer ${TOKEN}` && call.redirect === 'manual'));
    assert.ok(toBlobs.every(call => !('Authorization' in call.headers)));
  });

  test('an artifact that is gone is an error, and leaves no file', async () => {
    const { fetchImpl } = fakeFetch({
      [`GET ${base}/actions/artifacts/6/zip`]: () => new Response(JSON.stringify({ message: 'Artifact has expired' }), { status: 410 })
    });
    const destination = path.join(tempDir('artifact'), 'artifact.zip');
    await assert.rejects(client(fetchImpl).downloadArtifact(6, destination), /HTTP 410 .*expired/);
    assert.equal(fs.existsSync(destination), false);
  });

  test('plain API calls never follow a redirect with the token', async () => {
    const { fetchImpl, calls } = fakeFetch({ [`GET ${base}/actions/runs/1`]: () => new Response('{}') });
    await client(fetchImpl).getRun(1);
    assert.equal(calls[0].redirect, 'error');
  });

  test('a draft release takes the catalogs; the token only goes to the API and the upload host', async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`POST ${base}/releases`]: () => new Response(JSON.stringify({ id: 9, upload_url: 'https://uploads.github.com/repos/Owner/builds/releases/9/assets{?name,label}' })),
      [`POST https://uploads.github.com/repos/Owner/builds/releases/9/assets?name=${'a'.repeat(64)}.car`]: () => new Response(JSON.stringify({ id: 10 })),
      [`DELETE ${base}/releases/9`]: () => new Response(null, { status: 204 }),
      [`DELETE ${base}/releases/8`]: () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }),
      [`GET ${base}/releases?per_page=100`]: () => new Response(JSON.stringify([{ id: 9, draft: true }]))
    });
    const github = client(fetchImpl);
    const release = await github.createDraftRelease('ws-catalogs-x', 'for one run');
    assert.deepEqual(JSON.parse(calls[0].body), { tag_name: 'ws-catalogs-x', name: 'ws-catalogs-x', body: 'for one run', draft: true });
    assert.deepEqual(await github.uploadReleaseAsset(release, `${'a'.repeat(64)}.car`, Buffer.from('CATALOG')), { id: 10 });
    assert.equal(calls[1].headers['Content-Type'], 'application/octet-stream');
    assert.equal(calls[1].body.toString(), 'CATALOG');
    assert.equal(calls[1].headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(await github.listReleases(), [{ id: 9, draft: true }]);
    await github.deleteRelease(9);
    // One that is gone already is what was wanted.
    await github.deleteRelease(8);

    // An upload address on any other host does not get the token.
    await assert.rejects(github.uploadReleaseAsset({ id: 9, upload_url: 'https://evil.test/assets{?name}' }, 'x.car', Buffer.from('')), /refusing to send the token to https:\/\/evil\.test/);
    assert.equal(calls.filter(call => call.url.startsWith('https://evil.test')).length, 0);
  });
});
