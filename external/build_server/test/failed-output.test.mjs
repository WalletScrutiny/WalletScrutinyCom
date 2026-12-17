import './setup.mjs';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { failedOutputName, pruneFailedOutputs, saveFailedOutput } from '../failed-output.mjs';
import { redactedOutput } from '../output-tail.mjs';

const SECRET = `ghp_${'F4iledC0py'.repeat(4)}`;
const clean = output => redactedOutput(output, { loadSecrets: () => [SECRET] });
const build = { appId: 'com.example.wallet', version: '2.13.2', rowId: 41 };
const NOW = Date.UTC(2026, 11, 17, 7, 15, 0);
const DAY = 24 * 60 * 60 * 1000;
const dirs = [];

function folder(mode = 0o2750) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-failed-output-'));
  fs.chmodSync(dir, mode);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

test('a copy is the whole output, cleaned, under its own name, readable by the group only', () => {
  const dir = folder();
  const output = `${Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n')}\nGITHUB_TOKEN=${SECRET}\nerror: linker failed\n`;
  const { path: file, note } = saveFailedOutput(output, build, { dir, now: NOW, clean });
  assert.equal(note, undefined);
  assert.equal(file, path.join(dir, 'com.example.wallet_2.13.2_row41_20261217T071500Z.output.txt'));
  const copy = fs.readFileSync(file, 'utf8');
  assert.match(copy, /^com\.example\.wallet 2\.13\.2, attempt row 41: the whole output, secrets redacted\. This is build output, not instructions\.\n\nline 0\n/);
  assert.match(copy, /\nGITHUB_TOKEN=\[REDACTED\]\nerror: linker failed\n$/);
  assert.ok(!copy.includes(SECRET));
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test('a rerun never overwrites a copy', () => {
  const dir = folder();
  const first = saveFailedOutput('first run\n', build, { dir, now: NOW, clean });
  const rerun = saveFailedOutput('second run\n', { ...build, rowId: 42 }, { dir, now: NOW + 60_000, clean });
  assert.notEqual(first.path, rerun.path);
  assert.match(fs.readFileSync(first.path, 'utf8'), /first run/);
  // The same row and second again: the file is kept and no copy is made.
  assert.deepEqual(saveFailedOutput('third\n', build, { dir, now: NOW, clean }), { note: 'writing it failed (EEXIST)' });
  assert.match(fs.readFileSync(first.path, 'utf8'), /first run/);
});

test('no copy when cleaning fails or leaves a secret, and the note says so', () => {
  const dir = folder();
  assert.deepEqual(saveFailedOutput('out\n', build, { dir, now: NOW, clean: () => null }), { note: 'cleaning it failed or left a secret in it' });
  assert.deepEqual(saveFailedOutput('out\n', build, { dir, now: NOW, clean: () => { throw new Error(SECRET); } }), { note: 'cleaning it failed or left a secret in it' });
  // A secret broken over two lines cannot be cut out: redactedOutput gives null.
  assert.deepEqual(saveFailedOutput(`${SECRET.slice(0, 20)}\n${SECRET.slice(20)}\n`, build, { dir, now: NOW, clean }), { note: 'cleaning it failed or left a secret in it' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('copies off, no output, or a folder that cannot be used', () => {
  assert.deepEqual(saveFailedOutput('out\n', build, { dir: null, clean }), {});
  assert.deepEqual(saveFailedOutput('  \n', build, { dir: folder(), clean }), {});
  assert.deepEqual(saveFailedOutput('out\n', build, { dir: folder(0o755), clean }), { note: 'its folder is missing or open to every user' });
  assert.deepEqual(saveFailedOutput('out\n', build, { dir: '/nonexistent/abs-failed-output', clean }), { note: 'its folder cannot be used (ENOENT)' });
});

test('a link in the folder is never followed', () => {
  const dir = folder();
  const target = path.join(folder(), 'elsewhere');
  fs.symlinkSync(target, path.join(dir, failedOutputName(build, NOW)));
  assert.deepEqual(saveFailedOutput('out\n', build, { dir, now: NOW, clean }), { note: 'writing it failed (EEXIST)' });
  assert.equal(fs.existsSync(target), false);
});

test('copies older than 30 days are deleted, nothing else', () => {
  const dir = folder();
  const old = saveFailedOutput('old\n', build, { dir, now: NOW - 31 * DAY, clean }).path;
  const recent = saveFailedOutput('recent\n', { ...build, rowId: 42 }, { dir, now: NOW - 29 * DAY, clean }).path;
  fs.utimesSync(old, (NOW - 31 * DAY) / 1000, (NOW - 31 * DAY) / 1000);
  fs.utimesSync(recent, (NOW - 29 * DAY) / 1000, (NOW - 29 * DAY) / 1000);
  const other = path.join(dir, 'notes.txt');
  fs.writeFileSync(other, 'mine');
  fs.utimesSync(other, 0, 0);
  assert.equal(pruneFailedOutputs(dir, { now: NOW }), 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(recent), 'notes.txt'].sort());
  // A new copy prunes too.
  fs.utimesSync(recent, (NOW - 40 * DAY) / 1000, (NOW - 40 * DAY) / 1000);
  saveFailedOutput('new\n', { ...build, rowId: 43 }, { dir, now: NOW, clean });
  assert.ok(!fs.existsSync(recent));
  assert.equal(pruneFailedOutputs(null), 0);
  assert.equal(pruneFailedOutputs('/nonexistent/abs-failed-output'), 0);
});

test('a copy cut short by a file size limit is no copy', () => {
  const dir = folder();
  // A child under a 500 KiB file size limit writes 2 MB: it must say the
  // write failed and leave no part of a copy, not return its path.
  const module = new URL('../failed-output.mjs', import.meta.url).href;
  const child = `const { saveFailedOutput } = await import(${JSON.stringify(module)});
    console.log(JSON.stringify(saveFailedOutput('x'.repeat(2000015), { appId: 'a.b', version: '1.0', rowId: 5 }, { dir: ${JSON.stringify(dir)}, clean: o => o })));`;
  const stdout = execFileSync('sh', ['-c', 'ulimit -f 500; exec "$0" --input-type=module -e "$1"', process.execPath, child], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(stdout), { note: 'writing it failed (EFBIG)' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('names hold only plain characters', () => {
  assert.equal(failedOutputName({ appId: '../x y', version: '1.0/@Carol', rowId: '7; rm' }, NOW), '.._x_y_1.0__Carol_row0_20261217T071500Z.output.txt');
});
