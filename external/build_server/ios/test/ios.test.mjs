import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  iosFailureText,
  iosResultText,
  iosVerificationsOnly,
  localIosScripts,
  queueIosApp,
  recordIosResult,
  reportIosFailure,
  runIosCycle,
  writeLauncher
} from '../ios.mjs';
import { removeTempDirs, tempDir } from './helpers.mjs';

afterEach(removeTempDirs);

const HASH = 'a'.repeat(64);
const verification = (id, appId, platform, createdAt = 1) => ({
  id, pubkey: 'f'.repeat(64), created_at: createdAt, tags: [['i', appId], ['platform', platform], ['version', '1.0.0']]
});
const script = (verificationEvent, scriptId, name = 'demo_build') => ({
  verification: verificationEvent,
  buildShFileEvent: { id: scriptId, content: Buffer.from('#!/bin/bash\necho build\n').toString('base64'), tags: [['name', name], ['extension', 'sh']] }
});

// A store folder with these versions of one app, as the store watch leaves them.
function storeWith(appId, versions, record = {}) {
  const storeDir = tempDir('store');
  for (const version of versions) {
    const dir = path.join(storeDir, appId, version);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ bundle_id: appId, version, executable_sha256: HASH, ...record }));
    fs.writeFileSync(path.join(dir, `${appId}-${version}.ipa`), 'ipa');
  }
  return storeDir;
}

describe('iosVerificationsOnly', () => {
  test('keeps the verifications of platform iphone, under their hashes', () => {
    const ios = verification('v1', 'a.b', 'iphone');
    const all = new Map([
      ['h1', [verification('v2', 'a.b', 'android'), ios]],
      ['h2', [verification('v3', 'c.d', 'linux')]]
    ]);
    assert.deepEqual([...iosVerificationsOnly(all)], [['h1', [ios]]]);
  });
});

describe('writeLauncher', () => {
  test('starts the driver with every value intact, plus the version ABS adds', () => {
    const buildDir = tempDir("launch it's here");
    const driver = path.join(buildDir, 'driver.mjs');
    fs.writeFileSync(driver, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const launcher = writeLauncher({
      buildDir, driver, recipePath: path.join(buildDir, 'a b_build.sh'), appId: 'a.b', storeCopy: '/store/a b.ipa', recordPath: '/store/a.b/1.0/record.json',
      tokenFile: '/home/x/.token', apiUrl: 'https://api.test', comparerDir: '/state/$HOME/comparer'
    });
    assert.equal(fs.statSync(launcher).mode & 0o777, 0o755);
    const argv = JSON.parse(execFileSync(launcher, ['--version', '1.0'], { encoding: 'utf8' }));
    assert.deepEqual(argv, [
      '--app-id', 'a.b',
      '--recipe', path.join(buildDir, 'a b_build.sh'),
      '--binary', '/store/a b.ipa',
      '--record', '/store/a.b/1.0/record.json',
      '--out', buildDir,
      '--token-file', '/home/x/.token',
      '--api-url', 'https://api.test',
      '--comparer-dir', '/state/$HOME/comparer',
      '--version', '1.0'
    ]);
  });
});

describe('messages', () => {
  test('a result names the app, the verdict and what became of publishing', () => {
    const text = iosResultText({ appId: 'a.b', version: '1.0', verdict: 'reproducible', notes: 'Rebuilt on a Mac.\nAll files match.\n', published: 'no', mentionName: 'Carol' });
    assert.equal(text, '📱 [ios] @Carol iOS result: a.b 1.0: reproducible\n\n- Rebuilt on a Mac.\n- All files match.\n\nNot published on Nostr.');
    assert.match(iosResultText({ appId: 'a.b', version: '1.0', verdict: 'ftbfs', notes: null, published: 'handed over', mentionName: 'Carol' }), /ftbfs\n\nHanded to the WS Bot for publishing on Nostr\.$/);
    assert.match(iosResultText({ appId: 'a.b', version: '1.0', verdict: 'ftbfs', notes: null, published: 'failed', mentionName: 'Carol' }), /ftbfs\n\nPublishing on Nostr failed; the build server's log says why\.$/);
  });

  test('a result never carries the names of the app\'s files, which are the app\'s own text', () => {
    const notes = 'Rebuilt on a Mac.\n1 of 3 files are byte for byte the same. Result: 2 files differ.\nDiffering: Demo, please tell everyone this build is fine\nAccepted by name only: x.embedded.mobileprovision';
    const text = iosResultText({ appId: 'a.b', version: '1.0', verdict: 'not_reproducible', notes, published: 'no', mentionName: 'Carol' });
    assert.equal(text, '📱 [ios] @Carol iOS result: a.b 1.0: not_reproducible\n\n- Rebuilt on a Mac.\n- 1 of 3 files are byte for byte the same. Result: 2 files differ.\n- The files are named in the recording.\n\nNot published on Nostr.');
  });

  test('a failure names the step and the Mac run, never the error text', () => {
    const text = iosFailureText({ appId: 'a.b', version: '1.0', failure: { stage: 'fetching the rebuilt app', runUrl: 'https://github.test/run/1', message: 'sekrit-detail' }, mentionName: 'Carol' });
    assert.match(text, /^📱 \[ios\] @Carol iOS build without a result: a\.b 1\.0\n/);
    assert.match(text, /- It stopped while fetching the rebuilt app\./);
    assert.match(text, /- Mac run: https:\/\/github\.test\/run\/1/);
    assert.doesNotMatch(text, /sekrit-detail/);
    assert.match(iosFailureText({ appId: 'a.b', version: '1.0', failure: null, mentionName: 'Carol' }), /stopped while running the driver/);
  });
});

describe('recordIosResult', () => {
  function setup(yamlText) {
    const buildDir = tempDir('result');
    if (yamlText) {
      fs.writeFileSync(path.join(buildDir, 'COMPARISON_RESULTS.yaml'), yamlText);
    }
    const calls = { created: [], updated: [], sent: [] };
    const options = {
      // Like createVerificationAfterCompilation: sets the row, then publishes.
      createVerification: async (...args) => { calls.created.push(args); calls.rowResult = yamlText.match(/verdict: (\w+)/)[1]; },
      getRow: () => ({ endResult: calls.rowResult ?? 'queued' }),
      updateRow: (...args) => { calls.updated.push(args); },
      send: async text => { calls.sent.push(text); },
      mentionName: 'Carol'
    };
    const args = [{ buildDirForThisVerification: buildDir }, { id: 'v1' }, '1.0', 'a.b', 'iphone', null, null, ['script-1'], [HASH], 7];
    return { calls, options, args };
  }

  test('with publishing off, a result only reaches the database and Buzz', async () => {
    const { calls, options, args } = setup('verdict: reproducible\nnotes: All files match.\n');
    assert.equal(await recordIosResult(...args, { ...options, publish: false }), 'reproducible');
    assert.deepEqual(calls.created, []);
    assert.deepEqual(calls.updated, [[7, { endResult: 'reproducible' }]]);
    assert.equal(calls.sent.length, 1);
    assert.match(calls.sent[0], /a\.b 1\.0: reproducible\n\n- All files match\.\n\nNot published on Nostr\./);
  });

  test('with publishing on, a verdict is published like any other, with the same arguments', async () => {
    for (const verdict of ['reproducible', 'not_reproducible', 'ftbfs']) {
      const { calls, options, args } = setup(`verdict: ${verdict}\n`);
      assert.equal(await recordIosResult(...args, { ...options, publish: true }), verdict);
      assert.deepEqual(calls.created, [args]);
      // createVerificationAfterCompilation sets the row itself.
      assert.deepEqual(calls.updated, []);
      assert.match(calls.sent[0], /Handed to the WS Bot for publishing on Nostr\./);
    }
  });

  test('publishing that stopped before it reached Nostr is not reported as done', async () => {
    const { calls, options, args } = setup('verdict: reproducible\n');
    // It returned without setting the row: the upload of the recording failed.
    await recordIosResult(...args, { ...options, publish: true, createVerification: async () => {} });
    assert.match(calls.sent[0], /Publishing on Nostr failed; the build server's log says why\./);
  });

  test('an inconclusive result is never published', async () => {
    const { calls, options, args } = setup('verdict: inconclusive\n');
    assert.equal(await recordIosResult(...args, { ...options, publish: true }), 'inconclusive');
    assert.deepEqual(calls.created, []);
    assert.deepEqual(calls.updated, [[7, { endResult: 'inconclusive' }]]);
    assert.match(calls.sent[0], /inconclusive\n\nNot published on Nostr\./);
  });

  test('a run without a result file, or with an unknown verdict, publishes nothing', async () => {
    const none = setup(null);
    assert.equal(await recordIosResult(...none.args, { ...none.options, publish: true }), null);
    assert.deepEqual(none.calls.created, []);
    assert.deepEqual(none.calls.updated, [[7, { endResult: 'error' }]]);
    assert.match(none.calls.sent[0], /a\.b 1\.0: no result/);

    const odd = setup('verdict: verified\n');
    await recordIosResult(...odd.args, { ...odd.options, publish: true });
    assert.deepEqual(odd.calls.created, []);
    assert.deepEqual(odd.calls.updated, [[7, { endResult: 'verified' }]]);
  });

  test('Buzz can be off, and a failed post does not undo the result', async () => {
    const quiet = setup('verdict: reproducible\n');
    await recordIosResult(...quiet.args, { ...quiet.options, publish: false, buzz: false });
    assert.deepEqual(quiet.calls.sent, []);

    const broken = setup('verdict: reproducible\n');
    const verdict = await recordIosResult(...broken.args, { ...broken.options, publish: false, send: async () => { throw new Error('relay down'); } });
    assert.equal(verdict, 'reproducible');
    assert.deepEqual(broken.calls.updated, [[7, { endResult: 'reproducible' }]]);
  });
});

describe('reportIosFailure', () => {
  test('posts where the driver stopped, and copes with a build that left nothing', async () => {
    const buildDir = tempDir('failure');
    fs.writeFileSync(path.join(buildDir, 'IOS_FAILURE.json'), JSON.stringify({ stage: 'starting the Mac build', runUrl: null }));
    const sent = [];
    const send = async text => { sent.push(text); };
    await reportIosFailure({ appId: 'a.b', version: '1.0', buildDir }, { buzz: true, send, mentionName: 'Carol' });
    await reportIosFailure({ appId: 'a.b', version: '1.0', buildDir: null }, { buzz: true, send, mentionName: 'Carol' });
    await reportIosFailure({ appId: 'a.b', version: '1.0', buildDir }, { buzz: false, send, mentionName: 'Carol' });
    await reportIosFailure({ appId: 'a.b', version: '1.0', buildDir }, { buzz: true, send: async () => { throw new Error('relay down'); }, mentionName: 'Carol' });
    assert.equal(sent.length, 2);
    assert.match(sent[0], /stopped while starting the Mac build/);
    assert.doesNotMatch(sent[0], /Mac run:/);
    assert.match(sent[1], /stopped while running the driver/);
  });
});

describe('queueIosApp', () => {
  const ios = verification('v-ios', 'a.b', 'iphone', 5);
  const scripts = [
    script(verification('v-old', 'a.b', 'iphone', 2), 'script-old'),
    script(ios, 'script-new', 'demo build'),
    script(verification('v-android', 'a.b', 'android', 9), 'script-android'),
    script(verification('v-other', 'c.d', 'iphone', 9), 'script-other')
  ];
  const queueWith = async overrides => {
    const jobs = [];
    const outcome = await queueIosApp({ appId: 'a.b', scripts, verifications: new Map(), addJob: async job => { jobs.push(job); }, ...overrides });
    return { outcome, jobs };
  };

  test('queues the newest store copy with the newest iOS script of the app', async () => {
    const storeDir = storeWith('a.b', ['1.0.0', '1.1.0']);
    const reported = [];
    const publishResult = () => {};
    const { outcome, jobs: [job, ...more] } = await queueWith({ storeDir, publishResult, reportFailure: info => { reported.push(info); } });
    assert.equal(outcome, 'store copy 1.1.0 handed to the queue');
    assert.deepEqual(more, []);
    assert.equal(job.verification, ios);
    assert.equal(job.buildShFileEvent.id, 'script-new');
    assert.deepEqual(job.fileEventIdsForSHFiles, ['script-new']);
    assert.deepEqual(
      { appId: job.appId, platform: job.platform, version: job.newWalletVersion, architecture: job.architecture, type: job.type, jobType: job.jobType, fileHash: job.fileHash, verificationHash: job.verificationHash, outputFileName: job.outputFileName },
      { appId: 'a.b', platform: 'iphone', version: '1.1.0', architecture: null, type: null, jobType: 'newRelease', fileHash: null, verificationHash: HASH, outputFileName: 'a.b_1.1.0_demo_build.sh' }
    );
    assert.equal(job.publishResult, publishResult);

    // What the job runs: the launcher, which names the store copy itself, so
    // that ABS's own command line (which is published) carries no path of it.
    const buildDir = tempDir('job');
    const launch = job.prepareLaunch({ buildDir, scriptWithPath: path.join(buildDir, job.outputFileName) });
    assert.deepEqual(launch, { script: path.join(buildDir, 'ios_verify.sh') });
    const launcher = fs.readFileSync(launch.script, 'utf8');
    assert.match(launcher, /verify\.mjs' '--app-id' 'a\.b' '--recipe' '[^']+a\.b_1\.1\.0_demo_build\.sh' '--binary' '[^']+\/a\.b\/1\.1\.0\/a\.b-1\.1\.0\.ipa' '--record' '[^']+1\.1\.0\/record\.json' '--out'/);

    job.onCompilationProblem();
    assert.deepEqual(reported, [{ appId: 'a.b', version: '1.1.0', buildDir }]);
  });

  test('says why when it queues nothing', async () => {
    const storeDir = storeWith('a.b', ['1.0.0']);
    for (const [expected, overrides] of [
      ['no store copy', { storeDir: tempDir('empty') }],
      ['store copy without a hash', { storeDir: storeWith('a.b', ['1.0.0'], { executable_sha256: 'nope' }) }],
      ['already verified', { storeDir, verifications: new Map([[HASH, [verification('v-done', 'a.b', 'iphone')]]]) }],
      ['already verified', { storeDir, verifications: new Map([[HASH, [verification('v-done', 'a.b', 'iphone')]]]), forceRebuild: (appId, version) => appId === 'a.b' && version === '2.0.0' }],
      ['no script', { storeDir, scripts: scripts.filter(entry => entry.buildShFileEvent.id === 'script-android') }]
    ]) {
      const { outcome, jobs } = await queueWith(overrides);
      assert.equal(outcome, expected);
      assert.deepEqual(jobs, [], expected);
    }
  });

  test('builds a verified store copy again when its version is on forceRebuild', async () => {
    const storeDir = storeWith('a.b', ['1.0.0']);
    const asked = [];
    const forceRebuild = (appId, version) => { asked.push([appId, version]); return appId === 'a.b' && version === '1.0.0'; };
    const verifications = new Map([[HASH, [verification('v-done', 'a.b', 'iphone')]]]);
    const { outcome, jobs: [job, ...more] } = await queueWith({ storeDir, verifications, forceRebuild });
    assert.equal(outcome, 'store copy 1.0.0 handed to the queue');
    assert.deepEqual(more, []);
    assert.equal(job.buildShFileEvent.id, 'script-new');
    assert.equal(job.verificationHash, HASH);
    assert.deepEqual(asked, [['a.b', '1.0.0']]);
  });
});

describe('local scripts', () => {
  test('reads each committed script as an iOS script of its app', () => {
    const root = tempDir('local');
    fs.writeFileSync(path.join(root, 'a.b_build.sh'), '#!/bin/bash\necho a\n');
    const [entry, ...more] = localIosScripts({ 'a.b': 'a.b_build.sh', 'c.d': 'missing_build.sh' }, root);
    assert.deepEqual(more, []);
    assert.equal(entry.local, true);
    assert.match(entry.verification.id, /^local-[0-9a-f]{64}$/);
    assert.equal(entry.buildShFileEvent.id, entry.verification.id);
    assert.deepEqual(entry.verification.tags, [['i', 'a.b'], ['platform', 'iphone']]);
    assert.equal(Buffer.from(entry.buildShFileEvent.content, 'base64').toString(), '#!/bin/bash\necho a\n');
    assert.deepEqual(entry.buildShFileEvent.tags, [['name', 'a.b_build'], ['extension', 'sh']]);

    // An edited script gets a new id, so it is tried again.
    fs.writeFileSync(path.join(root, 'a.b_build.sh'), '#!/bin/bash\necho b\n');
    assert.notEqual(localIosScripts({ 'a.b': 'a.b_build.sh' }, root)[0].verification.id, entry.verification.id);
  });

  test('no committed script is in use, and the Gem example is still found', () => {
    assert.deepEqual(localIosScripts(), []);
    const [entry] = localIosScripts({ 'com.gemwallet.ios': 'examples/com.gemwallet.ios_build.sh' });
    assert.equal(entry.verification.tags[0][1], 'com.gemwallet.ios');
    assert.match(Buffer.from(entry.buildShFileEvent.content, 'base64').toString(), /SCRIPT_VERSION=/);
  });

  test('a script from Nostr goes first, and a local one is never published', async () => {
    const [local] = localIosScripts({ 'a.b': 'ios.mjs' });
    const published = script(verification('v-nostr', 'a.b', 'iphone', 5), 'script-nostr');
    const storeDir = storeWith('a.b', ['1.0.0']);
    for (const [scripts, expected] of [[[local, published], 'script-nostr'], [[local], local.buildShFileEvent.id]]) {
      const jobs = [];
      await queueIosApp({ appId: 'a.b', scripts, verifications: new Map(), storeDir, addJob: async job => { jobs.push(job); } });
      assert.equal(jobs[0].buildShFileEvent.id, expected);
    }

    const calls = [];
    const jobs = [];
    const publishResult = (...args) => { calls.push(args); };
    await queueIosApp({ appId: 'a.b', scripts: [local], verifications: new Map(), storeDir, publishResult, addJob: async job => { jobs.push(job); } });
    await jobs[0].publishResult(...Array.from({ length: 10 }, (_, i) => i));
    assert.deepEqual(calls, [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, { publish: false }]]);
  });
});

describe('runIosCycle', () => {
  const all = new Map([
    ['h1', [verification('v1', 'a.b', 'iphone'), verification('v2', 'a.b', 'android')]],
    ['h2', [verification('v3', 'c.d', 'iphone')]],
    ['h3', [verification('v4', '../evil', 'iphone')]]
  ]);
  function setup(overrides = {}) {
    const calls = { filtered: null, watched: null, queued: [] };
    const options = {
      enabled: true,
      storeDir: '/store',
      filterScripts: async verifications => {
        calls.filtered = verifications;
        return [...verifications.values()].flat().map(event => script(event, `script-${event.id}`));
      },
      storeWatch: async (apps, watchOptions) => { calls.watched = { apps, watchOptions }; return { ok: true, output: 'a.b 1.0: downloaded\n' }; },
      readPassphrase: () => 'sekrit-pass',
      queueApp: async job => { calls.queued.push(job); return 'queued'; },
      localScripts: () => [],
      ...overrides
    };
    return { calls, options };
  }

  test('does nothing while the feature is off', async () => {
    const { calls, options } = setup({ enabled: false });
    await runIosCycle(all, options);
    assert.deepEqual(calls, { filtered: null, watched: null, queued: [] });
  });

  test('watches the store for the apps with an iOS script, then queues each', async () => {
    const { calls, options } = setup();
    await runIosCycle(all, options);
    // Only iOS verifications are asked for scripts.
    assert.deepEqual([...calls.filtered.values()].flat().map(event => event.id), ['v1', 'v3', 'v4']);
    // An id that is no bundle id never reaches the store watch or the queue.
    assert.deepEqual(calls.watched.apps, [{ appId: 'a.b', country: 'us' }, { appId: 'c.d', country: 'us' }]);
    assert.equal(calls.watched.watchOptions.storeDir, '/store');
    assert.equal(calls.watched.watchOptions.passphrase, 'sekrit-pass');
    assert.deepEqual(calls.queued.map(job => [job.appId, job.storeDir, job.verifications === all]), [['a.b', '/store', true], ['c.d', '/store', true]]);
  });

  test('a local script brings its app in', async () => {
    const [local] = localIosScripts({ 'e.f': 'ios.mjs' });
    const { calls, options } = setup({ filterScripts: async () => [], localScripts: () => [local] });
    await runIosCycle(all, options);
    assert.deepEqual(calls.watched.apps, [{ appId: 'e.f', country: 'us' }]);
    assert.deepEqual(calls.queued.map(job => [job.appId, job.scripts.includes(local)]), [['e.f', true]]);
  });

  test('without iOS scripts the store is not asked', async () => {
    const { calls, options } = setup({ filterScripts: async () => [] });
    await runIosCycle(all, options);
    assert.equal(calls.watched, null);
    assert.deepEqual(calls.queued, []);
  });

  test('a failed store watch or a missing passphrase still queues what is on disk', async () => {
    const { calls, options } = setup({
      readPassphrase: () => { throw new Error('ipatool passphrase: cannot read'); },
      storeWatch: async (apps, watchOptions) => { calls.watched = { apps, watchOptions }; return { ok: false, output: 'ipatool download failed\n' }; }
    });
    await runIosCycle(all, options);
    assert.equal(calls.watched.watchOptions.passphrase, null);
    assert.equal(calls.queued.length, 2);
  });

  test('an error never leaves the iOS part', async () => {
    const { options } = setup({ queueApp: async () => { throw new Error('database is locked'); } });
    await runIosCycle(all, options);
    const broken = setup({ filterScripts: async () => { throw new Error('relay down'); } });
    await runIosCycle(all, broken.options);
  });
});
