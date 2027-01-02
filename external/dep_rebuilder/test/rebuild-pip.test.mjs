// The pip build: what the host does with a PyPI file and with the build step's output.
// The container is faked (fake-pip-cli.mjs); pip-prepare.py runs for real where there is a python3 that reads TOML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { rebuildPip, pipSourceOf, zipFiles, sdistFiles, compareFiles, pipReproducedNote, pipDiffNote, pipFailureLine, pipTag, chooseFile, pythonAt, generatorPins, toolchainOf, isPipName, isPipVersion, crc32, fetchPypiVersion, PIP_SCRIPT } from '../rebuild-pip.mjs';
import { crateFiles, crateDiffNote } from '../rebuild-cargo.mjs';
import { diffNote } from '../../source_analysis/rebuildNpm.mjs';
import { collectCandidates, inApp } from '../candidates.mjs';
import { openDb, saveCandidates, saveRebuild, pending, labelOf, ECOSYSTEMS } from '../db.mjs';
import { feedRows } from '../site-export.mjs';
import { LIMITS } from '../sandbox.mjs';

const cli = fileURLToPath(new URL('./fake-pip-cli.mjs', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

// A zip archive, entry by entry. Per entry: name, body, and what a test wants otherwise than plain:
// method (8 deflate, 0 stored), flags, mode (the Unix mode in the directory), extra / localExtra, localName,
// descriptor ('signed' | 'bare': sizes after the data), comment, before (bytes in front of the entry),
// dos (the older attribute bits), needs ([header, directory]: the format version the entry asks for).
// Options: comment (of the archive), tail (bytes before the end record), count (the number the end record says).
function zip(entries, { comment = '', tail = Buffer.alloc(0), count = null } = {}) {
  const local = [], central = [];
  let at = 0;
  for (const e of entries) {
    const body = Buffer.from(e.body ?? ''), method = e.method ?? 8, packed = e.packed ?? (method === 8 ? zlib.deflateRawSync(body) : body);
    const name = Buffer.from(e.name), localName = Buffer.from(e.localName ?? e.name), extra = e.extra ?? Buffer.alloc(0), localExtra = e.localExtra ?? Buffer.alloc(0);
    const flags = e.flags ?? ((e.descriptor ? 8 : 0) | (/[^\x20-\x7e]/.test(e.name) ? 0x800 : 0)), crc = e.crc ?? crc32(body), note = Buffer.from(e.comment ?? '');
    const before = e.before ?? Buffer.alloc(0);
    at += before.length;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(flags, 6); h.writeUInt16LE(method, 8);
    if (!e.descriptor) { h.writeUInt32LE(crc, 14); h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(body.length, 22); }
    h.writeUInt16LE(localName.length, 26); h.writeUInt16LE(localExtra.length, 28);
    const d = Buffer.alloc(e.descriptor === 'signed' ? 16 : e.descriptor ? 12 : 0), o = e.descriptor === 'signed' ? 4 : 0;
    if (e.descriptor) { if (o) d.writeUInt32LE(0x08074b50, 0); d.writeUInt32LE(e.after ?? crc, o); d.writeUInt32LE(packed.length, o + 4); d.writeUInt32LE(body.length, o + 8); }
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(flags, 8); c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(e.size ?? body.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt16LE(extra.length, 30); c.writeUInt16LE(note.length, 32);
    c.writeUInt32LE((((e.mode ?? 0o100644) << 16) | (e.dos ?? 0)) >>> 0, 38); c.writeUInt32LE(at, 42);
    if (e.needs) { h.writeUInt16LE(e.needs[0], 4); c.writeUInt16LE(e.needs[1], 6); }
    local.push(before, h, localName, localExtra, packed, d);
    central.push(c, name, extra, note);
    at += 30 + localName.length + localExtra.length + packed.length + d.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22), n = count ?? entries.length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(cd.length + tail.length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...local, cd, tail, end, Buffer.from(comment)]);
}
const wheel = (files, more) => zip(Object.entries(files).map(([name, body]) => ({ name, body })), more);
const WHEEL_RECORD = 'Wheel-Version: 1.0\nGenerator: bdist_wheel (0.42.0)\nRoot-Is-Purelib: true\nTag: py3-none-any\n';
const FILES = { 'x/__init__.py': 'one = 1\n', 'x-1.0.dist-info/METADATA': 'Metadata-Version: 2.1\nName: x\nVersion: 1.0\n', 'x-1.0.dist-info/WHEEL': WHEEL_RECORD, 'x-1.0.dist-info/RECORD': 'x/__init__.py,sha256=aaa,8\n' };

// A minimal ustar archive under <root>/. A body that is an object: { link } makes a symbolic link entry,
// { text, path, header } a file with that whole path, and a header changed by header(h) before its checksum is written.
function tar(files, root) {
  const blocks = [];
  for (const [name, body] of Object.entries(files)) {
    const o = typeof body === 'object' ? body : { text: body };
    const link = o.link ?? null, h = Buffer.alloc(512), b = Buffer.from(link ? '' : o.text ?? '');
    h.write(o.path ?? `${root}/${name}`, 0, 100, 'utf8');
    h.write('0000644\0', 100); h.write(b.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('        ', 148); h.write(link ? '2' : '0', 156); if (link) h.write(link, 157, 100, 'utf8'); h.write('ustar\0' + '00', 257);
    o.header?.(h);
    let sum = 0; for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, b, Buffer.alloc((512 - (b.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
const sdist = (files, root = 'x-1.0') => zlib.gzipSync(tar(files, root));
const SDIST_FILES = { 'setup.py': 'from setuptools import setup\nsetup(name="x")\n', 'x/__init__.py': 'one = 1\n', 'PKG-INFO': 'Metadata-Version: 2.1\nName: x\n' };
const UPLOADED = '2024-01-10T12:00:00.123456Z';

async function build(fake = {}, { kind = 'wheel', files = kind === 'wheel' ? FILES : SDIST_FILES, more = [], source, apiStatus = 200, phaseMs = 20000, name = 'x', version = '1.0', published = null, digest = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-pip-'));
  const make = kind === 'wheel' ? wheel : sdist;
  const registry = published || make(files);
  const other = make({ ...files, 'x/__init__.py': 'two = 2\n' });
  const record = kind === 'wheel' ? wheel({ ...files, 'x-1.0.dist-info/RECORD': 'x/__init__.py,sha256=bbb,8\n' }) : other;
  const far = make({ 'junk.py': '' });
  // the same with Unix line endings, for a published file with Windows ones (RECORD then has other hashes for those files)
  const unix = make(Object.fromEntries(Object.entries(files).map(([f, text]) => [f, f.endsWith('RECORD') ? text.replace(/sha256=\w+/g, 'sha256=unix') : text.replace(/\r\n/g, '\n')])));
  for (const [f, b] of Object.entries({ registry, other, record, far, unix })) fs.writeFileSync(path.join(root, f), b);
  Object.assign(process.env, { FAKE_PIP: JSON.stringify(fake), FAKE_PUBLISHED: path.join(root, 'registry'), FAKE_OTHER: path.join(root, 'other'), FAKE_RECORD: path.join(root, 'record'), FAKE_FAR: path.join(root, 'far'), FAKE_UNIX: path.join(root, 'unix'), FAKE_CALLS: path.join(root, 'calls') });
  const filename = kind === 'wheel' ? `${name}-${version}-py3-none-any.whl` : `${name}-${version}.tar.gz`;
  const asked = [];
  const fetchImpl = async (url, opts) => {
    asked.push({ url: String(url), agent: opts?.headers?.['user-agent'] });
    if (String(url).startsWith('https://files.pythonhosted.org/')) return { ok: true, arrayBuffer: async () => registry };
    if (apiStatus !== 200) return { ok: false, status: apiStatus };
    return { ok: true, json: async () => ({ urls: [
      { filename, packagetype: kind === 'wheel' ? 'bdist_wheel' : 'sdist', url: `https://files.pythonhosted.org/packages/ab/cd/${filename}`, digests: { sha256: digest ?? sha(registry) }, upload_time_iso_8601: UPLOADED },
      ...more,
    ] }) };
  };
  const src = source === undefined ? { repoUrl: 'https://github.com/x/x', tagOf: async () => ({ ref: 'v1.0', commit: 'a'.repeat(40), unlisted: null }) } : source;
  const r = await rebuildPip({ name, version, source: src, workRoot: path.join(root, 'work'), fetchImpl, cli, limits: { ...LIMITS, phaseMs } });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { r, root, calls, asked };
}

test('a wheel built again from the tag of its version is reproduced', async () => {
  const { r, calls, asked } = await build();
  assert.equal(r.result, 'reproduced');
  assert.equal(r.note, 'Byte-identical wheel');
  assert.equal(r.ecosystem, 'pip');
  assert.equal(r.artifact, 'x-1.0-py3-none-any.whl');
  assert.equal(r.ref, 'v1.0');
  assert.equal(r.commit, 'c'.repeat(40), 'the commit that was checked out');
  assert.equal(r.toolchain, 'python 3.12.8, setuptools 69.0.3, wheel 0.42.0');
  assert.equal(r.phase, null);
  assert.deepEqual(calls.map(c => [c.PHASE, c.network, c.out]), [['clone', 'default', false], ['tools', 'default', false], ['build', 'none', true]], 'the step that runs the repository\'s code has no network');
  assert.equal(calls[0].REF, 'v1.0');
  assert.equal(calls[0].KIND, 'wheel');
  assert.equal(calls[1].PYV, '3.12', 'the Python of the day the file was uploaded');
  assert.equal(calls[1].NEWER, UPLOADED, 'no tool uploaded after the file was');
  assert.equal(calls[1].PINS, 'wheel==0.42.0 setuptools<70.1', 'the tool the wheel says it was written by');
  assert.equal(calls[2].DIR, '', 'the root, as the clone step said');
  assert.equal(calls[2].EPOCH, '1704888000');
  assert.ok(asked[0].url === 'https://pypi.org/pypi/x/1.0/json' && asked[0].agent);
  assert.equal(asked[1].url, 'https://files.pythonhosted.org/packages/ab/cd/x-1.0-py3-none-any.whl');
  assert.ok(!fs.existsSync(path.join(path.dirname(r.log), 'work')), 'the checkout is removed');
});

test('the same files in another archive are reproduced, and the note says files', async () => {
  const published = zip(Object.entries(FILES).map(([name, body]) => ({ name, body, method: 0 })));
  const { r } = await build({}, { published });
  // (the build leaves the same files deflated: fake-pip-cli copies FAKE_PUBLISHED, which is the registry's; so build "other" bytes)
  assert.equal(r.result, 'reproduced');
  const want = zipFiles(published), got = zipFiles(wheel(FILES));
  const cmp = compareFiles(want, got, published, wheel(FILES));
  assert.equal(cmp.identical, false);
  assert.equal(pipReproducedNote(cmp, 'wheel'), 'All 4 files of the wheel identical');
  assert.equal(pipReproducedNote(cmp, 'sdist', true), 'All 4 files of the source archive identical; the compiled wheels of this version were not rebuilt');
});

test('the wheel built from the checkout is judged when it is the closer one', async () => {
  const { r } = await build({ out: { 'via-sdist.whl': 'other', 'direct.whl': 'published' } });
  assert.equal(r.result, 'reproduced');
  const { r: far } = await build({ out: { 'via-sdist.whl': 'far', 'direct.whl': 'other' } });
  assert.equal(far.result, 'failed');
  assert.equal(far.note, 'Rebuilt tarball differs: 1 of 4 files differ (x/__init__.py)', 'of two that differ, the one with fewer differences');
  assert.equal(far.phase, 'compare');
});

test('a wheel that differs is a failure that names the files; RECORD alone is one too', async () => {
  const { r } = await build({ out: { 'via-sdist.whl': 'other' } });
  assert.equal(r.result, 'failed');
  assert.match(r.note, /^Rebuilt tarball differs: 1 of 4 files differ \(x\/__init__\.py\)$/);
  const { r: rec } = await build({ out: { 'via-sdist.whl': 'record' } });
  assert.equal(rec.result, 'failed');
  assert.equal(rec.note, 'Rebuilt tarball differs: only the record of the files (RECORD)');
});

test('files that differ in line endings only are reproduced, and the note says so', async () => {
  const crlf = { ...FILES, 'x/__init__.py': 'one = 1\r\ntwo = 2\r\n', 'x/data.txt': 'a\r\nb\r\n', 'x-1.0.dist-info/RECORD': 'x/__init__.py,sha256=aaa,8\nx/data.txt,sha256=bbb,6\nx-1.0.dist-info/RECORD,,\n' };
  const { r } = await build({ out: { 'via-sdist.whl': 'unix' } }, { files: crlf });
  assert.equal(r.result, 'reproduced');
  assert.equal(r.note, 'All 5 files of the wheel identical apart from line endings in 2 files');
  // RECORD may differ in the lines of those files, and in no other
  const a = wheel(crlf), against = (files) => { const b = wheel(files); return compareFiles(zipFiles(a), zipFiles(b), a, b); };
  const unix = { ...crlf, 'x/__init__.py': 'one = 1\ntwo = 2\n', 'x/data.txt': 'a\nb\n' };
  const record = (text) => against({ ...unix, 'x-1.0.dist-info/RECORD': text });
  assert.equal(record('x/__init__.py,sha256=ccc,6\nx/data.txt,sha256=ddd,4\nx-1.0.dist-info/RECORD,,\n').record, false);
  assert.equal(record('x/__init__.py,sha256=ccc,6\r\nx/data.txt,sha256=ddd,4\r\nx-1.0.dist-info/RECORD,,\r\n').record, false, 'RECORD itself written with other line endings');
  assert.equal(record('x/__init__.py,sha256=ccc,6\nx/data.txt,sha256=ddd,4\nx-1.0.dist-info/RECORD,,\n../../evil,,\n').record, true, 'a line for another path');
  assert.equal(record('x/__init__.py,sha256=ccc,6\nx-1.0.dist-info/RECORD,,\n').record, true, 'a file that is no longer listed');
  assert.equal(record('x/__init__.py,sha256=ccc,6\nx/__init__.py,sha256=eee,6\nx/data.txt,sha256=ddd,4\nx-1.0.dist-info/RECORD,,\n').record, true, 'a file listed twice');
  assert.equal(pipReproducedNote(record('x/__init__.py,sha256=ccc,6\nx-1.0.dist-info/RECORD,,\n'), 'wheel'), null);
  const one = against({ ...crlf, 'x/data.txt': 'a\nb\n', 'x-1.0.dist-info/RECORD': 'x/__init__.py,sha256=aaa,8\nx/data.txt,sha256=ddd,4\nx-1.0.dist-info/RECORD,,\n' });
  assert.deepEqual([one.lineEndings, one.changed, one.record], [['x/data.txt'], [], false]);
  assert.equal(pipReproducedNote(one, 'wheel'), 'All 5 files of the wheel identical apart from line endings in 1 file');
  const other = against({ ...unix, 'x/data.txt': 'a\nc\n' });
  assert.deepEqual([other.lineEndings, other.changed], [['x/__init__.py'], ['x/data.txt']], 'another text is a difference');
});

test('when the pinned tools cannot be installed, the tools of the day are', async () => {
  const { r, calls } = await build({ tools: { 'wheel==0.42.0 setuptools<70.1': 'fails' } });
  assert.equal(r.result, 'reproduced');
  assert.deepEqual(calls.map(c => [c.PHASE, c.PINS ?? null]), [['clone', null], ['tools', 'wheel==0.42.0 setuptools<70.1'], ['tools', ''], ['build', null]]);
  const { r: none, calls: c2 } = await build({ tools: { 'wheel==0.42.0 setuptools<70.1': 'fails', '': 'fails' } });
  assert.equal(none.result, 'failed');
  assert.equal(none.phase, 'tools', 'a step with the network: tried once more later');
  assert.match(none.note, /^tools failed: × No solution found/);
  assert.ok(!c2.some(c => c.PHASE === 'build'));
});

test('a build that fails, hangs, or leaves something that is no file', async () => {
  const { r } = await build({ build: 'fails' });
  assert.deepEqual([r.result, r.phase], ['failed', 'build']);
  assert.equal(r.note, 'build failed: ModuleNotFoundError: No module named \'Cython\'', 'the error of the build, not the script\'s last line');
  const { r: hung } = await build({ build: 'hangs' }, { phaseMs: 300 });
  assert.deepEqual([hung.result, hung.phase], ['failed', 'build']);
  assert.match(hung.note, /^The build step did not finish/);
  const { r: link } = await build({ out: { 'via-sdist.whl': 'link' } });
  assert.deepEqual([link.result, link.phase, link.note], ['failed', 'compare', 'The build step left something other than a file']);
  const { r: junk } = await build({ out: { 'via-sdist.whl': 'garbage' } });
  assert.equal(junk.result, 'failed');
  assert.match(junk.note, /^The rebuilt file could not be read: Not a plain zip archive/);
  const { r: nothing } = await build({ out: { 'via-sdist.whl': 'none' } });
  assert.deepEqual([nothing.result, nothing.note], ['failed', 'The build left no file to compare']);
  const { r: one } = await build({ out: { 'via-sdist.whl': 'link', 'direct.whl': 'published' } });
  assert.equal(one.result, 'reproduced', 'the other output still counts');
});

test('what the build step prints is not taken for what the clone and tools steps said', async () => {
  const { r, calls } = await build({ build: 'claims' });
  assert.equal(r.result, 'reproduced');
  assert.equal(r.commit, 'c'.repeat(40));
  assert.equal(r.toolchain, 'python 3.12.8, setuptools 69.0.3, wheel 0.42.0');
  assert.equal(calls.at(-1).DIR, '');
});

test('the clone step: failure, no project, a directory', async () => {
  const { r } = await build({ clone: 'fails' });
  assert.deepEqual([r.result, r.phase], ['failed', 'clone']);
  assert.match(r.note, /^clone failed: fatal: unable to access/);
  for (const directory of ['?', 'none', '../up', 'a b']) {
    const { r: no, calls } = await build({ directory });
    assert.deepEqual([no.result, no.note, calls.length], ['failed', 'The source repository does not have exactly one project of this name at that tag', 1], directory);
  }
  const { r: sub, calls } = await build({ directory: 'python/x' });
  assert.equal(sub.result, 'reproduced');
  assert.equal(calls.at(-1).DIR, 'python/x');
  const { r: nc } = await build({ clone: 'no-commit' });
  assert.equal(nc.commit, 'a'.repeat(40), 'the commit the tag list gave');
});

test('a source archive is compared when there is no wheel that runs anywhere', async () => {
  const { r, calls } = await build({}, { kind: 'sdist' });
  assert.equal(r.result, 'reproduced');
  assert.equal(r.note, 'Byte-identical source archive');
  assert.equal(r.artifact, 'x-1.0.tar.gz');
  assert.equal(calls[1].PINS, '', 'a source archive names no tool');
  assert.equal(calls[2].KIND, 'sdist');
  const compiledWheel = { filename: 'x-1.0-cp312-cp312-manylinux_2_28_x86_64.whl', packagetype: 'bdist_wheel', url: 'https://files.pythonhosted.org/packages/ab/cd/x.whl', digests: { sha256: 'a'.repeat(64) }, upload_time_iso_8601: UPLOADED };
  const { r: c } = await build({}, { kind: 'sdist', more: [compiledWheel] });
  assert.equal(c.note, 'Byte-identical source archive; the compiled wheels of this version were not rebuilt');
  const { r: d } = await build({ out: { 'sdist.tar.gz': 'other' } }, { kind: 'sdist' });
  assert.equal(d.note, 'Rebuilt tarball differs: 1 of 3 files differ (x/__init__.py)');
});

test('versions there is nothing to compare for are unsupported, and nothing is built', async () => {
  const { r, calls } = await build({}, { apiStatus: 404 });
  assert.deepEqual([r.result, r.note, calls.length], ['unsupported', 'Not on PyPI', 0]);
  await assert.rejects(build({}, { apiStatus: 503 }), /HTTP 503/, 'PyPI out of reach is not a result');
  const said = (url) => ({ ok: true, json: async () => ({ urls: [{ filename: 'x-1.0-py3-none-any.whl', packagetype: 'bdist_wheel', url, digests: { sha256: 'a'.repeat(64) }, upload_time_iso_8601: UPLOADED }] }) });
  assert.equal((await fetchPypiVersion('x', '1.0', async () => said('https://files.pythonhosted.org/packages/ab/x-1.0-py3-none-any.whl'))).files.length, 1);
  for (const url of ['https://example.org/packages/x-1.0-py3-none-any.whl', 'https://files.pythonhosted.org.example.org/packages/x.whl', 'http://files.pythonhosted.org/packages/x.whl', 'https://files.pythonhosted.org/packages/x y.whl']) {
    assert.equal((await fetchPypiVersion('x', '1.0', async () => said(url))).files.length, 0, url);
  }
  for (const [name, version] of [['../x', '1.0'], ['x', '1.0/..'], ['x', 'latest'], ['-x', '1'], ['x y', '1']]) {
    const { r: bad, asked } = await build({}, { name, version });
    assert.deepEqual([bad.result, bad.note, asked.length], ['unsupported', 'Not a PyPI name and version', 0]);
  }
  const { r: wrong } = await build({}, { published: Buffer.from('not a zip') });
  assert.deepEqual([wrong.result, wrong.phase], ['failed', 'compare']);
  assert.match(wrong.note, /^The registry's file could not be read: Not a plain zip archive/);
  await assert.rejects(build({}, { digest: 'f'.repeat(64) }), /does not have the registry's checksum/);
});

test('no repository, no tag, a repository that cannot be listed', async () => {
  const { r, calls } = await build({}, { source: null });
  assert.deepEqual([r.result, r.note, r.phase, calls.length], ['failed', 'No source repository found for this package', null, 0]);
  const { r: t } = await build({}, { source: { repoUrl: 'https://github.com/x/x', tagOf: async () => ({ ref: null, commit: null, unlisted: null }) } });
  assert.deepEqual([t.result, t.note, t.phase], ['failed', 'The repository has no tag for this version', null]);
  const { r: u } = await build({}, { source: { repoUrl: 'https://github.com/x/x', tagOf: async () => ({ ref: null, commit: null, unlisted: 'repository not found' }) } });
  assert.deepEqual([u.result, u.phase], ['failed', 'source']);
});

test('chooseFile: the wheel that runs anywhere, else the source archive, else nothing', () => {
  const f = (filename, type = filename.endsWith('.whl') ? 'bdist_wheel' : 'sdist') => ({ filename, type });
  assert.deepEqual(chooseFile([f('x-1.0.tar.gz'), f('x-1.0-py3-none-any.whl')]), { kind: 'wheel', file: f('x-1.0-py3-none-any.whl'), compiled: false });
  assert.equal(chooseFile([f('x-1.0-py2-none-any.whl'), f('x-1.0-py3-none-any.whl')]).file.filename, 'x-1.0-py3-none-any.whl');
  assert.equal(chooseFile([f('x-1.0-py2.py3-none-any.whl'), f('x-1.0-cp39-cp39-win_amd64.whl')]).file.filename, 'x-1.0-py2.py3-none-any.whl');
  assert.deepEqual(chooseFile([f('x-1.0-cp312-abi3-manylinux_2_28_x86_64.whl'), f('x-1.0.zip'), f('x-1.0.tar.gz')]), { kind: 'sdist', file: f('x-1.0.tar.gz'), compiled: true });
  assert.deepEqual(chooseFile([f('x-1.0.zip')]), { kind: 'sdist', file: f('x-1.0.zip'), compiled: false });
  assert.equal(chooseFile([f('x-1.0-cp312-cp312-macosx_11_0_arm64.whl')]), null, 'compiled wheels only');
  assert.equal(chooseFile([f('x-1.0.tar.bz2'), f('x-1.0-py3.9.egg', 'bdist_egg')]), null);
  assert.equal(chooseFile([]), null);
});

test('pythonAt, generatorPins, toolchainOf, names and versions', () => {
  assert.equal(pythonAt('2017-09-20T21:17:54Z'), '3.8', 'nothing older than 3.8');
  assert.equal(pythonAt('2021-10-03T23:59:59Z'), '3.9');
  assert.equal(pythonAt('2021-10-04T00:00:00Z'), '3.10');
  assert.equal(pythonAt('2026-10-08T23:59:59Z'), '3.14');
  assert.equal(pythonAt('2026-12-01T00:00:00Z'), '3.15');
  const pins = (generator) => generatorPins(new Map([['x-1.0.dist-info/WHEEL', Buffer.from(`Wheel-Version: 1.0\nGenerator: ${generator}\nRoot-Is-Purelib: true\n`)]]));
  assert.deepEqual(pins('bdist_wheel (0.37.1)'), ['wheel==0.37.1', 'setuptools<70.1']);
  assert.deepEqual(pins('setuptools (75.8.0)'), ['setuptools==75.8.0']);
  assert.deepEqual(pins('flit 3.9.0'), ['flit_core==3.9.0']);
  assert.deepEqual(pins('hatchling 1.31.0'), ['hatchling==1.31.0']);
  assert.deepEqual(pins('poetry 1.0.7'), ['poetry-core==1.0.7']);
  assert.deepEqual(pins('poetry-core 2.2.1'), ['poetry-core==2.2.1']);
  assert.deepEqual(pins('pdm-backend (2.4.3)'), ['pdm-backend==2.4.3']);
  assert.deepEqual(pins('uv 0.13.8'), ['uv_build==0.13.8']);
  assert.deepEqual(pins('maturin 1.7.0'), [], 'a tool we do not know');
  assert.deepEqual(pins('setuptools (75.8.0) --index-url http://x'), [], 'nothing but a tool and a version');
  assert.deepEqual(pins('constructor (1.0)'), [], 'not a property every object has');
  assert.deepEqual(generatorPins(new Map([['x/WHEEL', Buffer.from('Generator: flit 3.9.0\n')]])), [], 'only the record of the wheel');
  assert.equal(toolchainOf('== python 3.9.21\nResolved 4 packages\n + wheel==0.37.1\n + setuptools==58.0.0\n + tomli==2.0.1\n + Hatch_VCS==0.4.0\n', '3.9'), 'python 3.9.21, setuptools 58.0.0, wheel 0.37.1, hatch-vcs 0.4.0');
  assert.equal(toolchainOf('nothing', '3.9'), 'python 3.9');
  for (const n of ['x', 'PyYAML', 'ruamel.yaml', 'zope-interface', 'a1']) assert.ok(isPipName(n), n);
  for (const n of ['', '-x', 'x-', 'x/y', 'x y', '@x', 'x'.repeat(101), null]) assert.ok(!isPipName(n), String(n));
  for (const v of ['1', '1.0', '2026.7.22', '1.0rc1', '1.0.post1', '1.0+local.1', '0.0.11']) assert.ok(isPipVersion(v), v);
  for (const v of ['', 'v1', '>=1', '1 ', '1/2', '1;x', '1'.repeat(65), null]) assert.ok(!isPipVersion(v), String(v));
});

test('pipTag: the usual names, then one tag that is the version written another way', () => {
  const tags = (...names) => new Map(names.map(n => [n, 'a'.repeat(40)]));
  assert.equal(pipTag(tags('v1.0', '1.1'), 'x', '1.0'), 'v1.0');
  assert.equal(pipTag(tags('x-1.0', 'y-1.0'), 'x', '1.0'), 'x-1.0');
  assert.equal(pipTag(tags('2026.07.22', '2026.10.18'), 'certifi', '2026.7.22'), '2026.07.22', 'zeros in front of a number');
  assert.equal(pipTag(tags('V2.0.1'), 'x', '2.0.1'), 'V2.0.1');
  assert.equal(pipTag(tags('python-gnupg-0.5.6'), 'python_gnupg', '0.5.6'), 'python-gnupg-0.5.6', 'the name as PyPI compares names');
  assert.equal(pipTag(tags('other-1.0'), 'x', '1.0'), null, 'another package of the repository');
  assert.equal(pipTag(tags('1.00', '01.0'), 'x', '1.0'), null, 'two that would do: none');
  assert.equal(pipTag(tags('1.0.0', 'v1.0.1'), 'x', '1.0'), null, 'another version');
  assert.equal(pipTag(tags('v10.0'), 'x', '1.0'), null);
  assert.equal(pipTag(new Map(), 'x', '1.0'), null);
});

test('pipSourceOf: the repository PyPI names, kept, and only a plain tag', async () => {
  const db = openDb(':memory:');
  let resolved = 0, tagMap = new Map([['v1.0', 'a'.repeat(40)]]);
  const opts = { resolve: async (p) => { resolved++; assert.equal(p.ecosystem, 'pip'); return { url: 'https://github.com/x/x' }; }, lsRemote: async () => tagMap };
  const s = await pipSourceOf(db, 'x', '1.0', opts);
  assert.equal(s.repoUrl, 'https://github.com/x/x');
  assert.deepEqual(await s.tagOf(), { ref: 'v1.0', commit: 'a'.repeat(40), unlisted: null });
  await pipSourceOf(db, 'x', '1.1', opts);
  assert.equal(resolved, 1, 'one lookup per package');
  tagMap = new Map([['--upload-pack=x-1.0', 'a'.repeat(40)]]);
  assert.equal((await s.tagOf()).ref, null, 'a tag git would read as an option is none');
  tagMap = new Map([[`v${'0'.repeat(300)}1.0`, 'a'.repeat(40)]]);
  assert.equal(pipTag(tagMap, 'x', '1.0'), `v${'0'.repeat(300)}1.0`);
  assert.equal((await s.tagOf()).ref, null, 'a tag of this version that is not a plain one is none');
  tagMap = new Map([['a..b-1.0', 'a'.repeat(40)]]);
  const dotted = await pipSourceOf(db, 'a.b', '1.0', opts);
  assert.equal(pipTag(tagMap, 'a.b', '1.0'), 'a..b-1.0');
  assert.equal((await dotted.tagOf()).ref, null);
  const gone = await pipSourceOf(db, 'x', '1.0', { ...opts, lsRemote: async () => { throw new Error('repository not found'); } });
  assert.deepEqual(await gone.tagOf(), { ref: null, commit: null, unlisted: 'repository not found' });
  assert.equal(await pipSourceOf(db, 'y', '1.0', { resolve: async () => ({ url: null }) }), null);
});

test('pipFailureLine: the error of the build', () => {
  assert.equal(pipFailureLine('running sdist\nTraceback (most recent call last):\n  File "x"\nValueError: bad thing\n== no source archive\nError: the build left no file\n'), 'ValueError: bad thing');
  assert.equal(pipFailureLine('error: [Errno 2] No such file or directory: \'npm\'\n== no wheel from the checkout\nError: the build left no file'), 'error: [Errno 2] No such file or directory: \'npm\'');
  assert.equal(pipFailureLine('setuptools.errors.SetupError: no\nError: the build left no file'), 'setuptools.errors.SetupError: no');
  assert.equal(pipFailureLine('Error: the clone step left nothing to work with'), 'Error: the clone step left nothing to work with');
  assert.equal(pipFailureLine('something\nelse'), 'else');
});

test('zipFiles reads a plain archive, however its entries are stored', () => {
  const plain = zip([{ name: 'a.py', body: 'A' }, { name: 'd/', body: '', method: 0, mode: 0o040755 }, { name: 'd/b.py', body: 'B'.repeat(5000), method: 0 },
    { name: 'd/c.py', body: 'C'.repeat(5000), descriptor: 'signed' }, { name: 'd/e.py', body: 'E', descriptor: 'bare' }, { name: 'd/ü.py', body: 'U' }, { name: 'empty', body: '', method: 0 },
    { name: 'pad', body: 'P', extra: Buffer.from([0x55, 0x54, 1, 0, 3]), localExtra: Buffer.from([0x55, 0x54, 1, 0, 3]) }, { name: 'nomode', body: 'N', mode: 0 },
    { name: 'd2/', body: '', method: 0, mode: 0o040755, dos: 0x10 }, { name: 'd2/ro.py', body: 'R', dos: 0x21, needs: [45, 45] }]);
  const files = zipFiles(plain);
  assert.deepEqual([...files.keys()], ['a.py', 'd/b.py', 'd/c.py', 'd/e.py', 'd/ü.py', 'empty', 'pad', 'nomode', 'd2/ro.py']);
  // the sizes a second time in the entry's header, as 64-bit numbers (protobuf's wheels): read when they are the directory's
  const sizes = (unpacked, packed) => { const x = Buffer.alloc(20); x.writeUInt16LE(1, 0); x.writeUInt16LE(16, 2); x.writeBigUInt64LE(BigInt(unpacked), 4); x.writeBigUInt64LE(BigInt(packed), 12); return x; };
  const body = 'R'.repeat(300), packed = zlib.deflateRawSync(Buffer.from(body)).length;
  assert.equal(zipFiles(zip([{ name: 'r.py', body, localExtra: sizes(300, packed) }])).get('r.py').length, 300);
  for (const [extra, where] of [[sizes(301, packed), 'localExtra'], [sizes(300, packed + 1), 'localExtra'], [sizes(2 ** 33, packed), 'localExtra'], [sizes(300, packed), 'extra'], [sizes(300, packed).subarray(0, 12), 'localExtra']]) {
    assert.throws(() => zipFiles(zip([{ name: 'r.py', body, [where]: extra }])), /extra field/, `${where} ${extra.toString('hex')}`);
  }
  assert.equal(files.get('d/c.py').toString(), 'C'.repeat(5000));
  assert.equal(files.get('empty').length, 0);
});

test('zipFiles takes the one comment pack200 --repack leaves, at the end of a jar', () => {
  const ok = [{ name: 'a.class', body: 'A' }, { name: 'b.class', body: 'B' }], packed = zip(ok, { comment: 'PACK200' });
  assert.deepEqual([...zipFiles(packed, { jar: true })].map(([n, b]) => [n, b.toString()]), [['a.class', 'A'], ['b.class', 'B']]);
  const refuses = (buf, why, opts = { jar: true }) => assert.throws(() => zipFiles(buf, opts), (e) => /^Not a plain zip archive: /.test(e.message) && why.test(e.message), `${why}`);
  refuses(packed, /no end record/, {}); // a wheel has none
  for (const comment of ['PACK201', 'pack200', 'PACK20', 'PACK2000', 'xPACK200', 'PACK200PACK200', 'hello']) refuses(zip(ok, { comment }), /no end record/);
  const says = (n) => { const b = Buffer.from(packed); b.writeUInt16LE(n, b.length - 9); return b; }; // the end record says another length
  refuses(says(0), /a comment/);
  refuses(says(8), /a comment/);
  refuses(packed.subarray(0, -7), /a comment/);
  refuses(Buffer.concat([zip(ok), Buffer.from('PACK200')]), /a comment/);
  refuses(Buffer.concat([packed, Buffer.from('x')]), /no end record/);
  // everything else is asked of it as of any other archive
  refuses(zip(ok, { comment: 'PACK200', tail: Buffer.from('junk') }), /more in it than its entries|fewer entries/);
  refuses(zip([{ name: 'a.class', body: 'A' }, { name: 'a.class', body: 'B' }], { comment: 'PACK200' }), /two entries of one path/);
  refuses(Buffer.concat([Buffer.from('#!/bin/sh\n'), packed]), /directory that does not end|follow one another/);
});

test('zipFiles refuses an archive two readers could read differently', () => {
  const ok = [{ name: 'a.py', body: 'A' }, { name: 'b.py', body: 'B' }];
  const refuses = (buf, why) => assert.throws(() => zipFiles(buf), (e) => /^Not a plain zip archive: /.test(e.message) && why.test(e.message), `${why}`);
  refuses(Buffer.alloc(0), /no end record/);
  refuses(zip(ok, { comment: 'hello' }), /no end record|comment/);
  const cut = zip(ok, { comment: 'hello' }).subarray(0, -5); // says it has a comment, and ends before it
  refuses(cut, /a comment/);
  refuses(Buffer.concat([zip(ok), Buffer.from('x')]), /no end record/);
  refuses(Buffer.concat([Buffer.from('#!/bin/sh\n'), zip(ok)]), /directory that does not end|follow one another/);
  refuses(zip([{ name: 'a.py', body: 'A' }, { name: 'a.py', body: 'B' }]), /two entries of one path/);
  refuses(zip([{ name: 'a.py', body: 'A', localName: 'b.py' }]), /header that says something else/);
  refuses(zip([{ name: 'a.py', body: 'A' }, { name: 'b.py', body: 'B', before: Buffer.from('hidden') }]), /follow one another/);
  refuses(zip([{ name: 'a.py', body: 'A', before: Buffer.from('hidden') }]), /follow one another from the first byte/);
  refuses(zip(ok, { tail: Buffer.from('junk') }), /more in it than its entries|fewer entries/);
  refuses(zip(ok, { count: 1 }), /more in it than its entries/);
  refuses(zip(ok, { count: 3 }), /fewer entries/);
  refuses(zip([{ name: 'a.py', body: 'A', mode: 0o120777 }]), /a link/);
  refuses(zip([{ name: 'a.py', body: 'A', mode: 0o040755 }]), /a link or another entry that is no file/);
  refuses(zip([{ name: 'a.py', body: 'A', flags: 1 }]), /encrypted/);
  refuses(zip([{ name: 'a.py', body: 'A', method: 12, packed: Buffer.from('A') }]), /another method/);
  refuses(zip([{ name: 'a.py', body: 'A', crc: 7 }]), /another size or checksum/);
  refuses(zip([{ name: 'a.py', body: 'A', size: 2 }]), /another size or checksum|header that says something else/);
  refuses(zip([{ name: 'a.py', body: 'A', packed: Buffer.concat([zlib.deflateRawSync(Buffer.from('A')), Buffer.from('more')]) }]), /data after its end/);
  refuses(zip([{ name: 'a.py', body: 'A', method: 0, descriptor: 'signed' }]), /stored entry whose size is not known/);
  for (const descriptor of ['signed', 'bare']) refuses(zip([{ name: 'a.py', body: 'A', descriptor, after: 7 }]), /sizes after an entry/); // (after: the checksum the record after the data names)
  refuses(zip([{ name: 'a.py', body: 'A', comment: 'c' }]), /entry with a comment/);
  for (const name of ['../a.py', '/a.py', 'a//b.py', 'a/./b.py', 'a\\b.py', 'a/../b.py', '', 'a\nb.py', 'a\u007f.py']) refuses(zip([{ name, body: 'A' }]), /plain relative/);
  // found by mutating real wheels and reading the result with Python's zipfile and with unzip:
  refuses(zip([{ name: 'a.py', body: 'A', dos: 0x08 }]), /no file/); // a volume label, which unzip skips
  refuses(zip([{ name: 'a.py', body: 'A', dos: 0x10 }]), /no file/);
  refuses(zip([{ name: 'a.py', body: 'A', needs: [20, 84] }]), /newer format/); // Python refuses the archive, unzip the entry
  refuses(zip([{ name: 'a.py', body: 'A', needs: [63, 20] }]), /newer format/);
  refuses(zip([{ name: 'aü.py', body: 'A', flags: 0 }]), /outside ASCII/);
  refuses(zip([{ name: 'a', body: 'A' }, { name: 'a/b.py', body: 'B' }]), /below a path that is a file/);
  refuses(zip([{ name: 'a', body: 'A' }, { name: 'a/', body: '', method: 0 }]), /a file and a directory/);
  refuses(zip([{ name: 'd/', body: 'x', method: 0 }]), /directory with a size/);
  refuses(zip([{ name: 'd/', body: '', method: 0 }]), /no file in it/);
  // a second name for the entry, which some readers take (Python from 3.11.4 on)
  const second = Buffer.concat([Buffer.from([0x75, 0x70, 9, 0, 1]), Buffer.alloc(4), Buffer.from('b.py')]);
  refuses(zip([{ name: 'a.py', body: 'A', extra: second }]), /extra field that changes/);
  refuses(zip([{ name: 'a.py', body: 'A', localExtra: second }]), /extra field that changes/);
  refuses(zip([{ name: 'a.py', body: 'A', extra: Buffer.from([1, 0, 0, 0]) }]), /extra field that changes/);
  refuses(zip([{ name: 'a.py', body: 'A', extra: Buffer.from([9, 9, 9]) }]), /extra field of the wrong length/);
  // A zip64 record in front of the end record: Python then reads the directory that record names.
  const locator = Buffer.alloc(20); locator.writeUInt32LE(0x07064b50, 0);
  refuses(zip(ok, { tail: locator }), /zip64 record/);
});

test('sdistFiles: a .tar.gz of plain files, or a .zip with one top directory', () => {
  assert.deepEqual([...sdistFiles(sdist(SDIST_FILES), 'x-1.0.tar.gz').keys()], ['setup.py', 'x/__init__.py', 'PKG-INFO']);
  assert.throws(() => sdistFiles(sdist({ ...SDIST_FILES, link: { link: '/etc/passwd' } }), 'x-1.0.tar.gz'), /a link/);
  assert.throws(() => sdistFiles(Buffer.concat([sdist(SDIST_FILES), sdist(SDIST_FILES)]), 'x-1.0.tar.gz'), /^Error: Not a plain archive: more than one gzip member/);
  const zipped = wheel({ 'x-1.0/setup.py': 'S', 'x-1.0/x/__init__.py': 'I' });
  assert.deepEqual([...sdistFiles(zipped, 'x-1.0.zip').keys()], ['setup.py', 'x/__init__.py']);
  assert.throws(() => sdistFiles(wheel({ 'x-1.0/setup.py': 'S', 'y/setup.py': 'S' }), 'x-1.0.zip'), /more than one top directory/);
  assert.throws(() => sdistFiles(wheel({ 'setup.py': 'S' }), 'x-1.0.zip'), /outside the top directory/);
});

test('sdistFiles: a .tar.gz is read only when Python reads its headers the same way', () => {
  const made = (entry) => sdist({ ...SDIST_FILES, more: { text: 'M', ...entry } });
  const refuses = (entry, why) => assert.throws(() => sdistFiles(made(entry), 'x-1.0.tar.gz'), why);
  const reads = (entry, names) => assert.deepEqual([...sdistFiles(made(entry), 'x-1.0.tar.gz').keys()].slice(3), names);
  reads({}, ['more']);
  reads({ path: 'x-1.0/ü.py' }, ['ü.py']);
  reads({ header: (h) => { h.write('   644 \0', 100, 'latin1'); h.write('\0'.repeat(8), 108, 'latin1'); h.write('1750 \0  ', 116, 'latin1'); } }, ['more']);
  // Python adds these bytes to the name in every format; npm's tar and cargo only in the POSIX one
  const gnu = (h) => { h.write('ustar  \0', 257, 'latin1'); h.write('x-1.0/x', 345); };
  refuses({ path: '__init__.py', header: gnu }, /in the place of a prefix/);
  assert.deepEqual([...crateFiles(made({ path: 'x-1.0/y.py', header: gnu })).keys()].slice(3), ['y.py'], 'a crate is read as before');
  // a field Python cannot read as a number ends the archive there for it, silently
  refuses({ header: (h) => h.write('zzzzzzz\0', 100, 'latin1') }, /a mode that is not a plain octal number/);
  refuses({ header: (h) => h.write('0o00644\0', 100, 'latin1') }, /a mode/);
  refuses({ header: (h) => h.write('\x80\0\0\0\0\0\0\x01', 108, 'latin1') }, /an owner/);
  refuses({ header: (h) => h.write('00_0\0', 136, 'latin1') }, /a time/);
  refuses({ header: (h) => h.write('000000 0001\0', 124, 'latin1') }, /a size/);
  refuses({ header: (h) => h.write('7 7\0', 329, 'latin1') }, /a device number/);
  refuses({ header: (h) => { h[4] = 0xff; } }, /not UTF-8/);
  refuses({ path: 'y-1.0/more' }, /more than one top directory/);
  // found by changing headers at random and reading the result with Python: a file type with a directory's name is a directory to npm's tar
  refuses({ path: 'x-1.0/dir/', text: '' }, /ends as a directory does/);
  reads({ path: 'x-1.0/dir/', text: '', header: (h) => { h[156] = 0; } }, []);
  // and Python reads a long name to the end of its block, not to the size its header names
  const longName = (size) => { const t = tar({ '@LongLink': { text: 'x-1.0/abc.py', header: (h) => { h.write('L', 156); h.write(size.toString(8).padStart(11, '0') + '\0', 124); } }, 'short.py': 'S' }, 'x-1.0'); return zlib.gzipSync(t); };
  assert.deepEqual([...sdistFiles(longName(12), 'x-1.0.tar.gz').keys()], ['abc.py']);
  assert.throws(() => sdistFiles(longName(9), 'x-1.0.tar.gz'), /bytes after a long name/);
  assert.deepEqual([...crateFiles(longName(9)).keys()], ['abc'], 'a crate is read as before');
});

test('compareFiles and the notes', () => {
  const a = wheel(FILES), b = wheel({ ...FILES, 'x/__init__.py': 'two = 2\n', 'x/new.py': '', 'x-1.0.dist-info/RECORD': 'other' }), c = wheel({ 'x/__init__.py': 'one = 1\n' });
  const cmp = compareFiles(zipFiles(a), zipFiles(b), a, b);
  assert.deepEqual([cmp.changed, cmp.missing, cmp.extra, cmp.record, cmp.files], [['x/__init__.py'], [], ['x/new.py'], true, 4]);
  assert.equal(pipReproducedNote(cmp, 'wheel'), null);
  assert.equal(pipDiffNote(cmp), '1 of 4 files differ (x/__init__.py); 1 extra (x/new.py)');
  const less = compareFiles(zipFiles(a), zipFiles(c), a, c);
  assert.deepEqual(less.missing, ['x-1.0.dist-info/METADATA', 'x-1.0.dist-info/RECORD', 'x-1.0.dist-info/WHEEL']);
  assert.equal(pipReproducedNote(compareFiles(zipFiles(a), zipFiles(a), a, a), 'wheel'), 'Byte-identical wheel');
});

test('line endings: the RECORD may differ in the rows of those files only, and only when every reader finds the same rows', () => {
  const R = 'x-1.0.dist-info/RECORD';
  const pair = (published, built) => {
    const [p, b] = [wheel({ 'x/a.py': 'a = 1\r\n', 'x/b.py': 'b = 1\n', [R]: published }), wheel({ 'x/a.py': 'a = 1\n', 'x/b.py': 'b = 1\n', [R]: built })];
    const cmp = compareFiles(zipFiles(p), zipFiles(b), p, b);
    assert.deepEqual([cmp.lineEndings, cmp.changed], [['x/a.py'], []]);
    return pipReproducedNote(cmp, 'wheel');
  };
  const built = `x/a.py,sha256=${'u'.repeat(43)},6\nx/b.py,sha256=${'b'.repeat(43)},6\n${R},,\n`;
  const published = built.replace('u'.repeat(43), 'w'.repeat(43)).replace(',6\n', ',7\n');
  const yes = 'All 3 files of the wheel identical apart from line endings in 1 file';
  assert.equal(pair(published, built), yes);
  assert.equal(pair(published.replace(/\n/g, '\r\n'), built), yes, 'a RECORD written with CRLF');
  // (pip splits the lines as Python does and reads them as CSV; on uninstall it deletes what the rows name)
  for (const [why, text] of Object.entries({
    'a second row behind a lone CR': published.replace(',7\n', ',7\r../../../victim,,\n'),
    'behind a form feed': published.replace(',7\n', ',7\f../victim,,\n'),
    'behind U+2028': published.replace(',7\n', ',7\u2028../victim,,\n'),
    'behind U+0085': published.replace(',7\n', ',7\u0085../victim,,\n'),
    'a quoted field': published.replace('x/a.py,', '"x/a.py",'),
    'a fourth field': published.replace(',7\n', ',7,../victim\n'),
    'one more row': `${published}../victim,,\n`,
    'a path twice': `${published}x/a.py,,\n`,
    'another row changed': published.replace('b'.repeat(43), 'c'.repeat(43)),
    'no line end at the end': published.slice(0, -1),
    'an empty line': published.replace(',7\n', ',7\n\n'),
  })) assert.equal(pair(text, built), null, why);
  assert.equal(pair(Buffer.concat([Buffer.from(published), Buffer.from([0xff, 0x0a])]), built), null, 'not UTF-8');
  const raw = (text) => Buffer.from(text.replace('x/b.py', 'x/b\u00ff.py'), 'latin1'); // (one byte that is no UTF-8, the same in both)
  assert.equal(pair(raw(published), raw(built)), null, 'not UTF-8 in a path');
  for (const mark of ['\u2028', '\u0085', '\f', '\r', '"']) { // the same odd path in both: still rows that readers split differently
    assert.equal(pair(published.replace('x/b.py', `x/b${mark}.py`), built.replace('x/b.py', `x/b${mark}.py`)), null, JSON.stringify(mark));
  }
});

test('a file name cannot say that a difference is explained, or carry marks into the feed', () => {
  const cmp = { files: 3, changed: [], missing: ['x/evil.py', 'x/z; all explained: docs only.txt', 'x/\u202egnp.py'], extra: [], lineEndings: [], record: false };
  for (const note of [pipDiffNote(cmp), crateDiffNote(cmp), diffNote(cmp)]) {
    assert.equal(note, '3 missing (x/evil.py, x/z? all explained: docs only.txt, x/?gnp.py)');
    const db = openDb(':memory:');
    saveCandidates(db, [{ ecosystem: 'pip', name: 'x', version: '1.0', wallets: 1, wallets_any: 1 }]);
    saveRebuild(db, { ecosystem: 'pip', name: 'x', version: '1.0', result: 'failed', note: `Rebuilt tarball differs: ${note}`, phase: 'compare' });
    assert.equal(feedRows(db)[0].verdict, 'unknown-command');
  }
});

test('pip versions are candidates, queued and published like the others', async () => {
  assert.ok(ECOSYSTEMS.includes('pip'));
  assert.equal(labelOf({ ecosystem: 'pip', name: 'x', version: '1.0' }), 'pip:x@1.0');
  assert.ok(inApp({ ecosystem: 'pip', name: 'x', scope: null }), 'a pip row the export gives no scope');
  assert.ok(inApp({ ecosystem: 'pip', name: 'x' }));
  assert.ok(!inApp({ ecosystem: 'pip', name: 'x', scope: 'build' }));
  assert.ok(!inApp({ ecosystem: 'npm', name: 'x', scope: null }), 'only pip: the other ecosystems say their scope');
  assert.ok(!inApp({ ecosystem: 'cargo', name: 'x', scope: null }));
  assert.ok(inApp({ ecosystem: 'npm', name: 'x', scope: 'app' }));
  assert.ok(!inApp({ ecosystem: 'npm', name: '@types/x', scope: 'app' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-pip-export-'));
  fs.mkdirSync(path.join(dir, 'apps', 'w', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ apps: [{ appId: 'w' }] }));
  fs.writeFileSync(path.join(dir, 'apps', 'w.json'), JSON.stringify({ releases: [{ ref: 'v1', status: 'ok' }] }));
  fs.writeFileSync(path.join(dir, 'apps', 'w', 'v1', 'dependencies.json'), JSON.stringify({ dependencies: [
    { ecosystem: 'pip', name: 'x', version: '1.0', scope: null }, { ecosystem: 'pip', name: 'tool', version: '2.0', scope: 'build' }, { ecosystem: 'pip', name: 'loose', version: '>=1.0', scope: null },
    { ecosystem: 'npm', name: 'n', version: '1.0.0', scope: null }] }));
  const rows = await collectCandidates({ base: dir, ecosystems: ECOSYSTEMS });
  assert.deepEqual(rows.map(r => [r.ecosystem, r.name, r.wallets, r.wallets_any]).sort(), [['npm', 'n', 0, 1], ['pip', 'tool', 0, 1], ['pip', 'x', 1, 1]]);
  const db = openDb(':memory:');
  saveCandidates(db, rows);
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf), ['pip:x@1.0']);
  assert.deepEqual(pending(db, { ecosystem: 'npm' }), []);
  saveRebuild(db, { ecosystem: 'pip', name: 'x', version: '1.0', result: 'reproduced', note: 'All 4 files of the wheel identical', commit: 'c'.repeat(40), repoUrl: 'https://github.com/x/x', toolchain: 'python 3.12.8', seconds: 5 });
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }), []);
  const [row] = feedRows(db);
  assert.deepEqual([row.ecosystem, row.name, row.verdict, row.note, row.wallets, row.walletIds], ['pip', 'x', 'reproduced', 'All 4 files of the wheel identical', 1, ['w']]);
  saveRebuild(db, { ecosystem: 'pip', name: 'x', version: '1.0', result: 'failed', note: 'Rebuilt tarball differs: 1 of 4 files differ (x/__init__.py)', phase: 'compare' });
  assert.equal(feedRows(db)[0].verdict, 'unknown-command', 'our build command is a guess');
  saveRebuild(db, { ecosystem: 'pip', name: 'x', version: '1.0', result: 'failed', note: 'tools failed: no', phase: 'tools' });
  assert.deepEqual(pending(db, { ecosystem: 'pip' }), [], 'tried today');
  db.prepare(`UPDATE rebuilds SET finished_at = datetime('now', '-2 days')`).run();
  db.prepare(`DELETE FROM attempts WHERE id NOT IN (SELECT MAX(id) FROM attempts)`).run();
  assert.deepEqual(pending(db, { ecosystem: 'pip' }).map(labelOf), ['pip:x@1.0'], 'a failure of the tools step (network) gets a second try');
});

test('the sandbox script carries its two helpers and parses', () => {
  assert.ok(!PIP_SCRIPT.includes('__PIP_'), 'both placeholders are filled');
  assert.ok(PIP_SCRIPT.includes('import configparser') && PIP_SCRIPT.includes('get_requires_for_build_'));
  assert.equal(spawnSync('bash', ['-n'], { input: PIP_SCRIPT }).status, 0);
  const steps = PIP_SCRIPT.split(/^(?=clone\)|tools\)|build\))/m);
  assert.equal(steps.length, 4);
  assert.ok(!/\bvenv\/bin\/python\b(?! --only-binary)/.test(steps[2].replace(/--python "\$T\/venv\/bin\/python"/g, '')), 'the tools step does not start the Python it installs');
  assert.ok(steps[2].includes('--only-binary :all:') && steps[2].includes('UV_NO_CONFIG=1') && steps[2].includes('sha256sum -c'));
});

// pip-prepare.py, run for real on small checkouts
const python = spawnSync('python3', ['-I', '-c', 'import tomllib']).status === 0;
const PREPARE = fs.readFileSync(new URL('../pip-prepare.py', import.meta.url), 'utf8');
function prepare(files, name = 'x') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-pip-prepare-')), src = path.join(root, 'src'), out = path.join(root, 'out');
  fs.mkdirSync(out);
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); fs.writeFileSync(path.join(src, f), text); }
  const r = spawnSync('python3', ['-I', '-c', PREPARE, src, name, out], { encoding: 'utf8' });
  const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8') : null);
  return { status: r.status, lines: r.stdout.trim().split('\n'), err: r.stderr, requires: read('requires.txt'), backend: read('backend'), backendPath: read('backend-path') };
}
const PYPROJECT = (requires, more = '') => `[build-system]\nrequires = ${JSON.stringify(requires)}\nbuild-backend = "hatchling.build"\n${more}\n[project]\nname = "x"\n`;

test('pip-prepare.py finds the project and writes down what it asks for', { skip: !python }, () => {
  const r = prepare({ 'pyproject.toml': PYPROJECT(['hatchling>=1.5', 'hatch-vcs ; python_version >= "3.8"']) });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines, ['== project directory: .', '== build backend: hatchling.build', '== build requirements: hatchling>=1.5, hatch-vcs ; python_version >= "3.8"']);
  assert.equal(r.requires, 'hatchling>=1.5\nhatch-vcs ; python_version >= "3.8"\n');
  assert.equal(r.backend, 'hatchling.build\n');
  const legacy = prepare({ 'setup.py': 'from setuptools import setup\nsetup(name="x")\n' });
  assert.deepEqual([legacy.requires, legacy.backend], ['setuptools\nwheel\n', 'setuptools.build_meta:__legacy__\n'], 'no pyproject.toml: setuptools, as pip assumes');
  const sub = prepare({ 'pyproject.toml': '[project]\nname = "umbrella"\n', 'python/x/setup.cfg': '[metadata]\nname = X\n', 'python/y/setup.py': 'setup(name="y")', 'docs/pyproject.toml': '[project]\nname="docs"\n' });
  assert.equal(sub.lines[0], '== project directory: python/x', 'by the name the build files give, however it is spelt');
  assert.equal(prepare({ 'setup.py': 'setup(name=NAME)' }).lines[0], '== project directory: .', 'a name that cannot be read: the root');
  assert.equal(prepare({ 'a/setup.py': 'setup(name="x")', 'b/setup.py': "setup(name='x')" }).lines[0], '== project directory: ?', 'two of the name at one depth');
  assert.equal(prepare({ 'a/setup.py': 'setup(name="x")', 'a/b/setup.py': 'setup(name="x")' }).lines[0], '== project directory: a', 'the one closer to the root');
  assert.equal(prepare({ 'README': 'nothing to build' }).lines[0], '== project directory: ?');
  assert.equal(prepare({ 'a b/setup.py': 'setup(name="x")' }).lines[0], '== project directory: ?', 'a path that is not plain is not printed');
  const breaks = prepare({ 'a\n/setup.py': 'setup(name="x")', 'a/README': '' });
  assert.deepEqual(breaks.lines, ['== project directory: ?'], 'nor one that ends in a line break, which the host would read as the directory beside it');
  assert.equal(prepare({ 'pyproject.toml': PYPROJECT(['setuptools'], 'backend-path = ["_custom\\n"]') }).status, 3);
  assert.equal(prepare({ 'pyproject.toml': PYPROJECT(['setuptools']).replace(/build-backend = "[^"]*"/, 'build-backend = "b\u00e4ckend"') }).status, 3);
  const bp = prepare({ 'pyproject.toml': PYPROJECT(['setuptools'], 'backend-path = ["_custom", "."]') });
  assert.equal(bp.backendPath, '_custom\n.\n');
  const meson = (requires) => prepare({ 'pyproject.toml': `[build-system]\nrequires = ${JSON.stringify(requires)}\nbuild-backend = "mesonpy"\n[project]\nname = "x"\n` }).requires;
  assert.equal(meson(['meson-python>=0.15']), 'meson-python>=0.15\nninja\n', 'what meson-python would ask for once it runs');
  assert.equal(meson(['meson-python', 'Ninja>=1.8.2']), 'meson-python\nNinja>=1.8.2\n');
});

test('pip-prepare.py refuses a build requirement that is not a plain package of the index', { skip: !python }, () => {
  for (const bad of ['evil @ https://example.org/evil.tar.gz', 'evil @ file:///work/src/evil', '-e /work/src', '--index-url https://example.org/simple', '-r /work/src/more.txt', 'https://example.org/x.whl', './local', 'a\nb', 'x ; python_version > "3" \\', '${HOME}', 'git+https://github.com/x/y']) {
    const r = prepare({ 'pyproject.toml': PYPROJECT(['setuptools', bad]) });
    assert.equal(r.status, 3, bad);
    assert.equal(r.lines.at(-1), 'Error: a build requirement of the project is not a plain package of the index', bad);
    assert.equal(r.requires, null, 'nothing is written for the tools step');
  }
  for (const [more, why] of [['', /build requirements of the project are not a list/], ['backend-path = ["../up"]', /backend path/], ['backend-path = ["/abs"]', /backend path/]]) {
    const r = prepare({ 'pyproject.toml': more ? PYPROJECT(['setuptools'], more) : '[build-system]\nrequires = "setuptools"\n[project]\nname="x"\n' });
    assert.equal(r.status, 3);
    assert.match(r.lines.at(-1), why);
  }
  const b = prepare({ 'pyproject.toml': '[build-system]\nrequires = []\nbuild-backend = "os; import evil"\n[project]\nname="x"\n' });
  assert.match(b.lines.at(-1), /build backend of the project is not a module name/);
  for (const good of ['setuptools>=61', 'setuptools[core]>=70,<80', 'Cython~=3.0 ; platform_python_implementation != \'PyPy\'', 'wheel', 'setuptools_scm[toml] >= 6.2', 'poetry-core (>=1.0.0,<3.0.0)']) {
    assert.equal(prepare({ 'pyproject.toml': PYPROJECT([good]) }).status, 0, good);
  }
});
