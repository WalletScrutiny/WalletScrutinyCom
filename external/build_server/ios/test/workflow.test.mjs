import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import * as jsYaml from 'js-yaml';
import { v4Compat } from '../../../../scripts/yamlV4Compat.mjs';

import { IOS_ARTIFACT_FILE, IOS_ARTIFACT_NAME, IOS_BUILD_STEP_NAME, IOS_BUILD_TIMEOUT_MINUTES, IOS_BUILDS_RUNNER, IOS_BUILDS_WORKFLOW } from '../config.mjs';
import { QUEUE_TIMEOUT_HOURS } from '../../config/config.mjs';
import { classifyRun, workflowInputs } from '../verify.mjs';
import { removeTempDirs, tempDir } from './helpers.mjs';

const yaml = v4Compat(jsYaml);

afterEach(removeTempDirs);

// The workflow lives in another repository, so nothing but this test keeps it
// and the driver in step.
const workflow = yaml.load(fs.readFileSync(new URL('../workflow/build.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.build;

describe('workflow/build.yml', () => {
  test('is the file the driver starts', () => {
    assert.equal(IOS_BUILDS_WORKFLOW, 'build.yml');
    assert.ok(workflow.on.workflow_dispatch);
  });

  test('takes exactly the inputs the driver sends', () => {
    const sent = workflowInputs({
      appId: 'info.example.demo',
      record: { version: '1.2.3', build: '45', xcode_build: '27B52' },
      recipe: Buffer.from('#!/bin/sh\n'),
      requestId: 'ws-test',
      runner: IOS_BUILDS_RUNNER
    });
    const declared = workflow.on.workflow_dispatch.inputs;
    assert.deepEqual(Object.keys(declared).sort(), Object.keys(sent).sort());
    // GitHub refuses a dispatch with an input that is not a string.
    assert.ok(Object.values(sent).every(value => typeof value === 'string'));
    assert.equal(declared.runner.default, IOS_BUILDS_RUNNER);
  });

  test('only runs on the runners it lists, so a run cannot be sent to a paid or self-hosted one', () => {
    const { runner } = workflow.on.workflow_dispatch.inputs;
    assert.equal(runner.type, 'choice');
    assert.ok(runner.options.includes(IOS_BUILDS_RUNNER));
    assert.equal(job['runs-on'], '${{ inputs.runner }}');
  });

  test('the build step says how the script ended, in the words the driver reads', { skip: process.platform === 'win32' }, () => {
    const build = job.steps.find(step => step.name === IOS_BUILD_STEP_NAME);
    const runStep = recipe => {
      const work = tempDir('step');
      fs.mkdirSync(path.join(work, 'source'));
      fs.mkdirSync(path.join(work, 'output'));
      fs.writeFileSync(path.join(work, 'recipe_build.sh'), `#!/bin/bash\n${recipe}\n`, { mode: 0o755 });
      // GitHub runs a step with bash -eo pipefail.
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', build.run], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, WORK: work, APP_VERSION: '1.2.3', BUILD_NUMBER: '45' }
      });
      // GitHub's log has a timestamp before every line.
      const log = result.stdout.split('\n').map(line => `2026-01-01T00:00:00.0000000Z ${line}`).join('\n');
      return { status: result.status, log };
    };
    const failedRun = { conclusion: 'failure' };
    const failedJobs = [{ steps: [{ name: IOS_BUILD_STEP_NAME, conclusion: 'failure' }] }];

    const failed = runStep('echo "args: $*"; exit 3');
    assert.equal(failed.status, 3);
    assert.match(failed.log, /args: --version 1\.2\.3 --build 45 --output \S+\/output/);
    assert.deepEqual(classifyRun(failedRun, failedJobs, { log: failed.log }), { state: 'ftbfs', reason: 'the build script failed on the Mac (exit code 3)' });

    const built = runStep('true');
    assert.equal(built.status, 0);
    assert.match(built.log, /WS_BUILD_SCRIPT_EXIT=0$/m);

    // A step that failed without that line (the runner died) is no verdict.
    assert.equal(classifyRun(failedRun, failedJobs, { log: built.log.replace(/.*WS_BUILD_SCRIPT_EXIT.*/, '') }).state, 'error');
  });

  test('the package step packs the source\'s entitlements files outside Payload/, and refuses a link', { skip: (process.platform === 'win32' || spawnSync('zip', ['-v']).status !== 0) && 'needs bash and zip' }, () => {
    const packaging = job.steps.find(step => step.name === 'Package');
    const runStep = entries => {
      const work = tempDir('package');
      const output = path.join(work, 'output');
      fs.mkdirSync(path.join(output, 'Demo.app'), { recursive: true });
      fs.writeFileSync(path.join(output, 'Demo.app', 'Demo'), 'code');
      entries(output);
      // Stand-ins for the Mac's tools; the step's own logic runs as it is.
      const bin = path.join(work, 'bin');
      fs.mkdirSync(bin);
      for (const [name, body] of [['PlistBuddy', 'echo Demo'], ['xcodebuild', 'echo Xcode 27.0'], ['sw_vers', 'echo 26.0']]) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      const script = packaging.run.replaceAll('/usr/libexec/PlistBuddy', path.join(bin, 'PlistBuddy'));
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        encoding: 'utf8',
        env: { PATH: `${bin}:${process.env.PATH}`, WORK: work, GITHUB_STEP_SUMMARY: path.join(work, 'summary.md'), APP_ID: 'a', APP_VERSION: '1', BUILD_NUMBER: '1', RECIPE_SHA256: 'x' }
      });
      const listing = spawnSync('unzip', ['-Z1', path.join(work, 'unsigned.ipa')], { encoding: 'utf8' }).stdout;
      return { status: result.status, out: result.stdout + result.stderr, files: listing.split('\n').filter(name => name && !name.endsWith('/')).sort() };
    };

    const packed = runStep(output => fs.writeFileSync(path.join(output, 'Demo.app.entitlements'), '<plist/>'));
    assert.equal(packed.status, 0, packed.out);
    assert.deepEqual(packed.files, ['Entitlements/Demo.app.entitlements', 'Payload/Demo.app/Demo']);

    const none = runStep(() => {});
    assert.equal(none.status, 0, none.out);
    assert.deepEqual(none.files, ['Payload/Demo.app/Demo']);
    assert.match(none.out, /::warning::the build script left no entitlements file/);

    const linked = runStep(output => fs.symlinkSync('/etc/passwd', path.join(output, 'Demo.app.entitlements')));
    assert.notEqual(linked.status, 0);
    assert.match(linked.out, /::error::Demo\.app\.entitlements in the output folder is not a plain file/);
  });

  test('carries the request id in the run title, where the driver looks for it', () => {
    assert.match(workflow['run-name'], /\$\{\{ inputs\.request_id \}\}/);
  });

  test('names the build step and the artifact as the driver expects', () => {
    const names = job.steps.map(step => step.name);
    assert.equal(names.filter(name => name === IOS_BUILD_STEP_NAME).length, 1);
    const upload = job.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(upload.with.name, IOS_ARTIFACT_NAME);
    assert.ok(upload.with.path.endsWith(`/${IOS_ARTIFACT_FILE}`));
    assert.match(upload.uses, /@[0-9a-f]{40}$/);
  });

  test('gives the job no permission and no input pasted into a script', () => {
    assert.deepEqual(workflow.permissions, {});
    for (const step of job.steps.filter(found => found.run)) {
      assert.doesNotMatch(step.run, /\$\{\{/, step.name);
    }
  });

  test('ends before the driver stops waiting, and the driver before the queue kills it', () => {
    assert.ok(job['timeout-minutes'] < IOS_BUILD_TIMEOUT_MINUTES);
    // After the build come the download of the app and the comparison, up to
    // 30 minutes each.
    assert.ok(IOS_BUILD_TIMEOUT_MINUTES + 60 < QUEUE_TIMEOUT_HOURS * 60);
  });
});
