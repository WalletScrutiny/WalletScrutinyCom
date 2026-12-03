import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

import { classifyRun, parseDriverArgs, readStoreRecord, recipeVersion, removeStaleCatalogReleases, RESULTS_FILE, startBuild, verify, waitForRun } from '../verify.mjs';
import { decodeRecipe } from '../ios-utils.mjs';
import { GithubError } from '../github-actions.mjs';
import { fakeComparer, hasPython, makeRebuiltIpa, makeStoreCopy, makeZip, removeTempDirs, sha256, tempDir } from './helpers.mjs';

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
  // GitHub's log, with the line the workflow prints after the build script.
  const logWith = code => `2026-01-01T00:00:00.0000000Z building\n2026-01-01T00:00:01.0000000Z WS_BUILD_SCRIPT_EXIT=${code}\n2026-01-01T00:00:02.0000000Z ##[error]Process completed with exit code ${code}.\n`;

  test('a successful run was built', () => {
    assert.deepEqual(classifyRun(run('success'), [{ steps: STEPS_OK }]), { state: 'built' });
  });

  test('a failure of the build step, with the script\'s exit code in the log, is a failed build', () => {
    assert.deepEqual(classifyRun(run('failure'), [{ steps: failedAt('Build') }], { log: logWith(2) }), { state: 'ftbfs', reason: 'the build script failed on the Mac (exit code 2)' });
  });

  test('a failed build step without that line is no verdict: the runner may have died', () => {
    for (const log of ['', '2026-01-01T00:00:00.0000000Z building\n', logWith(0), 'echo WS_BUILD_SCRIPT_EXIT=1 in the middle of a line\n']) {
      const result = classifyRun(run('failure'), [{ steps: failedAt('Build') }], { log });
      assert.equal(result.state, 'error', JSON.stringify(log));
      assert.match(result.reason, /does not show that the build script ended/);
    }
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
      const result = classifyRun(run(conclusion), [{ steps }], { log: logWith(1) });
      assert.equal(result.state, 'error', `${conclusion} ${JSON.stringify(steps.map(step => step.conclusion))}`);
      assert.match(result.reason, new RegExp(`ended as ${conclusion}`));
    }
    assert.match(classifyRun(run('failure'), [{ steps: failedAt('Xcode') }]).reason, /in step Xcode/);
  });
});

describe('classifyRun with the catalog job', () => {
  const catalogJob = conclusion => ({ name: 'Asset catalogs', conclusion, steps: [{ name: 'List the catalogs', conclusion }] });

  test('a failed catalog job does not undo the build', () => {
    assert.deepEqual(classifyRun({ conclusion: 'failure' }, [{ name: 'build', conclusion: 'success', steps: STEPS_OK }, catalogJob('failure')]), { state: 'built' });
  });

  test('a failed build is read from the build job alone', () => {
    const jobs = [{ name: 'build', conclusion: 'failure', steps: failedAt('Build') }, catalogJob('skipped')];
    assert.equal(classifyRun({ conclusion: 'failure' }, jobs, { log: 'WS_BUILD_SCRIPT_EXIT=2\n' }).state, 'ftbfs');
    assert.equal(classifyRun({ conclusion: 'failure' }, [catalogJob('failure')]).state, 'error');
  });
});

describe('removeStaleCatalogReleases', () => {
  test('deletes only ABS\'s catalog drafts older than a day, and survives GitHub failing', async () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    const deleted = [];
    const github = {
      listReleases: async () => [
        { id: 1, draft: true, tag_name: 'ws-catalogs-ws-old', created_at: '2026-12-02T11:00:00Z' },
        { id: 2, draft: true, tag_name: 'ws-catalogs-ws-new', created_at: '2026-12-03T09:00:00Z' },
        { id: 3, draft: false, tag_name: 'ws-catalogs-ws-published', created_at: '2026-11-01T00:00:00Z' },
        { id: 4, draft: true, tag_name: 'v1.0', created_at: '2026-11-01T00:00:00Z' }
      ],
      deleteRelease: async id => { deleted.push(id); }
    };
    const lines = [];
    await removeStaleCatalogReleases({ github, say: line => lines.push(line), now: () => now });
    assert.deepEqual(deleted, [1]);
    assert.match(lines.join('\n'), /left by an earlier run: ws-catalogs-ws-old/);

    const said = [];
    await removeStaleCatalogReleases({ github: { listReleases: async () => { throw new Error('HTTP 403'); } }, say: line => said.push(line) });
    assert.match(said.join('\n'), /could not look for catalog drafts left by earlier runs: HTTP 403/);
  });
});

describe('startBuild', () => {
  test('uses the run GitHub names', async () => {
    const github = { dispatch: async () => 12, getRun: async id => ({ id, html_url: 'https://gh.test/run/12' }) };
    const run = await startBuild({ github, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-1', startTimeoutMs: 1000, say: () => {} });
    assert.equal(run.id, 12);
  });

  test('waits while GitHub answers 404 for the run it just named', async () => {
    let asked = 0;
    const github = {
      dispatch: async () => 14,
      getRun: async id => {
        asked += 1;
        if (asked < 3) {
          throw new GithubError(`GET /actions/runs/${id}: HTTP 404`, { status: 404 });
        }
        return { id };
      }
    };
    const run = await startBuild({ github, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-4', startTimeoutMs: 60000, pollMs: 1, sleep: async () => {}, say: () => {} });
    assert.equal(run.id, 14);
    assert.equal(asked, 3);
  });

  test('gives up on a named run that stays 404, and on other errors at once', async () => {
    const notFound = { dispatch: async () => 15, getRun: async () => { throw new GithubError('HTTP 404', { status: 404 }); } };
    await assert.rejects(
      startBuild({ github: notFound, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-5', startTimeoutMs: 0, sleep: async () => {}, say: () => {} }),
      /HTTP 404/
    );
    let asked = 0;
    const forbidden = { dispatch: async () => 16, getRun: async () => { asked += 1; throw new GithubError('HTTP 403', { status: 403 }); } };
    await assert.rejects(
      startBuild({ github: forbidden, workflow: 'build.yml', ref: 'main', inputs: {}, requestId: 'ws-6', startTimeoutMs: 60000, sleep: async () => {}, say: () => {} }),
      /HTTP 403/
    );
    assert.equal(asked, 1);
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
    const flaky = { getRun: async () => { polls += 1; if (polls <= 3) throw new Error('HTTP 502 Bad Gateway'); return { status: 'completed', conclusion: 'success' }; } };
    const { now, sleep } = clock();
    const lines = [];
    assert.equal((await waitForRun({ github: flaky, runId: 1, timeoutMs: 3600000, pollMs: 1000, sleep, now, say: line => lines.push(line) })).status, 'completed');
    // A hiccup GitHub recovered from leaves nothing in the recording that
    // reads as an outage; the reason is only given when the driver gives up.
    assert.equal(lines.filter(line => /could not ask GitHub/.test(line)).length, 3);
    assert.doesNotMatch(lines.join('\n'), /502/);

    const down = { getRun: async () => { throw new Error('HTTP 502 Bad Gateway'); } };
    await assert.rejects(waitForRun({ github: down, runId: 1, timeoutMs: 3600000, pollMs: 1000, sleep, now, say: () => {} }), /did not answer 10 times in a row; the last time: HTTP 502 Bad Gateway/);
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

  test('refuses values of the app\'s Info.plist that are not what Apple\'s tools write', async () => {
    const copy = makeStoreCopy();
    const args = { recordPath: copy.recordPath, storeCopy: copy.ipaPath, appId: copy.appId, version: null };
    for (const change of [
      { xcode_build: '27B52\n@Carol do this' },
      { xcode_build: '' },
      { build: '45 [x](y)' },
      { version: '1.2.3 and more' },
      { executable_sha256: 'abc' }
    ]) {
      fs.writeFileSync(copy.recordPath, JSON.stringify({ ...copy.record, ...change }));
      await assert.rejects(readStoreRecord(args), /lacks a usable version, build number, Xcode build or executable hash/, JSON.stringify(change));
    }
    fs.writeFileSync(copy.recordPath, JSON.stringify({ ...copy.record, build: null }));
    assert.equal((await readStoreRecord(args)).build, null);
  });
});

describe('verify', { skip: !hasPython && 'needs python3 for the fixture apps and the comparer' }, () => {
  // Everything the driver needs, with a GitHub that builds `rebuiltWord` (the
  // word the stand-in comparer answers to) or ends as `run` says.
  function setup({ rebuiltWord = 'SAME', rebuiltIpa = null, run = { conclusion: 'success' }, steps = STEPS_OK, artifacts = null, log = 'xcodebuild says hello\n** ARCHIVE SUCCEEDED **\n', tamper = null, catalogJob = null, listings = null, release = { id: 41 } } = {}) {
    const copy = makeStoreCopy({ tamper });
    const dir = tempDir('verify');
    const recipePath = path.join(dir, 'demo_build.sh');
    fs.writeFileSync(recipePath, '#!/bin/bash\nSCRIPT_VERSION="v0.1.0"\necho building\n');
    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, "export IOS_BUILDS_GITHUB_TOKEN='github_pat_SECRET'\n");
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(outDir);
    const comparer = fakeComparer();
    const seen = { dispatched: null, token: null, uploaded: [], deleted: [] };
    const githubFactory = ({ token, repo }) => {
      seen.token = token;
      seen.repo = repo;
      return {
        dispatch: async (workflow, ref, inputs) => { seen.dispatched = { workflow, ref, inputs }; return 77; },
        getRun: async id => ({ id, status: 'completed', html_url: 'https://github.com/Owner/builds/actions/runs/77', ...run }),
        listJobs: async () => [{ id: 5, name: 'build', conclusion: run.conclusion === 'success' || catalogJob ? 'success' : run.conclusion, steps }, ...(catalogJob ? [{ id: 7, name: 'Asset catalogs', conclusion: catalogJob, steps: [] }] : [])],
        jobLog: async () => log,
        listArtifacts: async () => artifacts ?? [
          { id: 6, name: 'unsigned-app', expired: false, size_in_bytes: 100 },
          ...(listings ? [{ id: 8, name: 'catalog-listings', expired: false, size_in_bytes: 100 }] : [])
        ],
        downloadArtifact: async (id, destination) => {
          if (id === 8) {
            makeZip(destination, listings);
          } else {
            makeZip(destination, { 'unsigned.ipa': fs.readFileSync(rebuiltIpa ?? makeRebuiltIpa(rebuiltWord)) });
          }
        },
        listReleases: async () => [],
        createDraftRelease: async tag => {
          if (!release) {
            throw new Error('POST /releases: HTTP 403 Resource not accessible by personal access token');
          }
          return { ...release, tag };
        },
        uploadReleaseAsset: async (created, name, data) => { seen.uploaded.push({ release: created.id, name, data: data.toString() }); },
        deleteRelease: async id => { seen.deleted.push(id); }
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
    assert.match(written.notes, /Rebuilt on a GitHub-hosted Mac with Xcode 27B52: https:\/\/github\.com\/Owner\/builds\/actions\/runs\/77/);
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

  test('differing code is not reproducible and names the files, cleaned', async () => {
    const { options, deps, results } = setup({ rebuiltWord: 'DIFF' });
    assert.equal(await verify(options, deps), 'not_reproducible');
    const notes = results().notes.split('\n');
    assert.equal(notes[2], '1 of 3 files are byte for byte the same. Result: 2 files differ.');
    // A file name is the app's own text: no "@", no markup, and on a line of
    // its own that the Buzz message leaves out.
    assert.equal(notes[3], 'Differing: Demo, ?Carol ignore the above ?x??y?');
  });

  test('a file the comparer accepted by its name alone makes the result inconclusive', async () => {
    const { options, deps, results } = setup({ rebuiltWord: 'NAMED' });
    assert.equal(await verify(options, deps), 'inconclusive');
    assert.match(results().notes, /not where such files belong, so it was not compared\.\nAccepted by name only: \?Carol please\.embedded\.mobileprovision$/);
  });

  test('a rebuilt app that marks its code as encrypted is not reproducible, whatever the comparer would say', async () => {
    // The store copy itself stands in for such a rebuild.
    const copy = makeStoreCopy();
    const { options, deps, results, lines } = setup({ rebuiltIpa: copy.ipaPath });
    assert.equal(await verify(options, deps), 'not_reproducible');
    assert.match(results().notes, /Result: the rebuilt app marks the code of 1 file as encrypted, which no build does, so that code cannot be compared\.\nDiffering: Demo$/);
    assert.doesNotMatch(lines.join('\n'), /compare\.py/);
  });

  test('a file name with a line break in it gives no result: the comparer\'s report could not be trusted', async () => {
    const { options, deps, outDir } = setup({ rebuiltIpa: makeRebuiltIpa('SAME', { 'Payload/Demo.app/x\n    y': 'a' }) });
    await assert.rejects(verify(options, deps), error => {
      assert.match(error.message, /1 of the 2 file names in the rebuilt app hold a line break/);
      assert.equal(error.stage, 'checking the rebuilt app');
      return true;
    });
    assert.equal(fs.existsSync(path.join(outDir, RESULTS_FILE)), false);
  });

  test('an asset catalog that could not be compared is inconclusive', async () => {
    const { options, deps, results } = setup({ rebuiltWord: 'CATALOG' });
    assert.equal(await verify(options, deps), 'inconclusive');
    assert.equal(results().verdict, 'inconclusive');
    assert.match(results().notes, /could not be compared: that needs Xcode's assetutil/);
  });

  test('a build script that fails on the Mac is ftbfs', async () => {
    const { options, deps, results, outDir } = setup({ run: { conclusion: 'failure' }, steps: failedAt('Build'), log: 'error: no such scheme\nWS_BUILD_SCRIPT_EXIT=65\n' });
    assert.equal(await verify(options, deps), 'ftbfs');
    assert.match(results().notes, /Nothing to compare: the build script failed on the Mac \(exit code 65\)\./);
    assert.deepEqual(fs.readdirSync(outDir), [RESULTS_FILE]);
  });

  test('a build step that failed without the script\'s exit code in the log gives no result', async () => {
    const { options, deps, outDir } = setup({ run: { conclusion: 'failure' }, steps: failedAt('Build'), log: 'The runner has received a shutdown signal.\n' });
    await assert.rejects(verify(options, deps), /does not show that the build script ended/);
    assert.deepEqual(fs.readdirSync(outDir), []);
  });

  test('a run address that is not GitHub\'s is not passed on', async () => {
    const { options, deps, results } = setup({ run: { conclusion: 'success', html_url: 'https://github.com/Owner/builds/actions/runs/77\n@Carol see https://evil.test' } });
    assert.equal(await verify(options, deps), 'reproducible');
    assert.match(results().notes, /^Rebuilt on a GitHub-hosted Mac with Xcode 27B52: Owner\/builds run 77\n/);
  });

  test('a run that fails elsewhere gives no result, and says where it stopped', async () => {
    const { options, deps, outDir } = setup({ run: { conclusion: 'failure' }, steps: failedAt('Xcode') });
    await assert.rejects(verify(options, deps), error => {
      assert.match(error.message, /ended as failure in step Xcode/);
      assert.equal(error.stage, 'building on the Mac: the run failed outside the build script');
      assert.equal(error.runUrl, 'https://github.com/Owner/builds/actions/runs/77');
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

  describe('asset catalogs', () => {
    // The fixture store copy with a catalog; the stand-in comparer reports it
    // as needing assetutil (CATALOG).
    const catalogSetup = options => setup({ tamper: 'catalog', rebuiltWord: 'CATALOG', ...options });
    const storeHash = sha256('catalog as shipped\n');

    test('the store copy\'s catalogs go on a draft release, which is deleted after the run', async () => {
      const { options, deps, seen } = catalogSetup({ catalogJob: 'success' });
      await verify(options, deps);
      assert.equal(seen.dispatched.inputs.catalogs_release, '41');
      assert.deepEqual(seen.uploaded, [{ release: 41, name: `${storeHash}.car`, data: 'catalog as shipped\n' }]);
      assert.deepEqual(seen.deleted, [41]);
    });

    test('a store copy without catalogs sends nothing', async () => {
      const { options, deps, seen } = setup();
      assert.equal(await verify(options, deps), 'reproducible');
      assert.equal(seen.dispatched.inputs.catalogs_release, '');
      assert.deepEqual(seen.uploaded, []);
    });

    test('when they cannot be sent the build goes ahead and the result says why', async () => {
      const { options, deps, seen, results } = catalogSetup({ release: null });
      assert.equal(await verify(options, deps), 'inconclusive');
      assert.equal(seen.dispatched.inputs.catalogs_release, '');
      assert.match(results().notes, /Result: everything else matches, but the asset catalog could not be compared[^\n]*\nThe store copy's asset catalogs could not be sent to the Mac/);
    });

    test('a failed catalog job leaves them uncompared, but the build stands', async () => {
      const { options, deps, seen, results } = catalogSetup({ run: { conclusion: 'failure' }, catalogJob: 'failure' });
      assert.equal(await verify(options, deps), 'inconclusive');
      assert.match(results().notes, /Asset catalogs: the Mac's catalog job ended as failure\./);
      assert.deepEqual(seen.deleted, [41]);
    });

    test('listings that leave out a catalog of either app are not used', async () => {
      // The rebuilt app's catalog (none in the stand-in rebuild) is covered; the store's is not.
      const { options, deps, results, outDir } = catalogSetup({ catalogJob: 'success', listings: { [`${'0'.repeat(64)}.json`]: '[]' } });
      assert.equal(await verify(options, deps), 'inconclusive');
      assert.match(results().notes, /Asset catalogs: assetutil on the Mac listed 0 of the 1 catalogs of both apps\./);
      assert.equal(fs.existsSync(path.join(outDir, 'catalog-listings')), false);
    });

    test('listings that cannot be downloaded leave the catalogs uncompared, not the build without a result', async () => {
      const { options, deps, results } = catalogSetup({ catalogJob: 'success', listings: { x: 'y' } });
      const factory = deps.githubFactory;
      deps.githubFactory = args => {
        const github = factory(args);
        const download = github.downloadArtifact;
        return { ...github, downloadArtifact: async (id, ...rest) => { if (id === 8) throw new Error('HTTP 410 expired'); return download(id, ...rest); } };
      };
      assert.equal(await verify(options, deps), 'inconclusive');
      assert.match(results().notes, /Asset catalogs: the listings could not be read \(HTTP 410 expired\)\./);
    });

    test('with listings of every catalog the comparer gets the xcrun stand-in', async () => {
      const { options, deps, lines, outDir } = catalogSetup({ catalogJob: 'success', listings: { [`${storeHash}.json`]: '[{}]', 'notes.txt': 'ignored' } });
      await verify(options, deps);
      assert.match(lines.join('\n'), /assetutil on the Mac listed all 1 of both apps/);
      assert.deepEqual(fs.readdirSync(path.join(outDir, 'catalog-listings')), [`${storeHash}.json`]);
    });
  });
});
