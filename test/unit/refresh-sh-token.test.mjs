import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// refresh.sh: the GitHub token reaches only the three steps that ask GitHub,
// through their environment, never as an argument (GitLab #1049).

const refreshSh = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../refresh.sh');
const TOKEN = 'test-token-not-real';
const GITHUB_STEPS = ['scripts/removedCheck.mjs', 'scripts/refreshDesktop.mjs', 'scripts/refreshHardware.mjs'];

// Runs refresh.sh in an empty folder with stand-ins for every program it
// starts. Each stand-in records its name, arguments and GITHUB_TOKEN.
function runRefresh({ args = [], envToken } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-sh-'));
  try {
    const bin = path.join(dir, 'bin');
    const cwd = path.join(dir, 'cwd');
    const record = path.join(dir, 'record');
    fs.mkdirSync(bin);
    fs.mkdirSync(cwd);
    const standIn = name => `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' '${name}' "$(echo "$*" | tr '\\n\\t' '  ')" "\${GITHUB_TOKEN-<unset>}" >> '${record}'\n`;
    for (const name of ['node', 'npm', 'git']) {
      fs.writeFileSync(path.join(bin, name), standIn(name), { mode: 0o755 });
    }
    for (const name of ['refreshResults.sh', 'updateImages.sh']) {
      fs.writeFileSync(path.join(cwd, name), standIn(name), { mode: 0o755 });
    }
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    delete env.GITHUB_TOKEN;
    delete env.PPQ_API_KEY;
    if (envToken !== undefined) env.GITHUB_TOKEN = envToken;
    const run = spawnSync('bash', [refreshSh, ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return fs.readFileSync(record, 'utf8').trim().split('\n').map(line => {
      const [program, argv, token] = line.split('\t');
      return { program, argv, token };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const stepsWithToken = steps => steps.filter(step => step.token !== '<unset>').map(step => step.argv.split(' ')[0]);

for (const [name, options] of [
  ['-g', { args: ['-g', TOKEN] }],
  ['GITHUB_TOKEN', { envToken: TOKEN }],
]) {
  test(`refresh.sh with ${name}: only the three GitHub steps get the token, in their environment`, () => {
    const steps = runRefresh(options);
    assert.ok(steps.some(step => step.program === 'npm'), 'npm install ran');
    assert.ok(steps.length > GITHUB_STEPS.length + 5, `too few steps recorded: ${steps.length}`);
    for (const step of steps) {
      assert.ok(!step.argv.includes(TOKEN), `token on a command line: ${step.program} ${step.argv}`);
    }
    assert.deepEqual(stepsWithToken(steps), GITHUB_STEPS);
    for (const step of steps.filter(step => step.token !== '<unset>')) {
      assert.equal(step.token, TOKEN);
    }
  });
}

test('refresh.sh: -g wins over GITHUB_TOKEN', () => {
  const steps = runRefresh({ args: ['-g', TOKEN], envToken: 'other-token-not-real' });
  assert.deepEqual(stepsWithToken(steps), GITHUB_STEPS);
  assert.ok(steps.every(step => step.token === '<unset>' || step.token === TOKEN));
});

test('refresh.sh without a token: desktop and hardware are skipped, no step gets a token', () => {
  const steps = runRefresh();
  const started = steps.map(step => step.argv.split(' ')[0]);
  assert.ok(started.includes('scripts/removedCheck.mjs'));
  assert.ok(!started.includes('scripts/refreshDesktop.mjs'));
  assert.ok(!started.includes('scripts/refreshHardware.mjs'));
  // The removed check gets an empty GITHUB_TOKEN, which it reads as "no token".
  assert.deepEqual(steps.filter(step => step.token !== '<unset>' && step.token !== '').length, 0);
});
