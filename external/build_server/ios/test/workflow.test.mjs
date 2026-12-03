import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

import { IOS_ARTIFACT_FILE, IOS_ARTIFACT_NAME, IOS_BUILD_STEP_NAME, IOS_BUILD_TIMEOUT_MINUTES, IOS_BUILDS_RUNNER, IOS_BUILDS_WORKFLOW, IOS_CATALOG_ARTIFACT_NAME, IOS_CATALOG_JOB_NAME } from '../config.mjs';
import { QUEUE_TIMEOUT_HOURS } from '../../config/config.mjs';
import { classifyRun, workflowInputs } from '../verify.mjs';
import { makeZip, removeTempDirs, sha256, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

// The workflow lives in another repository, so nothing but this test keeps it
// and the driver in step.
const workflow = yaml.load(fs.readFileSync(new URL('../workflow/build.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.build;
const catalogs = workflow.jobs.catalogs;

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

  test('gives the build job no permission and no input pasted into a script', () => {
    assert.deepEqual(workflow.permissions, {});
    assert.equal(job.permissions, undefined);
    for (const step of [...job.steps, ...catalogs.steps].filter(found => found.run)) {
      assert.doesNotMatch(step.run, /\$\{\{/, step.name);
    }
  });

  test('the catalog job runs after the build, only with a release, and is named as the driver expects', () => {
    assert.equal(catalogs.name, IOS_CATALOG_JOB_NAME);
    assert.equal(catalogs.needs, 'build');
    assert.match(catalogs.if, /inputs\.catalogs_release != ''/);
    assert.equal(catalogs['runs-on'], '${{ inputs.runner }}');
    // Drafts are only visible with push access; nothing else is granted.
    assert.deepEqual(catalogs.permissions, { contents: 'write' });
    // The token reaches the one step that downloads the store's catalogs.
    const withToken = catalogs.steps.filter(step => JSON.stringify(step).includes('github.token'));
    assert.deepEqual(withToken.map(step => step.name), ['Download the store copy\'s catalogs']);
    const download = catalogs.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    assert.equal(download.with.name, IOS_ARTIFACT_NAME);
    const upload = catalogs.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(upload.with.name, IOS_CATALOG_ARTIFACT_NAME);
    for (const step of catalogs.steps.filter(found => found.uses)) {
      assert.match(step.uses, /@[0-9a-f]{40}$/);
    }
  });

  test('the listing step names each listing after its catalog\'s SHA-256 and skips what assetutil cannot read', { skip: process.platform === 'win32' }, () => {
    const list = catalogs.steps.find(step => step.name === 'List the catalogs');
    const temp = tempDir('catalogs');
    fs.mkdirSync(path.join(temp, 'rebuilt'));
    makeZip(path.join(temp, 'rebuilt', 'unsigned.ipa'), {
      'Payload/Demo.app/Assets.car': 'built',
      'Payload/Demo.app/Style.bundle/Assets.car': 'unreadable',
      'Payload/Demo.app/Other.car': 'not a catalog the comparer reads'
    });
    fs.mkdirSync(path.join(temp, 'store'));
    fs.writeFileSync(path.join(temp, 'store', `${sha256('shipped')}.car`), 'shipped');
    // Stand-ins for Xcode's tools: assetutil lists a catalog as its content.
    const bin = path.join(temp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'xcodebuild'), '#!/bin/sh\necho Xcode 27.1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'xcrun'), '#!/bin/sh\ngrep -q unreadable "$3" && exit 1\nprintf \'[{"of":"%s"}]\' "$(cat "$3")"\n', { mode: 0o755 });
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', list.run], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp }
    });
    assert.equal(result.status, 0, result.stderr);
    const listings = fs.readdirSync(path.join(temp, 'listings')).sort();
    assert.deepEqual(listings, [`${sha256('built')}.json`, `${sha256('shipped')}.json`].sort());
    assert.equal(fs.readFileSync(path.join(temp, 'listings', `${sha256('shipped')}.json`), 'utf8'), '[{"of":"shipped"}]');
    assert.match(result.stdout, /::warning::assetutil could not read the catalog [0-9a-f]{64}/);
    // Paths in the app are its own text and stay out of the log.
    assert.doesNotMatch(result.stdout, /Style\.bundle/);
  });

  test('ends before the driver stops waiting, and the driver before the queue kills it', () => {
    // Both jobs, with time left to wait for two runners.
    assert.ok(job['timeout-minutes'] + catalogs['timeout-minutes'] + 20 <= IOS_BUILD_TIMEOUT_MINUTES);
    // After the build come the download of the app and the comparison, up to
    // 30 minutes each.
    assert.ok(IOS_BUILD_TIMEOUT_MINUTES + 60 < QUEUE_TIMEOUT_HOURS * 60);
  });
});
