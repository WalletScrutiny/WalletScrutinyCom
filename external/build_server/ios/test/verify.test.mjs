import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

import { classifyRun, parseDriverArgs, readStoreRecord, recipeVersion, RESULTS_FILE, startBuild, verify, waitForRun } from '../verify.mjs';
import { decodeRecipe } from '../ios-utils.mjs';
import { fakeComparer, hasPython, makeStoreCopy, makeZip, removeTempDirs, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

const STEPS_OK = [
  { number: 1, name: 'Build script', status: 'completed', conclusion: 'success' },
  { number: 2, name: 'Xcode', status: 'completed', conclusion: 'success' },
  { number: 3, name: 'Build', status: 'completed', conclusion: 'success' },
  { number: 4, name: 'Package', status: 'completed', conclusion: 'success' }
];
const failedAt = name => STEPS_OK.map(step => (step.name === name ? { ...step, conclusion: 'failure' } : step));

describe('parseDriverArgs', () => {
  test('reads the arguments ABS and its launcher pass', () => {
    assert.deepEqual(parseDriverArgs(['--app-id', 'a.b', '--recipe', '/r.sh', '--record', '/rec.json', '--version', '1.0', '--binary', '/s.ipa']), {
      appId: 'a.b', recipePath: '/r.sh', recordPath: '/rec.json', version: '1.0', storeCopy: '/s.ipa'
    });
  });

  test('refuses an unknown argument and a missing one', () => {
    assert.throws(() => parseDriverArgs(['--app-id', 'a.b', '--recipe', '/r.sh', '--binary', '/s.ipa', '--arch', 'arm64']), /unknown or incomplete argument: --arch/);
    assert.throws(() => parseDriverArgs(['--app-id', 'a.b', '--recipe', '/r.sh']), /--binary is required/);
  });
});

describe('recipeVersion', () => {
  test('reads SCRIPT_VERSION as the other platforms\' scripts set it', () => {
    assert.equal(recipeVersion('#!/bin/bash\nSCRIPT_VERSION="v0.1.0"\necho hi\n'), 'v0.1.0');
    assert.equal(recipeVersion("SCRIPT_VERSION='v2.3.4'\n"), 'v2.3.4');
    assert.equal(recipeVersion('echo SCRIPT_VERSION="v1"\n'), null);
  });
});

describe('classifyRun', () => {
  const run = conclusion => ({ conclusion });
  test('a successful run was built', () => {
    assert.deepEqual(classifyRun(run('success'), [{ steps: STEPS_OK }]), { state: 'built' });
  });

  test('only a failure of the build step is a failed build', () => {
    assert.equal(classifyRun(run('failure'), [{ steps: failedAt('Build') }]).state, 'ftbfs');
  });

  test('any other end is an error, not a verdict about the app', () => {
    for (const [conclusion, steps] of [
      ['failure', failedAt('Xcode')],
      ['failure', failedAt('Package')],
      ['failure', STEPS_OK],
      ['cancelled', STEPS_OK],
      ['timed_out', STEPS_OK.map(step => (step.name === 'Build' ? { ...step, conclusion: 'cancelled' } : step))],
      ['failure', []]
    ]) {
      const result = classifyRun(run(conclusion), [{ steps }]);
      assert.equal(result.state, 'error', `${conclusion} ${JSON.stringify(steps.map(step => step.conclusion))}`);
      assert.match(result.reason, new RegExp(`ended as ${conclusion}`));
    }
    assert.match(classifyRun(run('failure'), [{ steps: failedAt('Xcode') }]).reason, /in step Xcode/);
  });
});

describe('startBuild', () => {
  test('uses the run GitHub names', async () => {
    const github = { dispatch: async () => 12, getRun: async id => ({ id, html_url: 'https://gh.test/run/12' }) };
    const run = await startBuild({ github, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-1', startTimeoutMs: 1000, say: () => {} });
    assert.equal(run.id, 12);
  });

  test('looks the run up by its title when GitHub names none', async () => {
    let asked = 0;
    const github = {
      dispatch: async () => null,
      findRun: async (workflow, marker) => {
        asked += 1;
        return asked < 3 ? null : { id: 13, marker };
      }
    };
    const run = await startBuild({ github, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-2', startTimeoutMs: 60000, pollMs: 1, sleep: async () => {}, say: () => {} });
    assert.deepEqual(run, { id: 13, marker: 'ws-2' });
  });

  test('gives up when the run never shows up', async () => {
    const github = { dispatch: async () => null, findRun: async () => null };
    await assert.rejects(
      startBuild({ github, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-3', startTimeoutMs: 0, sleep: async () => {}, say: () => {} }),
      /did not show up/
    );
  });
});

describe('waitForRun', () => {
  // A clock the fake sleep moves, so hours pass at once.
  function clock() {
    let time = 0;
    return { now: () => time, sleep: async ms => { time += ms; } };
  }

  test('reports each change of state and returns the completed run', async () => {
    const states = ['queued', 'in_progress', 'in_progress', 'completed'];
    const github = { getRun: async () => ({ status: states.shift(), conclusion: 'success' }) };
    const lines = [];
    const { now, sleep } = clock();
    const run = await waitForRun({ github, runId: 1, timeoutMs: 3600000, pollMs: 60000, sleep, now, say: line => lines.push(line) });
    assert.equal(run.status, 'completed');
    assert.deepEqual(lines, ['  queued (0 min)', '  in_progress (1 min)', '  completed after 3 min: success']);
  });

  test('says it is still building every ten minutes', async () => {
    let polls = 0;
    const github = { getRun: async () => ({ status: ++polls > 25 ? 'completed' : 'in_progress', conclusion: 'success' }) };
    const lines = [];
    const { now, sleep } = clock();
    await waitForRun({ github, runId: 1, timeoutMs: 3600000, pollMs: 60000, sleep, now, say: line => lines.push(line) });
    assert.deepEqual(lines, ['  in_progress (0 min)', '  still in_progress (10 min)', '  still in_progress (20 min)', '  completed after 25 min: success']);
  });

  test('survives failed polls and gives up after ten in a row', async () => {
    let polls = 0;
    const flaky = { getRun: async () => { polls += 1; if (polls <= 3) throw new Error('HTTP 502'); return { status: 'completed', conclusion: 'success' }; } };
    const { now, sleep } = clock();
    assert.equal((await waitForRun({ github: flaky, runId: 1, timeoutMs: 3600000, pollMs: 1000, sleep, now, say: () => {} })).status, 'completed');

    const down = { getRun: async () => { throw new Error('HTTP 502'); } };
    await assert.rejects(waitForRun({ github: down, runId: 1, timeoutMs: 3600000, pollMs: 1000, sleep, now, say: () => {} }), /did not answer 10 times in a row/);
  });

  test('gives up at the time limit and says where the run is', async () => {
    const github = { getRun: async () => ({ status: 'in_progress', html_url: 'https://gh.test/run/1' }) };
    const { now, sleep } = clock();
    await assert.rejects(
      waitForRun({ github, runId: 1, timeoutMs: 5 * 60000, pollMs: 60000, sleep, now, say: () => {} }),
      /not done after 5 min; it may still be running: https:\/\/gh\.test\/run\/1/
    );
  });
});

describe('readStoreRecord', { skip: !hasPython && 'needs python3 for the fixture apps' }, () => {
  test('accepts the record of the store copy and refuses another app, version or file', async () => {
    const copy = makeStoreCopy();
    const args = { recordPath: copy.recordPath, storeCopy: copy.ipaPath, appId: copy.appId, version: copy.version };
    assert.equal((await readStoreRecord(args)).executable_sha256, copy.record.executable_sha256);
    assert.equal((await readStoreRecord({ ...args, version: null })).version, '1.2.3');
    await assert.rejects(readStoreRecord({ ...args, appId: 'another.app' }), /the store copy is info\.example\.demo, not another\.app/);
    await assert.rejects(readStoreRecord({ ...args, version: '9.9.9' }), /is version 1\.2\.3, not 9\.9\.9/);
    await assert.rejects(readStoreRecord({ ...args, storeCopy: copy.rebuilt }), /is not the file its record describes/);
  });
});

describe('verify', { skip: !hasPython && 'needs python3 for the fixture apps and the comparer' }, () => {
  // Everything the driver needs, with a GitHub that builds `rebuiltWord` (the
  // word the stand-in comparer answers to) or ends as `run` says.
  function setup({ rebuiltWord = 'SAME', run = { conclusion: 'success' }, steps = STEPS_OK, artifacts = null } = {}) {
    const copy = makeStoreCopy();
    const dir = tempDir('verify');
    const recipePath = path.join(dir, 'demo_build.sh');
    fs.writeFileSync(recipePath, '#!/bin/bash\nSCRIPT_VERSION="v0.1.0"\necho building\n');
    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, "export IOS_BUILDS_GITHUB_TOKEN='github_pat_SECRET'\n");
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(outDir);
    const comparer = fakeComparer();
    const seen = { dispatched: null, token: null };
    const githubFactory = ({ token, repo }) => {
      seen.token = token;
      seen.repo = repo;
      return {
        dispatch: async (workflow, ref, inputs) => { seen.dispatched = { workflow, ref, inputs }; return 77; },
        getRun: async id => ({ id, status: 'completed', html_url: 'https://github.test/Owner/builds/actions/runs/77', ...run }),
        listJobs: async () => [{ id: 5, name: 'build', steps }],
        jobLog: async () => 'xcodebuild says hello\n** ARCHIVE SUCCEEDED **\n',
        listArtifacts: async () => artifacts ?? [{ id: 6, name: 'unsigned-app', expired: false, size_in_bytes: 100 }],
        downloadArtifact: async (id, destination) => { makeZip(destination, { 'unsigned.ipa': rebuiltWord }); }
      };
    };
    const lines = [];
    const options = {
      appId: copy.appId, version: copy.version, recipePath, storeCopy: copy.ipaPath, recordPath: copy.recordPath,
      outDir, tokenFile, comparerDir: path.join(dir, 'comparer'), comparer: comparer.source, repo: 'Owner/builds', pollMs: 1
    };
    const deps = { say: line => lines.push(line), write: chunk => lines.push(chunk), fetchImpl: comparer.fetchImpl, sleep: async () => {}, githubFactory };
    const results = () => yaml.load(fs.readFileSync(path.join(outDir, RESULTS_FILE), 'utf8'));
    return { copy, options, deps, lines, seen, outDir, results };
  }

  test('a matching rebuild is reproducible, filed under the store executable\'s hash', async () => {
    const { copy, options, deps, lines, seen, outDir, results } = setup();
    assert.equal(await verify(options, deps), 'reproducible');

    const written = results();
    assert.equal(written.verdict, 'reproducible');
    assert.equal(written.script_version, 'v0.1.0');
    assert.deepEqual(written.hashes, [copy.record.executable_sha256]);
    assert.match(written.notes, /Rebuilt on a GitHub-hosted Mac with Xcode 27B52: https:\/\/github\.test\/Owner\/builds\/actions\/runs\/77/);
    assert.match(written.notes, /1 of 2 files are byte for byte the same\. Result: every difference is one the App Store or code signing makes\./);

    // What went to the Mac is the script, intact, and what the store copy says.
    const { inputs } = seen.dispatched;
    assert.equal(decodeRecipe(inputs.recipe).toString(), fs.readFileSync(options.recipePath, 'utf8'));
    assert.equal(inputs.app_id, 'info.example.demo');
    assert.equal(inputs.version, '1.2.3');
    assert.equal(inputs.build_number, '45');
    assert.equal(inputs.xcode_build, '27B52');
    assert.match(inputs.request_id, /^ws-[0-9a-f-]{13}$/);
    assert.equal(seen.token, 'github_pat_SECRET');

    // The recording shows the Mac's log and the comparer's report, never the token.
    const output = lines.join('\n');
    assert.match(output, /xcodebuild says hello/);
    assert.match(output, /Demo .* same outside the signature/);
    assert.match(output, /verdict: reproducible/);
    assert.doesNotMatch(output, /github_pat_SECRET/);
    // The downloaded zip is gone; the rebuilt app stays for a look.
    assert.deepEqual(fs.readdirSync(outDir).sort(), [RESULTS_FILE, 'rebuilt.ipa']);
  });

  test('differing code is not reproducible and names the file', async () => {
    const { options, deps, results } = setup({ rebuiltWord: 'DIFF' });
    assert.equal(await verify(options, deps), 'not_reproducible');
    assert.match(results().notes, /Differing: Demo/);
  });

  test('an asset catalog that could not be compared is inconclusive', async () => {
    const { options, deps, results } = setup({ rebuiltWord: 'CATALOG' });
    assert.equal(await verify(options, deps), 'inconclusive');
    assert.equal(results().verdict, 'inconclusive');
    assert.match(results().notes, /could not be compared: that needs Xcode's assetutil/);
  });

  test('a build script that fails on the Mac is ftbfs', async () => {
    const { options, deps, results, outDir } = setup({ run: { conclusion: 'failure' }, steps: failedAt('Build') });
    assert.equal(await verify(options, deps), 'ftbfs');
    assert.match(results().notes, /Nothing to compare: the build script failed on the Mac\./);
    assert.deepEqual(fs.readdirSync(outDir), [RESULTS_FILE]);
  });

  test('a run that fails elsewhere gives no result, and says where it stopped', async () => {
    const { options, deps, outDir } = setup({ run: { conclusion: 'failure' }, steps: failedAt('Xcode') });
    await assert.rejects(verify(options, deps), error => {
      assert.match(error.message, /ended as failure in step Xcode/);
      assert.equal(error.stage, 'building on the Mac: the run failed outside the build script');
      assert.equal(error.runUrl, 'https://github.test/Owner/builds/actions/runs/77');
      return true;
    });
    assert.deepEqual(fs.readdirSync(outDir), []);
  });

  test('a successful run without the artifact, or an app the comparer refuses, gives no result', async () => {
    const missing = setup({ artifacts: [{ id: 1, name: 'other', expired: false, size_in_bytes: 1 }] });
    await assert.rejects(verify(missing.options, missing.deps), error => {
      assert.match(error.message, /no artifact named unsigned-app/);
      assert.equal(error.stage, 'fetching the rebuilt app');
      return true;
    });
    const refused = setup({ rebuiltWord: 'REFUSED' });
    await assert.rejects(verify(refused.options, refused.deps), error => {
      assert.match(error.message, /gave no report/);
      assert.equal(error.stage, 'comparing the rebuilt app with the store copy');
      return true;
    });
    assert.equal(fs.existsSync(path.join(refused.outDir, RESULTS_FILE)), false);
  });

  test('a store copy without pre-encryption hashes is inconclusive without a build', async () => {
    const { copy, options, deps, seen, results } = setup();
    fs.writeFileSync(copy.recordPath, JSON.stringify({ ...copy.record, pre_encryption_hashes: false }));
    assert.equal(await verify(options, deps), 'inconclusive');
    assert.equal(seen.dispatched, null);
    assert.match(results().notes, /carries no pre-encryption hashes/);
  });

  test('a missing token stops before anything is started', async () => {
    const { options, deps, seen } = setup();
    fs.rmSync(options.tokenFile);
    await assert.rejects(verify(options, deps), error => {
      assert.match(error.message, /GitHub token: cannot read/);
      assert.equal(error.stage, 'starting the Mac build');
      return true;
    });
    assert.equal(seen.dispatched, null);
  });
});
