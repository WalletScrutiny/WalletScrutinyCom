import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildScriptExecutionEnv, readBisqGithubToken, readPackagesGithubToken, readPublicGithubToken } from '../script-env.mjs';
import { GITHUB_TOKEN_APP_IDS, BISQ_TOKEN_APP_IDS } from '../config/config.mjs';

describe('buildScriptExecutionEnv', () => {
  test('includes Nix profile paths in PATH', () => {
    const env = buildScriptExecutionEnv();
    assert.match(env.PATH, /\/nix\/var\/nix\/profiles\/default\/bin/);
    assert.match(env.PATH, /\/\.nix-profile\/bin/);
  });

  test('passes Bisq\'s token to an app on the Bisq list, never the packages token', () => {
    const env = buildScriptExecutionEnv({ publicGithubToken: 'github_pat_public', packagesGithubToken: 'ghp_packages', bisqGithubToken: 'github_pat_bisq', appId: 'bisq' });
    assert.equal(env.GITHUB_TOKEN, 'github_pat_bisq');
  });

  test('gives every other app on the token list the packages token, never Bisq\'s', () => {
    for (const appId of GITHUB_TOKEN_APP_IDS.filter(id => !BISQ_TOKEN_APP_IDS.includes(id))) {
      const env = buildScriptExecutionEnv({ publicGithubToken: 'github_pat_public', packagesGithubToken: 'ghp_packages', bisqGithubToken: 'github_pat_bisq', appId });
      assert.equal(env.GITHUB_TOKEN, 'ghp_packages', appId);
    }
  });

  test('without its token, Bisq gets no token, not the packages, public or host one', () => {
    const previous = process.env.GITHUB_TOKEN;
    const previousFile = process.env.GITHUB_BISQ_TOKEN_FILE;
    process.env.GITHUB_TOKEN = 'ghp_host';
    process.env.GITHUB_BISQ_TOKEN_FILE = path.join(os.tmpdir(), 'no-such-bisq-token');
    try {
      const env = buildScriptExecutionEnv({ publicGithubToken: 'github_pat_public', packagesGithubToken: 'ghp_packages', appId: 'bisq' });
      assert.equal('GITHUB_TOKEN' in env, false);
    } finally {
      if (previousFile === undefined) {
        delete process.env.GITHUB_BISQ_TOKEN_FILE;
      } else {
        process.env.GITHUB_BISQ_TOKEN_FILE = previousFile;
      }
      if (previous === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = previous;
      }
    }
  });

  test('reads Bisq\'s token from GITHUB_BISQ_TOKEN_FILE', () => {
    const previous = process.env.GITHUB_BISQ_TOKEN_FILE;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bisq-token-'));
    const file = path.join(dir, 'build-server-gh-bisq-token');
    fs.writeFileSync(file, 'github_pat_bisq\n');
    process.env.GITHUB_BISQ_TOKEN_FILE = file;
    try {
      assert.equal(readBisqGithubToken(), 'github_pat_bisq');
      assert.equal(buildScriptExecutionEnv({ appId: 'bisq' }).GITHUB_TOKEN, 'github_pat_bisq');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) {
        delete process.env.GITHUB_BISQ_TOKEN_FILE;
      } else {
        process.env.GITHUB_BISQ_TOKEN_FILE = previous;
      }
    }
  });

  test('without a packages token, a packages app gets no token, not Bisq\'s or the host one', () => {
    const previous = process.env.GITHUB_TOKEN;
    const previousFile = process.env.GITHUB_PACKAGES_TOKEN_FILE;
    process.env.GITHUB_TOKEN = 'ghp_host';
    process.env.GITHUB_PACKAGES_TOKEN_FILE = path.join(os.tmpdir(), 'no-such-packages-token');
    try {
      const env = buildScriptExecutionEnv({ publicGithubToken: 'github_pat_public', bisqGithubToken: 'github_pat_bisq', appId: 'to.bitkit' });
      assert.equal('GITHUB_TOKEN' in env, false);
    } finally {
      if (previousFile === undefined) {
        delete process.env.GITHUB_PACKAGES_TOKEN_FILE;
      } else {
        process.env.GITHUB_PACKAGES_TOKEN_FILE = previousFile;
      }
      if (previous === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = previous;
      }
    }
  });

  test('reads the packages token from GITHUB_PACKAGES_TOKEN_FILE', () => {
    const previous = process.env.GITHUB_PACKAGES_TOKEN_FILE;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packages-token-'));
    const file = path.join(dir, 'build-server-gh-packages-token');
    fs.writeFileSync(file, 'ghp_packages\n');
    process.env.GITHUB_PACKAGES_TOKEN_FILE = file;
    try {
      assert.equal(readPackagesGithubToken(), 'ghp_packages');
      const env = buildScriptExecutionEnv({ appId: 'to.bitkit' });
      assert.equal(env.GITHUB_TOKEN, 'ghp_packages');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) {
        delete process.env.GITHUB_PACKAGES_TOKEN_FILE;
      } else {
        process.env.GITHUB_PACKAGES_TOKEN_FILE = previous;
      }
    }
  });

  test('every app on the Bisq list is on the token list', () => {
    for (const appId of BISQ_TOKEN_APP_IDS) {
      assert.ok(GITHUB_TOKEN_APP_IDS.includes(appId), appId);
    }
  });

  test('withholds GITHUB_TOKEN from an app not on the token list', () => {
    const env = buildScriptExecutionEnv({ publicGithubToken: null, packagesGithubToken: 'ghp_packages', bisqGithubToken: 'github_pat_bisq', appId: 'world.bitkey.app' });
    assert.equal('GITHUB_TOKEN' in env, false);
  });

  test('withholds GITHUB_TOKEN when the app is unknown', () => {
    const env = buildScriptExecutionEnv({ publicGithubToken: null, packagesGithubToken: 'ghp_packages', bisqGithubToken: 'github_pat_bisq' });
    assert.equal('GITHUB_TOKEN' in env, false);
  });

  test('withholds the host GITHUB_TOKEN from every app', () => {
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_host';
    try {
      for (const appId of ['world.bitkey.app', 'to.bitkit', 'bisq']) {
        const env = buildScriptExecutionEnv({ publicGithubToken: null, packagesGithubToken: null, bisqGithubToken: null, appId });
        assert.equal('GITHUB_TOKEN' in env, false, appId);
      }
    } finally {
      if (previous === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = previous;
      }
    }
  });

  test('omits GITHUB_TOKEN when there is no token, so spawn() cannot pass "null"', () => {
    const previous = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      assert.equal('GITHUB_TOKEN' in buildScriptExecutionEnv({ packagesGithubToken: null, appId: 'to.bitkit' }), false);
    } finally {
      if (previous !== undefined) process.env.GITHUB_TOKEN = previous;
    }
  });

  test('gives an app not on the token list the public token, never a private one', () => {
    const env = buildScriptExecutionEnv({ publicGithubToken: 'github_pat_public', packagesGithubToken: 'ghp_packages', bisqGithubToken: 'github_pat_bisq', appId: 'world.bitkey.app' });
    assert.equal(env.GITHUB_TOKEN, 'github_pat_public');
  });

  test('gives an unknown app the public token', () => {
    const env = buildScriptExecutionEnv({ publicGithubToken: 'github_pat_public', packagesGithubToken: 'ghp_packages', bisqGithubToken: 'github_pat_bisq' });
    assert.equal(env.GITHUB_TOKEN, 'github_pat_public');
  });

  test('reads the public token from GITHUB_PUBLIC_TOKEN_FILE', () => {
    const previous = process.env.GITHUB_PUBLIC_TOKEN_FILE;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-token-'));
    const file = path.join(dir, 'build-server-gh-public-token');
    fs.writeFileSync(file, 'github_pat_public\n');
    process.env.GITHUB_PUBLIC_TOKEN_FILE = file;
    try {
      assert.equal(readPublicGithubToken(), 'github_pat_public');
      const env = buildScriptExecutionEnv({ appId: 'world.bitkey.app' });
      assert.equal(env.GITHUB_TOKEN, 'github_pat_public');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) {
        delete process.env.GITHUB_PUBLIC_TOKEN_FILE;
      } else {
        process.env.GITHUB_PUBLIC_TOKEN_FILE = previous;
      }
    }
  });

  test('without a public token file, an app not on the list gets no token at all', () => {
    const previous = process.env.GITHUB_PUBLIC_TOKEN_FILE;
    process.env.GITHUB_PUBLIC_TOKEN_FILE = path.join(os.tmpdir(), 'no-such-public-token');
    try {
      assert.equal(readPublicGithubToken(), undefined);
      const env = buildScriptExecutionEnv({ appId: 'world.bitkey.app' });
      assert.equal('GITHUB_TOKEN' in env, false);
    } finally {
      if (previous === undefined) {
        delete process.env.GITHUB_PUBLIC_TOKEN_FILE;
      } else {
        process.env.GITHUB_PUBLIC_TOKEN_FILE = previous;
      }
    }
  });

  test('every app on the token list has a site listing', () => {
    const root = new URL('../../../', import.meta.url);
    for (const appId of GITHUB_TOKEN_APP_IDS) {
      const found = ['_mobile', '_desktop'].some(dir => fs.existsSync(new URL(`${dir}/${appId}.md`, root)));
      assert.ok(found, `${appId} has no _mobile or _desktop listing`);
    }
  });

  test('passes through NIX_SSL_CERT_FILE from the host environment', () => {
    const previous = process.env.NIX_SSL_CERT_FILE;
    process.env.NIX_SSL_CERT_FILE = '/etc/ssl/certs/ca-certificates.crt';
    try {
      const env = buildScriptExecutionEnv();
      assert.equal(env.NIX_SSL_CERT_FILE, '/etc/ssl/certs/ca-certificates.crt');
    } finally {
      if (previous === undefined) {
        delete process.env.NIX_SSL_CERT_FILE;
      } else {
        process.env.NIX_SSL_CERT_FILE = previous;
      }
    }
  });
});
