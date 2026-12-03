import '../../test/setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import yaml from 'js-yaml';

import { IOS_ARTIFACT_FILE, IOS_ARTIFACT_NAME, IOS_BUILD_STEP_NAME, IOS_BUILD_TIMEOUT_MINUTES, IOS_BUILDS_RUNNER, IOS_BUILDS_WORKFLOW } from '../config.mjs';
import { QUEUE_TIMEOUT_HOURS } from '../../config/config.mjs';
import { workflowInputs } from '../verify.mjs';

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
    assert.ok(IOS_BUILD_TIMEOUT_MINUTES < QUEUE_TIMEOUT_HOURS * 60);
  });
});
