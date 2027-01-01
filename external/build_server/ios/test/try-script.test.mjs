import '../../test/setup.mjs';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { removeTempDirs, tempDir } from './helpers.mjs';

// The wrapper a sudo rule allows. A stand-in `node` first on PATH takes the
// driver's place: it records its arguments and writes a result.
const WRAPPER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'try-script.sh');

afterEach(removeTempDirs);

function setup() {
  const home = tempDir('try-home');
  const bin = tempDir('try-bin');
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$@" > "$HOME/args"',
    'while [[ $# -gt 0 ]]; do [[ $1 == --out ]] && out=$2; shift; done',
    'printf "result: reproducible\\n" > "$out/COMPARISON_RESULTS.yaml"',
    'echo driver ran'
  ].join('\n'), { mode: 0o755 });
  const copy = path.join(home, 'ios-store-copies', 'com.example.wallet', '1.2.3');
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'com.example.wallet-1.2.3.ipa'), 'ipa');
  fs.writeFileSync(path.join(copy, 'record.json'), JSON.stringify({ version: '1.2.3', xcode_build: '27B52', executable_sha256: 'ab'.repeat(32) }));
  const run = (args, input = '') => spawnSync(WRAPPER, args, {
    encoding: 'utf8',
    input,
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home }
  });
  return { home, run };
}

describe('try-script.sh', () => {
  test('lists the store copies with their executable hash', () => {
    const { run } = setup();
    const listed = run(['list']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(listed.stdout.trim(), `com.example.wallet  1.2.3  27B52  ${'ab'.repeat(32)}`);
  });

  test('verify hands the script from stdin to the driver and prints the result', () => {
    const { home, run } = setup();
    const ran = run(['verify', 'com.example.wallet', '1.2.3'], 'SCRIPT_VERSION="v0.1.0"\n');
    assert.equal(ran.status, 0, ran.stderr);
    const out = ran.stdout.match(/^Output folder: (\/tmp\/ios-try\.\w+)$/m)[1];
    try {
      assert.match(ran.stdout, /driver ran/);
      assert.match(ran.stdout, /result: reproducible/);
      assert.equal(fs.readFileSync(path.join(out, 'build.sh'), 'utf8'), 'SCRIPT_VERSION="v0.1.0"\n');
      assert.equal(fs.readFileSync(path.join(out, 'output.log'), 'utf8'), 'driver ran\n');
      assert.equal((fs.statSync(out).mode & 0o777), 0o755);
      assert.deepEqual(fs.readFileSync(path.join(home, 'args'), 'utf8').trim().split('\n').slice(1), [
        '--app-id', 'com.example.wallet', '--version', '1.2.3',
        '--recipe', path.join(out, 'build.sh'),
        '--binary', path.join(home, 'ios-store-copies', 'com.example.wallet', '1.2.3', 'com.example.wallet-1.2.3.ipa'),
        '--out', out
      ]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  test('mac hands the script from stdin to the Mac driver, without a store copy', () => {
    const { home, run } = setup();
    const ran = run(['mac', 'gocoin', '1.12.3', '17F42'], 'SCRIPT_VERSION="v0.4.0"\n');
    assert.equal(ran.status, 0, ran.stderr);
    const out = ran.stdout.match(/^Output folder: (\/tmp\/ios-try\.\w+)$/m)[1];
    try {
      assert.equal(fs.readFileSync(path.join(out, 'build.sh'), 'utf8'), 'SCRIPT_VERSION="v0.4.0"\n');
      assert.equal(fs.readFileSync(path.join(out, 'output.log'), 'utf8'), 'driver ran\n');
      const [driver, ...args] = fs.readFileSync(path.join(home, 'args'), 'utf8').trim().split('\n');
      assert.equal(path.basename(driver), 'mac.mjs');
      assert.deepEqual(args, ['--name', 'gocoin', '--version', '1.12.3', '--xcode', '17F42', '--recipe', path.join(out, 'build.sh'), '--out', out]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  test('refuses arguments that could reach other files, before running anything', () => {
    const { home, run } = setup();
    for (const args of [
      ['verify', '../com.example.wallet', '1.2.3'],
      ['verify', 'com.example.wallet', '../1.2.3'],
      ['verify', 'com.example.wallet', '1.2..3'],
      ['verify', 'com.example.wallet', '/1.2.3'],
      ['verify', 'com.example.wallet', '1.2.4'],
      ['verify', 'com.example.wallet', '1.2.3', '--recipe'],
      ['mac', '../gocoin', '1.12.3', '17F42'],
      ['mac', '--out', '1.12.3', '17F42'],
      ['mac', 'g'.repeat(61), '1.12.3', '17F42'],
      ['mac', 'gocoin', '1'.repeat(41), '17F42'],
      ['mac', 'gocoin', '/1.12.3', '17F42'],
      ['mac', 'gocoin', '1.12.3', '26.5'],
      ['mac', 'gocoin', '1.12.3'],
      ['mac', 'gocoin', '1.12.3', '17F42', '--recipe'],
      ['download', 'com..example'],
      ['download', '-com.example'],
      ['download', 'com.example.wallet'],
      ['shell'],
      []
    ]) {
      const ran = run(args, 'echo\n');
      assert.equal(ran.status, 2, `${args.join(' ')}: ${ran.stdout}`);
    }
    assert.equal(fs.existsSync(path.join(home, 'args')), false);
  });

  test('clean removes the try folders', () => {
    const { run } = setup();
    const ran = run(['verify', 'com.example.wallet', '1.2.3'], 'echo\n');
    const out = ran.stdout.match(/^Output folder: (\/tmp\/ios-try\.\w+)$/m)[1];
    assert.equal(fs.existsSync(out), true);
    assert.equal(run(['clean']).status, 0);
    assert.equal(fs.existsSync(out), false);
  });

  test('clean leaves a file and a link with the name alone', () => {
    const { run } = setup();
    const target = tempDir('try-target');
    const stamp = `${process.pid}${Date.now()}`;
    const file = `/tmp/ios-try.file${stamp}`;
    const link = `/tmp/ios-try.link${stamp}`;
    fs.writeFileSync(file, 'x');
    fs.symlinkSync(target, link);
    try {
      assert.equal(run(['clean']).status, 0);
      assert.equal(fs.existsSync(file), true);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.existsSync(target), true);
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(link, { force: true });
    }
  });

  test('clean does not fail when there is no try folder', () => {
    const { run } = setup();
    assert.equal(run(['clean']).status, 0);
    const again = run(['clean']);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stderr, '');
  });

  test('one try at a time', () => {
    const { home, run } = setup();
    const holder = spawnSync('flock', [path.join(home, '.ios-try.lock'), WRAPPER, 'verify', 'com.example.wallet', '1.2.3'], {
      encoding: 'utf8', input: 'echo\n', env: { PATH: process.env.PATH, HOME: home }
    });
    assert.equal(holder.status, 2);
    assert.match(holder.stderr, /another try is running/);
  });

  test('a value from the app cannot reach the terminal as a control sequence', () => {
    const { home, run } = setup();
    const record = path.join(home, 'ios-store-copies', 'com.example.wallet', '1.2.3', 'record.json');
    fs.writeFileSync(record, JSON.stringify({ xcode_build: '27B\u001b]0;x\u000752', executable_sha256: 5 }));
    const listed = run(['list']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(listed.stdout.trim(), 'com.example.wallet  1.2.3  27B]0;x52  5');
  });

  test('refuses an empty script', () => {
    const { home, run } = setup();
    const ran = run(['verify', 'com.example.wallet', '1.2.3'], '');
    assert.equal(ran.status, 2);
    assert.match(ran.stderr, /empty/);
    assert.equal(fs.existsSync(path.join(home, 'args')), false);
    assert.match(run(['mac', 'gocoin', '1.12.3', '17F42'], '').stderr, /empty/);
    assert.equal(fs.existsSync(path.join(home, 'args')), false);
  });
});
