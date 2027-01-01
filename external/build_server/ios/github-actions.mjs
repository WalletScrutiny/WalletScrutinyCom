// The few GitHub Actions calls the iOS driver needs: start a workflow run,
// follow it, and fetch its log and its artifact. Everything goes through the
// REST API with one fine-grained token (Actions: read and write on the builds
// repository). The token is only ever sent to apiUrl: logs and artifacts are
// served through a redirect to another host, which is followed without it.

import fs from 'fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const API_VERSION = '2022-11-28';
const USER_AGENT = 'walletscrutiny-build-server';

export class GithubError extends Error {
  constructor(message, { status = null } = {}) {
    super(message);
    this.name = 'GithubError';
    this.status = status;
  }
}

// fetch() only says "fetch failed"; what tells an outage from a mistake is the
// cause. It is named in the words outage-retry.mjs looks for in a recording,
// so a build that GitHub's network failed is tried again later.
const OUTAGE_WORDS = {
  ENOTFOUND: 'Could not resolve host',
  UND_ERR_CONNECT_TIMEOUT: 'Connection timed out',
  UND_ERR_HEADERS_TIMEOUT: 'Operation timed out',
  UND_ERR_BODY_TIMEOUT: 'Operation timed out',
  UND_ERR_SOCKET: 'Connection reset by peer'
};
function describeFetchError(error) {
  if (error?.name === 'TimeoutError') {
    return 'Operation timed out';
  }
  const code = error?.cause?.code;
  const words = OUTAGE_WORDS[code];
  return `${error?.message ?? error}${code ? ` (${code}${words ? `: ${words}` : ''})` : ''}`;
}

export function createGithubActions({ token, repo, apiUrl, fetchImpl = globalThis.fetch, requestTimeoutMs = 60 * 1000 }) {
  if (!token) {
    throw new GithubError('no GitHub token');
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')) {
    throw new GithubError(`not a repository name: ${repo}`);
  }
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repo}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': USER_AGENT
  };

  async function request(method, path, { body = undefined, redirect = 'error' } = {}) {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect,
        signal: AbortSignal.timeout(requestTimeoutMs)
      });
    } catch (error) {
      throw new GithubError(`${method} ${path}: ${describeFetchError(error)}`);
    }
    return response;
  }

  async function failure(method, path, response) {
    // GitHub's error body is a short JSON message and never holds the token.
    const text = (await response.text().catch(() => '')).slice(0, 300);
    return new GithubError(`${method} ${path}: HTTP ${response.status} ${text}`.trim(), { status: response.status });
  }

  async function json(method, path, options) {
    const response = await request(method, path, options);
    if (!response.ok) {
      throw await failure(method, path, response);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  // The address a log or an artifact is served from. It is short-lived and
  // carries its own signature, so it is fetched without the token.
  async function redirectTarget(path) {
    const response = await request('GET', path, { redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      throw await failure('GET', path, response);
    }
    await response.body?.cancel().catch(() => {});
    return location;
  }

  async function fetchTarget(path, timeoutMs) {
    const location = await redirectTarget(path);
    let response;
    try {
      response = await fetchImpl(location, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new GithubError(`GET ${path} (download): ${describeFetchError(error)}`);
    }
    if (!response.ok || !response.body) {
      throw new GithubError(`GET ${path} (download): HTTP ${response.status}`, { status: response.status });
    }
    return response;
  }

  return {
    /**
     * Start the workflow. Resolves to the id of the new run, or null when
     * GitHub's answer does not name it: find it with findRun then.
     */
    async dispatch(workflow, ref, inputs) {
      const path = `/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
      // Without return_run_details GitHub answers 204 and names no run.
      const response = await request('POST', path, { body: { ref, inputs, return_run_details: true } });
      if (!response.ok) {
        throw await failure('POST', path, response);
      }
      const text = await response.text();
      try {
        const id = text ? JSON.parse(text)?.workflow_run_id : null;
        return Number.isSafeInteger(id) ? id : null;
      } catch {
        return null;
      }
    },

    /** The newest dispatched run of the workflow whose title holds `marker`, or null. */
    async findRun(workflow, marker) {
      const found = await json('GET', `/actions/workflows/${encodeURIComponent(workflow)}/runs?event=workflow_dispatch&per_page=30`);
      return (found?.workflow_runs ?? []).find(run => `${run.display_title ?? ''} ${run.name ?? ''}`.includes(marker)) ?? null;
    },

    getRun(runId) {
      return json('GET', `/actions/runs/${runId}`);
    },

    async listJobs(runId) {
      return (await json('GET', `/actions/runs/${runId}/jobs?per_page=100`))?.jobs ?? [];
    },

    async listArtifacts(runId) {
      return (await json('GET', `/actions/runs/${runId}/artifacts?per_page=100`))?.artifacts ?? [];
    },

    /** The plain-text log of a job. */
    async jobLog(jobId, { timeoutMs = 5 * 60 * 1000 } = {}) {
      return (await fetchTarget(`/actions/jobs/${jobId}/logs`, timeoutMs)).text();
    },

    /** The log of a job as GitHub serves it, byte for byte (jobLog decodes it and drops its byte order mark). */
    async jobLogBytes(jobId, { timeoutMs = 5 * 60 * 1000 } = {}) {
      return Buffer.from(await (await fetchTarget(`/actions/jobs/${jobId}/logs`, timeoutMs)).arrayBuffer());
    },

    /** Save the zip GitHub makes of an artifact to destinationPath. */
    async downloadArtifact(artifactId, destinationPath, { timeoutMs = 30 * 60 * 1000 } = {}) {
      const response = await fetchTarget(`/actions/artifacts/${artifactId}/zip`, timeoutMs);
      try {
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destinationPath, { mode: 0o600 }));
      } catch (error) {
        fs.rmSync(destinationPath, { force: true });
        throw new GithubError(`artifact ${artifactId}: download failed: ${describeFetchError(error)}`);
      }
    }
  };
}
