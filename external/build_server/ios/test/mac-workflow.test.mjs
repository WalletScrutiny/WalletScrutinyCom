import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import * as jsYaml from 'js-yaml';
import { v4Compat } from '../../../../scripts/yamlV4Compat.mjs';

import { IOS_BUILD_STEP_NAME, IOS_BUILD_TIMEOUT_MINUTES, MAC_ARTIFACT_NAME, MAC_BUILDS_RUNNER, MAC_BUILDS_WORKFLOW } from '../config.mjs';
import { filesInLog, macWorkflowInputs } from '../mac.mjs';
import { classifyRun } from '../verify.mjs';
import { removeTempDirs, sha256, tempDir } from './helpers.mjs';

const yaml = v4Compat(jsYaml);

afterEach(removeTempDirs);

const read = name => fs.readFileSync(new URL(`../workflow/${name}`, import.meta.url), 'utf8');
const workflow = yaml.load(read('mac.yml'));
const job = workflow.jobs.build;
const stepNamed = name => job.steps.find(step => step.name === name);
const noBash = { skip: process.platform === 'win32' && 'needs bash' };

// GitHub runs a step with bash -eo pipefail and puts a timestamp before every line.
function runStep(script, env) {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { encoding: 'utf8', env });
  const out = result.stdout + result.stderr;
  return { status: result.status, out, log: out.split('\n').map(line => `2026-01-01T00:00:00.0000000Z ${line}`).join('\n') };
}

// Stand-ins for the Mac's tools; the steps' own logic runs as it is.
function standIns(tools) {
  const bin = tempDir('mac-bin');
  for (const [name, body] of Object.entries(tools)) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return `${bin}:${process.env.PATH}`;
}

describe('workflow/build.yml', () => {
  // The iOS builds must not change by accident. When this file changes on
  // purpose, it also has to be copied to the builds repository; then put its
  // new hash here.
  test('is still the file that runs in the builds repository', () => {
    assert.equal(sha256(read('build.yml')), '93031d6b3bef708d5c015de44a39108a4c6e0f54440748b51ce9dca505928827');
  });
});

describe('workflow/mac.yml', () => {
  test('is the file the driver starts, and only a dispatch starts it', () => {
    assert.equal(MAC_BUILDS_WORKFLOW, 'mac.yml');
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  });

  test('takes exactly the inputs the driver sends', () => {
    const sent = macWorkflowInputs({ name: 'demo', version: '1.2.3', xcodeBuild: '17F42', recipe: Buffer.from('#!/bin/sh\n'), requestId: 'ws-test' });
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), Object.keys(sent).sort());
    assert.ok(Object.values(sent).every(value => typeof value === 'string'));
  });

  test('has its runner fixed in the file, so a run cannot be sent to a paid or self-hosted one', () => {
    assert.equal(job['runs-on'], MAC_BUILDS_RUNNER);
    assert.equal(MAC_BUILDS_RUNNER, 'macos-26-intel');
  });

  test('gives the job no permission, no secret and no input pasted into a script', () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(Object.keys(workflow.jobs), ['build']);
    assert.equal(job.permissions, undefined);
    assert.doesNotMatch(read('mac.yml'), /secrets\.|github\.token|GITHUB_TOKEN/);
    for (const step of job.steps.filter(found => found.run)) {
      assert.doesNotMatch(step.run, /\$\{\{/, step.name);
    }
  });

  test('names the run, the build step and the artifact as the driver expects', () => {
    assert.match(workflow['run-name'], /\$\{\{ inputs\.request_id \}\}/);
    assert.equal(job.steps.filter(step => step.name === IOS_BUILD_STEP_NAME).length, 1);
    const actions = job.steps.filter(step => step.uses);
    assert.equal(actions.length, 1);
    assert.match(actions[0].uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
    assert.equal(actions[0].with.name, MAC_ARTIFACT_NAME);
    assert.ok(job['timeout-minutes'] < IOS_BUILD_TIMEOUT_MINUTES);
  });

  test('checks the build script against its hash before it runs', { skip: (process.platform === 'win32' || spawnSync('shasum', ['--version']).status !== 0) && 'needs bash and shasum' }, () => {
    const recipe = Buffer.from('#!/bin/bash\necho "it is $1"\n');
    const { recipe: encoded, recipe_sha256: hash } = macWorkflowInputs({ name: 'demo', version: '1', xcodeBuild: '17F42', recipe, requestId: 'x' });
    // GNU base64 and the Mac's take --decode both.
    const run = recipeSha256 => {
      const temp = tempDir('mac-recipe');
      return { temp, ...runStep(stepNamed('Build script').run, { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_ENV: path.join(temp, 'env'), RECIPE: encoded, RECIPE_SHA256: recipeSha256 }) };
    };
    const good = run(hash);
    assert.equal(good.status, 0, good.out);
    assert.deepEqual(fs.readFileSync(path.join(good.temp, 'ws', 'recipe_build.sh')), recipe);
    assert.notEqual(run('0'.repeat(64)).status, 0);
  });

  test('the build step says how the script ended, in the words the driver reads', noBash, () => {
    const build = recipe => {
      const work = tempDir('mac-step');
      fs.mkdirSync(path.join(work, 'source'));
      fs.writeFileSync(path.join(work, 'recipe_build.sh'), `#!/bin/bash\n${recipe}\n`, { mode: 0o755 });
      return runStep(stepNamed(IOS_BUILD_STEP_NAME).run, { PATH: process.env.PATH, WORK: work, APP_VERSION: '1.2.3' });
    };
    const failed = build('echo "args: $*"; exit 3');
    assert.equal(failed.status, 3);
    assert.match(failed.log, /args: --version 1\.2\.3 --output \S+\/output/);
    const failedJobs = [{ steps: [{ name: IOS_BUILD_STEP_NAME, conclusion: 'failure' }] }];
    assert.equal(classifyRun({ conclusion: 'failure' }, failedJobs, { log: failed.log }).state, 'ftbfs');
    const built = build('true');
    assert.equal(built.status, 0);
    assert.match(built.log, /WS_BUILD_SCRIPT_EXIT=0$/m);
  });

  test('the package step prints the hash of every file, in the words the driver reads, and takes plain files only', { skip: (process.platform === 'win32' || spawnSync('shasum', ['--version']).status !== 0) && 'needs bash and shasum' }, () => {
    const pack = leave => {
      const work = tempDir('mac-package');
      const output = path.join(work, 'output');
      fs.mkdirSync(output);
      leave(output);
      const ran = runStep(stepNamed('Package').run, {
        PATH: standIns({ xcodebuild: 'echo Xcode 26.5', sw_vers: 'echo 26.0' }),
        WORK: work, GITHUB_STEP_SUMMARY: path.join(work, 'summary.md'), APP_NAME: 'demo', APP_VERSION: '1', RECIPE_SHA256: 'x'
      });
      return { ...ran, files: fs.readdirSync(path.join(work, 'files')).sort() };
    };
    const write = names => output => names.forEach(name => fs.writeFileSync(path.join(output, name), `data of ${name}`));

    const packed = pack(write(['client-amd64', 'client-arm64']));
    assert.equal(packed.status, 0, packed.out);
    assert.deepEqual(packed.files, ['client-amd64', 'client-arm64']);
    assert.deepEqual(filesInLog(packed.log), packed.files.map(name => ({ name, sha256: sha256(`data of ${name}`) })));

    for (const [label, leave] of [
      ['nothing', () => {}],
      ['a hidden file', write(['client', '.hidden'])],
      ['a name with a space', write(['a b'])],
      ['a name with a line break', write(['a\nWS_FILE_SHA256=x'])],
      ['a folder', output => fs.mkdirSync(path.join(output, 'Demo.app'))],
      ['a link', output => fs.symlinkSync('/etc/passwd', path.join(output, 'client'))]
    ]) {
      const refused = pack(leave);
      assert.notEqual(refused.status, 0, label);
      assert.match(refused.out, /::error::/, label);
      assert.deepEqual(refused.files, [], label);
    }
  });

  test('the Xcode step takes the Xcode with the asked build number, and no other', noBash, () => {
    const apps = tempDir('mac-apps');
    for (const [name, build] of [['Xcode_26.4', '17E1'], ['Xcode_26.5', '17F42']]) {
      fs.mkdirSync(path.join(apps, `${name}.app`, 'Contents', 'Developer'), { recursive: true });
      fs.writeFileSync(path.join(apps, `${name}.app`, 'Contents', 'Developer', 'build'), build);
    }
    fs.symlinkSync(path.join(apps, 'Xcode_26.5.app'), path.join(apps, 'Xcode.app'));
    const select = wanted => {
      const env = path.join(tempDir('mac-env'), 'env');
      const ran = runStep(stepNamed('Xcode').run.replaceAll('/Applications', apps), {
        PATH: standIns({ xcodebuild: 'echo "Xcode 26"; echo "Build version $(cat "$DEVELOPER_DIR/build" 2>/dev/null)"', sudo: 'echo "sudo $*"' }),
        GITHUB_ENV: env, XCODE_BUILD: wanted
      });
      return { ...ran, env: fs.existsSync(env) ? fs.readFileSync(env, 'utf8') : '' };
    };
    const found = select('17F42');
    assert.equal(found.status, 0, found.out);
    assert.equal(found.env.trim(), `DEVELOPER_DIR=${path.join(apps, 'Xcode_26.5.app')}/Contents/Developer`);
    const missing = select('17F4');
    assert.notEqual(missing.status, 0);
    assert.match(missing.out, /::error::Xcode build 17F4 is not installed/);
  });
});
