// Rebuild one PyPI version in the sandbox and compare it with the file PyPI serves.
// Which file: the wheel that runs anywhere (`-none-any.whl`: Python files only, nothing
// compiled) when the version has one, as that is what pip installs; else the source archive.
// Wheels compiled per platform are not rebuilt: for a version that has only those next to
// its source archive, the archive is the file compared, and the note says so.
// A PyPI file does not name the commit it was built from: the repository is the one PyPI
// names, the commit the tag of the version. The build is the project's own build backend
// (PEP 517), run by pip-sandbox.sh with the Python and the build tools of the release day.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { noteNames, failureLine, CLONE_IMAGE } from '../source_analysis/rebuildNpm.mjs';
import { resolveRepo, pypiName } from '../source_analysis/sourceRepos.mjs';
import { lsRemoteTags, matchTag } from '../source_analysis/sourceIdentity.mjs';
import { sandboxArgs, runPhase, removeTree, CONTAINER_CLI, LIMITS } from './sandbox.mjs';
import { boundedLog } from './rebuild.mjs';
import { crateFiles } from './rebuild-cargo.mjs';

const inlined = (file) => {
  const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  if (text.includes("'")) throw new Error(`${file} must not contain a single quote: it is passed to python -c in single quotes`);
  return text;
};
export const PIP_SCRIPT = fs.readFileSync(new URL('./pip-sandbox.sh', import.meta.url), 'utf8')
  .replace('__PIP_PREPARE__', () => inlined('./pip-prepare.py')).replace('__PIP_BACKEND__', () => inlined('./pip-backend.py'));
// git, curl and a python3 that reads TOML (pip-prepare.py) are all it needs; the image the npm builds clone with has them.
// The Python that builds is not the image's: the tools step downloads the one of the release day.
export const PIP_IMAGE = CLONE_IMAGE;
const MAX_FILE_BYTES = 256 * 2 ** 20; // the host reads the published and the rebuilt file into memory to compare them
const MAX_UNPACKED_BYTES = 1024 * 2 ** 20;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const isCommit = (c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c);
const plainPath = (d) => typeof d === 'string' && /^[\w.@/+-]+$/.test(d) && !d.split('/').includes('..') && !d.startsWith('/');
// Name and version end up in addresses, in file names and in the sandbox's environment.
export const isPipName = (n) => typeof n === 'string' && /^[A-Za-z0-9]([A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/.test(n);
export const isPipVersion = (v) => typeof v === 'string' && /^\d[0-9A-Za-z.+-]{0,63}$/.test(v);

/**
 * What PyPI says of one version: { files: [{ filename, type, url, sha256, uploaded }] }, only
 * the files it serves from its own file host under a plain name. Throws 'HTTP 404' (as the last
 * words of the message) when PyPI does not have the version.
 */
export async function fetchPypiVersion(name, version, fetchImpl = fetch) {
  const url = `https://pypi.org/pypi/${encodeURIComponent(pypiName(name))}/${encodeURIComponent(version)}/json`;
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(60000), headers: { 'user-agent': 'walletscrutiny-dep-rebuilder' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const urls = (await r.json())?.urls;
  const files = (Array.isArray(urls) ? urls : []).filter(f => f && typeof f.filename === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}$/.test(f.filename)
    && typeof f.url === 'string' && f.url.startsWith('https://files.pythonhosted.org/packages/') && /^[\x21-\x7e]+$/.test(f.url)
    && /^[0-9a-f]{64}$/.test(f.digests?.sha256 || '') && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(f.upload_time_iso_8601 || ''))
    .map(f => ({ filename: f.filename, type: f.packagetype, url: f.url, sha256: f.digests.sha256, uploaded: f.upload_time_iso_8601 }));
  return { files };
}

/**
 * The file of a version to rebuild: { kind: 'wheel' | 'sdist', file, compiled }, or null when
 * there is none we can (only compiled wheels, or nothing). `compiled`: the version also has
 * wheels compiled per platform, which are not rebuilt.
 */
export function chooseFile(files) {
  const wheels = files.filter(f => f.type === 'bdist_wheel' && f.filename.endsWith('.whl'));
  // one that names Python 3 before one for Python 2 only; then by name, so the choice does not depend on PyPI's order
  const py3 = (f) => (/-(py3|py2\.py3)-none-any\.whl$/.test(f.filename) ? 0 : 1);
  const byName = (a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
  const pure = wheels.filter(f => f.filename.endsWith('-none-any.whl')).sort((a, b) => py3(a) - py3(b) || byName(a, b));
  if (pure.length) return { kind: 'wheel', file: pure[0], compiled: false };
  const tgz = (f) => (f.filename.endsWith('.tar.gz') ? 0 : 1);
  const sdists = files.filter(f => f.type === 'sdist' && /\.(tar\.gz|zip)$/.test(f.filename)).sort((a, b) => tgz(a) - tgz(b) || byName(a, b));
  if (sdists.length) return { kind: 'sdist', file: sdists[0], compiled: wheels.length > 0 };
  return null;
}

// Which Python the publisher ran is recorded nowhere. The newest one that was out on the day of
// the upload is taken, and nothing older than 3.8: the build tools of a day run on the Python of
// that day, and for files that hold nothing compiled the Python rarely changes what is built.
const PYTHONS = [['3.9', '2020-10-05'], ['3.10', '2021-10-04'], ['3.11', '2022-10-24'], ['3.12', '2023-10-02'], ['3.13', '2024-10-07'], ['3.14', '2025-10-07'], ['3.15', '2026-10-09']];
/** The Python to build with, for a file uploaded at a time: '3.12'. */
export function pythonAt(uploaded) {
  const day = String(uploaded).slice(0, 10);
  return PYTHONS.reduce((best, [version, since]) => (day >= since ? version : best), '3.8');
}

// The tool that wrote a wheel says so in it ("Generator: bdist_wheel (0.37.1)"). The package of
// that tool, to install at that very version: what a tool writes changes between its releases.
const GENERATORS = { bdist_wheel: 'wheel', setuptools: 'setuptools', flit: 'flit_core', hatchling: 'hatchling', 'poetry-core': 'poetry-core', poetry: 'poetry-core', 'pdm-backend': 'pdm-backend', uv: 'uv_build' };
/** The build tools a wheel names, as requirements at exact versions (`files`: wheelFiles of it); [] when it names none we know. */
export function generatorPins(files) {
  const record = [...files].find(([f]) => /^[^/]+\.dist-info\/WHEEL$/.test(f))?.[1];
  const said = /^Generator: *([A-Za-z_.-]+)[ (]+(\d[0-9A-Za-z.]{0,30})\)?\s*$/m.exec(record && record.length < 65536 ? record.toString('latin1') : '');
  const tool = said && Object.hasOwn(GENERATORS, said[1]) ? GENERATORS[said[1]] : null;
  if (!tool) return [];
  // wheel's own bdist_wheel: setuptools has one of its own from 70.1 on, and then says "setuptools" there
  return said[1] === 'bdist_wheel' ? [`${tool}==${said[2]}`, 'setuptools<70.1'] : [`${tool}==${said[2]}`];
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

const PACK200 = Buffer.from('PACK200');
/**
 * The files of a zip archive (a wheel) as Map path → content. Parsed here, so nothing of it
 * touches the host's file system. A zip says everything twice (a header before each file, and
 * a directory at the end), and readers differ in which of the two they believe and in what
 * they make of the rest: pip reads the directory, other installers read from the front. An
 * archive is taken only when it can be read in one way: every file once, each header saying
 * what the directory says, the entries one after the other from the first byte to the
 * directory with nothing between, the directory right before an end record that ends the
 * file. Throws on anything else, and on what a wheel does not have: zip64 records, links,
 * encryption, a comment, a second name for an entry in its extra field. (One zip64 field is
 * read: the sizes some tools repeat in an entry's header, when they are the directory's.)
 * `jar`: a directory entry may carry any Unix mode (Maven's archiver writes 0o177777 on some); a class
 * loader goes by the name, and directories are not among the files returned. And the archive may have the one comment
 * `PACK200`, which `pack200 --repack` leaves (Bouncy Castle's jars): these 7 bytes at the very end, the end record right
 * before them.
 */
export function zipFiles(buf, { jar = false } = {}) {
  const bad = (what) => { throw new Error(`Not a plain zip archive: ${what}`); };
  const repacked = buf.length - 22 - PACK200.length;
  const comment = jar && repacked >= 0 && buf.readUInt32LE(repacked) === 0x06054b50 && buf.subarray(-PACK200.length).equals(PACK200) ? PACK200.length : 0;
  const end = buf.length - 22 - comment;
  if (end < 0 || buf.readUInt32LE(end) !== 0x06054b50) bad('no end record at its very end');
  const total = buf.readUInt16LE(end + 10), cdSize = buf.readUInt32LE(end + 12), cdOffset = buf.readUInt32LE(end + 16);
  if (buf.readUInt16LE(end + 4) || buf.readUInt16LE(end + 6) || buf.readUInt16LE(end + 8) !== total) bad('an archive in several parts');
  if (buf.readUInt16LE(end + 20) !== comment) bad('a comment');
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) bad('a zip64 archive');
  // Python reads a zip64 record that sits before the end record whatever the end record says, and takes the directory it names.
  if (end >= 20 && buf.readUInt32LE(end - 20) === 0x07064b50) bad('a zip64 record');
  if (cdOffset + cdSize !== end) bad('a directory that does not end where the end record starts');
  // What may ride in an extra field: not a second name or comment (0x7075, 0x6375: some readers take that one), and not a
  // zip64 size. But for `sizes` (an entry's header, [unpacked, packed]): there some tools write the sizes a second time as
  // 64-bit numbers. A reader that takes those and one that does not read the same when they are the directory's sizes.
  const plainExtra = (extra, sizes = null) => {
    let at = 0;
    for (; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
      const id = extra.readUInt16LE(at), len = extra.readUInt16LE(at + 2);
      const repeated = id === 0x0001 && sizes && len === 16 && at + 20 <= extra.length && sizes.every((v, k) => extra.readBigUInt64LE(at + 4 + 8 * k) === BigInt(v));
      if ([0x0001, 0x7075, 0x6375].includes(id) && !repeated) bad('an extra field that changes a size or a name');
    }
    if (at !== extra.length) bad('an extra field of the wrong length');
  };
  const entries = [], names = new Set();
  let at = cdOffset;
  for (let i = 0; i < total; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== 0x02014b50) bad('a directory with fewer entries than it says');
    const e = { flags: buf.readUInt16LE(at + 8), method: buf.readUInt16LE(at + 10), crc: buf.readUInt32LE(at + 16), csize: buf.readUInt32LE(at + 20), usize: buf.readUInt32LE(at + 24), offset: buf.readUInt32LE(at + 42) };
    const nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), attributes = buf.readUInt32LE(at + 38), mode = attributes >>> 16;
    if (at + 46 + nameLen + extraLen > end) bad('a directory entry longer than the directory');
    if (buf.readUInt16LE(at + 32)) bad('an entry with a comment');
    if (buf.readUInt16LE(at + 34)) bad('an archive in several parts');
    if (e.flags & ~0x080e) bad('an entry that is encrypted or of an unknown kind'); // allowed: how it was deflated, sizes after the data, name in UTF-8
    // The format version an entry asks its reader for: deflate needs 2.0, tools that write 64-bit sizes say 4.5. Above that, readers refuse the entry or the archive.
    if (buf.readUInt16LE(at + 6) > 45) bad('an entry that asks for a newer format than deflate needs');
    if (e.method !== 0 && e.method !== 8) bad('an entry packed by another method than deflate');
    if (e.csize === 0xffffffff || e.usize === 0xffffffff || e.offset === 0xffffffff) bad('a zip64 archive');
    if (e.method === 0 && (e.csize !== e.usize || e.flags & 8)) bad('a stored entry whose size is not known up front');
    e.rawName = buf.subarray(at + 46, at + 46 + nameLen);
    // Without the UTF-8 flag a name is in an old code page that readers map differently: only ASCII then.
    if (!(e.flags & 0x800) && e.rawName.some(b => b < 0x20 || b > 0x7e)) bad('a name outside ASCII that is not marked as UTF-8');
    try { e.name = new TextDecoder('utf-8', { fatal: true }).decode(e.rawName); } catch { bad('a name that is not UTF-8'); }
    e.directory = e.name.endsWith('/');
    const parts = (e.directory ? e.name.slice(0, -1) : e.name).split('/');
    if (/[\0-\x1f\x7f\\]/.test(e.name) || parts.some(p => p === '' || p === '.' || p === '..')) bad('an entry whose path is not a plain relative one');
    // (the type an installer makes of it: a regular file, or nothing said; a directory only under a name that ends in a slash)
    const type = mode & 0o170000;
    if (!(type === 0 || type === 0o100000 || (e.directory && (type === 0o040000 || jar)))) bad('a link or another entry that is no file');
    // (and the older attributes next to it: read-only and archive mean nothing to an installer; a volume label is skipped by some, a directory is no file)
    if (attributes & 0xff & ~(e.directory ? 0x31 : 0x21)) bad('a link or another entry that is no file');
    if (e.directory && e.usize) bad('a directory with a size');
    if (names.has(e.name)) bad('two entries of one path');
    names.add(e.name);
    plainExtra(buf.subarray(at + 46 + nameLen, at + 46 + nameLen + extraLen));
    entries.push(e);
    at += 46 + nameLen + extraLen;
  }
  if (at !== end) bad('a directory with more in it than its entries');
  if (entries.reduce((sum, e) => sum + e.usize, 0) > MAX_UNPACKED_BYTES) bad('more than 1 GB unpacked');
  entries.sort((a, b) => a.offset - b.offset);
  const files = new Map();
  let expected = 0;
  for (const [i, e] of entries.entries()) {
    const next = entries[i + 1]?.offset ?? cdOffset, lo = e.offset;
    if (lo !== expected) bad('entries that do not follow one another from the first byte');
    if (lo + 30 > cdOffset || buf.readUInt32LE(lo) !== 0x04034b50) bad('an entry without its header');
    const nameLen = buf.readUInt16LE(lo + 26), extraLen = buf.readUInt16LE(lo + 28), data = lo + 30 + nameLen + extraLen, dataEnd = data + e.csize;
    if (dataEnd > cdOffset) bad('an entry longer than the archive');
    if (buf.readUInt16LE(lo + 6) !== e.flags || buf.readUInt16LE(lo + 8) !== e.method || !buf.subarray(lo + 30, lo + 30 + nameLen).equals(e.rawName)) bad('a header that says something else than the directory');
    if (buf.readUInt16LE(lo + 4) > 45) bad('an entry that asks for a newer format than deflate needs');
    plainExtra(buf.subarray(lo + 30 + nameLen, data), [e.usize, e.csize]);
    const header = [buf.readUInt32LE(lo + 14), buf.readUInt32LE(lo + 18), buf.readUInt32LE(lo + 22)], said = [e.crc, e.csize, e.usize];
    if (e.flags & 8) {
      // sizes after the data: the header may leave them empty, and a record of 12 or 16 bytes follows, which has to fill the room to the next entry
      if (header.some((v, k) => v !== 0 && v !== said[k])) bad('a header that says something else than the directory');
      const signed = next - dataEnd === 16 && buf.readUInt32LE(dataEnd) === 0x08074b50, from = signed ? dataEnd + 4 : dataEnd;
      if (!(signed || next - dataEnd === 12) || said.some((v, k) => buf.readUInt32LE(from + 4 * k) !== v)) bad('sizes after an entry that are not the directory\'s');
    } else if (header.some((v, k) => v !== said[k]) || dataEnd !== next) bad(dataEnd !== next ? 'entries that do not follow one another' : 'a header that says something else than the directory');
    expected = next;
    let body = buf.subarray(data, dataEnd);
    if (e.method === 8) {
      let inflated;
      try { inflated = zlib.inflateRawSync(body, { info: true, maxOutputLength: MAX_UNPACKED_BYTES }); } catch { bad('an entry that does not inflate'); }
      if (inflated.engine.bytesWritten !== e.csize) bad('an entry with data after its end');
      body = inflated.buffer;
    }
    if (body.length !== e.usize || crc32(body) !== e.crc) bad('an entry with another size or checksum than the directory says');
    if (!e.directory) files.set(e.name, Buffer.from(body));
  }
  if (expected !== cdOffset) bad('data between the entries and the directory');
  // A path that is a file and also a directory: which of them is on disk depends on the reader.
  for (const file of files.keys()) {
    if (names.has(`${file}/`)) bad('a path that is a file and a directory');
    for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) if (files.has(file.slice(0, i))) bad('a file below a path that is a file');
  }
  if (!files.size) bad('no file in it');
  return files;
}

/** The files of a wheel. */
export const wheelFiles = zipFiles;

/**
 * The files of a source archive, the one top directory (name-version/) dropped: a .tar.gz of one
 * gzip member and plain files, no links (as a crate, crateFiles) and with headers Python's
 * tarfile reads as this reader does (tgzFiles `python`), or the .zip old releases have.
 */
export function sdistFiles(buf, filename) {
  if (!filename.endsWith('.zip')) {
    try { return crateFiles(buf, { python: true }); } catch (e) { throw new Error(String(e.message).replace('Not a plain crate', 'Not a plain archive')); }
  }
  const files = new Map(), tops = new Set();
  for (const [name, body] of zipFiles(buf)) {
    const cut = name.indexOf('/');
    if (cut < 0) throw new Error('Not a plain archive: a file outside the top directory');
    tops.add(name.slice(0, cut));
    files.set(name.slice(cut + 1), body);
  }
  if (tops.size !== 1) throw new Error('Not a plain archive: more than one top directory');
  return files;
}

// A wheel's RECORD lists every other file with its hash and size, so it differs whenever one of them does.
const isRecord = (f) => /^[^/]+\.dist-info\/RECORD$/.test(f);
const lf = (b) => b.toString('latin1').replace(/\r\n/g, '\n');
// The rows of a RECORD, path → row, when every reader finds the same rows in it; else null. pip takes the lines
// as Python splits them (also at a lone CR, a form feed, U+2028 and more) and reads them as CSV, where a quote can
// hold a line break; an installer deletes on uninstall what the rows name. So: UTF-8, one "path,hash,size" per
// line, no quote, no comma in a path, none of those characters, each path once.
const RECORD_ROW = /^([^\x00-\x1f\x7f-\x9f\u2028\u2029",]+),((?:[a-z0-9]+=[A-Za-z0-9_-]+)?),([0-9]*)$/;
function recordRows(buf) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); } catch { return null; }
  const lines = text.split('\n');
  if (lines.pop() !== '') return null; // (the last line ends as the others do)
  const rows = new Map();
  for (const line of lines) {
    const row = RECORD_ROW.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (!row || rows.has(row[1])) return null;
    rows.set(row[1], `${row[2]},${row[3]}`);
  }
  return rows;
}
// Two RECORD files that differ: whether they list the same files and differ only in the rows of `files` (and in line endings).
function recordFollows(want, got, files) {
  const [a, b] = [recordRows(want), recordRows(got)];
  if (!a || !b || a.size !== b.size) return false;
  return [...a].every(([f, row]) => b.has(f) && (files.includes(f) || b.get(f) === row));
}

/**
 * Compare the published file's files with the rebuilt one's (Maps path → content), with the
 * bytes of both files. `lineEndings`: files that are equal once CRLF reads as LF (a Windows
 * checkout was published); as for npm packages and crates these count as reproduced, and the
 * note says so. `record`: a wheel's RECORD differs by more than the lines of those files.
 */
export function compareFiles(want, got, wantBuf, gotBuf) {
  const all = [...new Set([...want.keys(), ...got.keys()])].sort();
  const both = all.filter(f => want.has(f) && got.has(f) && !got.get(f).equals(want.get(f)));
  const lineEndings = both.filter(f => !isRecord(f) && lf(want.get(f)) === lf(got.get(f)));
  return {
    identical: sha256(wantBuf) === sha256(gotBuf),
    files: want.size,
    missing: all.filter(f => want.has(f) && !got.has(f)),
    extra: all.filter(f => !want.has(f) && got.has(f)),
    changed: both.filter(f => !isRecord(f) && !lineEndings.includes(f)),
    lineEndings,
    record: both.filter(isRecord).some(f => !recordFollows(want.get(f), got.get(f), lineEndings)),
  };
}

const KIND_WORDS = { wheel: 'wheel', sdist: 'source archive' };
/**
 * The note of a comparison that counts as reproduced, else null. `compiled`: the version also
 * has compiled wheels, which were not rebuilt; the note says so, so the claim stays exact.
 */
export function pipReproducedNote(cmp, kind, compiled = false) {
  if (cmp.missing.length || cmp.extra.length || cmp.changed.length || cmp.record) return null;
  const n = cmp.lineEndings.length;
  const what = cmp.identical ? `Byte-identical ${KIND_WORDS[kind]}` : `All ${cmp.files} files of the ${KIND_WORDS[kind]} identical${n ? ` apart from line endings in ${n} ${n === 1 ? 'file' : 'files'}` : ''}`;
  return compiled ? `${what}; the compiled wheels of this version were not rebuilt` : what;
}

/** One line on why a comparison failed, naming at most three files per kind. */
export function pipDiffNote(cmp) {
  const list = noteNames;
  const parts = [];
  if (cmp.changed.length) parts.push(`${cmp.changed.length} of ${cmp.files} files differ (${list(cmp.changed)})`);
  if (cmp.missing.length) parts.push(`${cmp.missing.length} missing (${list(cmp.missing)})`);
  if (cmp.extra.length) parts.push(`${cmp.extra.length} extra (${list(cmp.extra)})`);
  return parts.join('; ');
}

/**
 * The line of a Python build log that says why it failed: the last line that names an error of Python, of a build
 * tool or of uv; else what failureLine finds (the script's own "Error: ..." line, or the last line).
 */
export function pipFailureLine(log) {
  const lines = String(log).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('== '));
  return lines.findLast(l => /^([A-Za-z_][\w.]*(Error|Exception|Exit)\b.*:|error: |× )/.test(l)) || failureLine(lines.join('\n'));
}

// A version as PEP 440 compares it, as far as tags differ from it in practice: a leading v,
// upper case, and zeros in front of a number (2026.07.22 is 2026.7.22).
const versionKey = (v) => String(v).toLowerCase().replace(/^v/, '').replace(/(^|[^0-9])0+(?=\d)/g, '$1');
/**
 * The tag of a version among a repository's tags (Map tag → commit), or null. First the names
 * tags usually have (matchTag); then a tag that is the version once both are written the same
 * way, alone or behind the package's name, when exactly one tag is.
 */
export function pipTag(tags, name, version) {
  const usual = matchTag(tags, name, version);
  if (usual) return usual;
  const wanted = versionKey(version), named = pypiName(name);
  const same = [...tags.keys()].filter((t) => {
    const cut = /^(.*?)[-_/@]?(v?\d[^/@]*)$/i.exec(t);
    return cut && versionKey(cut[2]) === wanted && (cut[1] === '' || pypiName(cut[1]) === named || /^(rel|release|releases|version)$/i.test(cut[1]));
  });
  return same.length === 1 ? same[0] : null;
}

/**
 * Repository of a PyPI package (the registry's, cached in db.sources) and the tag of this
 * version. `unlisted` as in rebuild.mjs sourceOf.
 */
export async function pipSourceOf(db, name, version, { resolve = resolveRepo, lsRemote = lsRemoteTags } = {}) {
  let src = db.prepare(`SELECT repo_url FROM sources WHERE ecosystem = 'pip' AND name = ?`).get(name);
  if (!src) {
    const r = await resolve({ ecosystem: 'pip', name, version });
    db.prepare(`INSERT OR REPLACE INTO sources (ecosystem, name, repo_url) VALUES ('pip', ?, ?)`).run(name, r.url || null);
    src = { repo_url: r.url || null };
  }
  if (!src.repo_url) return null;
  return {
    repoUrl: src.repo_url,
    tagOf: async () => {
      let unlisted = null;
      const tags = await lsRemote(src.repo_url).catch((e) => { unlisted = e.message || 'git ls-remote failed'; return null; });
      const tag = tags ? pipTag(tags, name, version) : null;
      // (a tag goes to git as an argument and into the log: only a plain one)
      const plain = tag && /^[A-Za-z0-9][\w.@/+-]{0,200}$/.test(tag) && !tag.includes('..') ? tag : null;
      return { ref: plain, commit: plain && isCommit(tags.get(plain)) ? tags.get(plain) : null, unlisted };
    },
  };
}

// The build tools worth naming in a result, of all that were installed (uv lists them as " + name==version").
const NAMED_TOOLS = ['setuptools', 'wheel', 'flit-core', 'hatchling', 'poetry-core', 'pdm-backend', 'uv-build', 'setuptools-scm', 'hatch-vcs', 'cython', 'maturin', 'scikit-build-core', 'meson-python'];
/** "python 3.12.8, setuptools 75.8.0, wheel 0.45.1" from the log of a tools step. */
export function toolchainOf(log, python) {
  const said = /^== python (\d[\d.]{0,20})$/m.exec(log)?.[1] || python;
  const tools = [...String(log).matchAll(/^ \+ ([A-Za-z0-9][A-Za-z0-9._-]{0,60})==(\d[0-9A-Za-z.+-]{0,40})$/gm)]
    .map(m => [pypiName(m[1]), m[2]]).filter(([n]) => NAMED_TOOLS.includes(n)).sort((a, b) => NAMED_TOOLS.indexOf(a[0]) - NAMED_TOOLS.indexOf(b[0]));
  return [`python ${said}`, ...tools.map(([n, v]) => `${n} ${v}`)].join(', ');
}

/**
 * Never throws for a failed build, only for a registry the host cannot reach. The row's `phase`
 * says where a failure happened: source, clone, tools (the steps that need the network, which
 * the service tries a second time later), build or compare. `unsupported`: PyPI does not have
 * the version, or has no file of it that we rebuild, so there is nothing to compare with.
 */
export async function rebuildPip({ name, version, source, workRoot, fetchImpl = fetch, cli = CONTAINER_CLI, limits = LIMITS }) {
  const skip = (note) => ({ ecosystem: 'pip', name, version, result: 'unsupported', note, phase: 'source', seconds: 0 });
  if (!isPipName(name) || !isPipVersion(version)) return skip('Not a PyPI name and version');
  let facts;
  try { facts = await fetchPypiVersion(name, version, fetchImpl); } catch (e) {
    if (/HTTP 404$/.test(e.message)) return skip('Not on PyPI');
    throw e;
  }
  const choice = chooseFile(facts.files);
  if (!choice) return skip(facts.files.some(f => f.type === 'bdist_wheel') ? 'PyPI has only compiled wheels of this version, no source archive' : 'PyPI has no wheel or source archive of this version');
  const slug = `pip+${pypiName(name)}@${version.replace(/[^a-zA-Z0-9.-]/g, '_')}`; // (+: no npm package's work folder has it before the @)
  const dir = path.join(workRoot, slug);
  removeTree(dir);
  try {
    return await rebuildIn(dir, { name, version, source, choice, slug, fetchImpl, cli, limits });
  } catch (e) {
    removeTree(dir); // nothing of a build that could not be judged stays on disk
    throw e;
  }
}

async function rebuildIn(dir, { name, version, source, choice, slug, fetchImpl, cli, limits }) {
  const { kind, file, compiled } = choice;
  const workDir = path.join(dir, 'work'), outDir = path.join(dir, 'out');
  fs.mkdirSync(workDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(dir, 'build.log');
  const t0 = Date.now();

  const r = await fetchImpl(file.url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${file.url}: HTTP ${r.status}`);
  const registryBuf = Buffer.from(await r.arrayBuffer());
  const x = sha256(registryBuf);
  if (file.sha256 !== x) throw new Error(`${name}@${version}: the downloaded file does not have the registry's checksum`);
  const row = { ecosystem: 'pip', name, version, sha256: x, artifact: file.filename, commit: null, ref: null, repoUrl: source?.repoUrl || null, toolchain: null,
    sandbox: 'clone+tools: network, no code of the repository runs; build: no network', log: logFile };
  const done = (result, note, phase = null) => {
    removeTree(workDir);
    return { ...row, result, note, phase, seconds: Math.round((Date.now() - t0) / 1000) };
  };

  const read = (buf) => (kind === 'wheel' ? wheelFiles(buf) : sdistFiles(buf, file.filename));
  let published;
  try { published = read(registryBuf); } catch (e) { return done('failed', `The registry's file could not be read: ${String(e.message).slice(0, 120)}`, 'compare'); }
  if (!source?.repoUrl) return done('failed', 'No source repository found for this package');
  const tag = await source.tagOf();
  if (!tag.ref) {
    return tag.unlisted
      ? done('failed', `The source repository could not be read: ${tag.unlisted.slice(0, 160)}`, 'source')
      : done('failed', 'The repository has no tag for this version');
  }
  row.ref = tag.ref; row.commit = tag.commit;
  const python = pythonAt(file.uploaded);
  fs.writeFileSync(logFile, `== ${name}@${version} ${file.filename} registry sha256 ${x}\n== image ${PIP_IMAGE}\n== uploaded ${file.uploaded}\n`);
  const env = { REPO: source.repoUrl, REF: tag.ref, NAME: name, VERSION: version, KIND: kind, DIR: '', PYV: python, NEWER: file.uploaded, EPOCH: String(Math.floor(new Date(file.uploaded).getTime() / 1000)) };
  const cname = `dr-${process.pid}-${slug.replace(/[^a-zA-Z0-9.-]/g, '_')}`.slice(0, 100);
  const HOW = { clone: 'network, git only', tools: 'network, no code of the repository runs', build: 'no network' };
  const runIn = (phase, more = {}) => {
    fs.appendFileSync(logFile, `\n=== phase ${phase} (${HOW[phase]})\n`);
    const name2 = `${cname}-${phase}`;
    const out = phase === 'build' ? outDir : null;
    return runPhase({
      cli, name: name2, logFile, workDir, outDir: out, limits,
      args: sandboxArgs({ image: PIP_IMAGE, name: name2, workDir, outDir: out, env: { ...env, ...more, PHASE: phase }, network: phase === 'build' ? 'none' : 'default', cli, limits, script: PIP_SCRIPT }),
    });
  };
  // The part of the log a step wrote. A log that outgrew its limit was cut in the middle (boundedLog) and may have lost where the step starts: then nothing is taken from it.
  const logOf = (phase) => { const text = boundedLog(logFile), from = text.lastIndexOf(`\n=== phase ${phase} (`); return from < 0 ? '' : text.slice(from); };
  const stopped = (run, phase) => run.timedOut ? done('failed', `The ${phase} step did not finish in ${limits.phaseMs / 60000} minutes`, phase)
    : run.tooBig ? done('failed', `The ${phase} step used more than ${Math.round(limits.diskBytes / 2 ** 30)} GB of disk`, phase) : null;

  let run = await runIn('clone');
  if (stopped(run, 'clone')) return stopped(run, 'clone');
  if (run.code !== 0) return done('failed', `clone failed: ${failureLine(logOf('clone')).slice(0, 160)}`, 'clone');
  // What the clone step says (pip-sandbox.sh, pip-prepare.py): whole lines, the last of each.
  const said = (what) => logOf('clone').split('\n').filter(l => l.startsWith(what)).pop()?.slice(what.length);
  const cloned = /^[0-9a-f]{40}(?= |$)/.exec(said('commit ') || '')?.[0];
  if (cloned) row.commit = cloned;
  const at = said('== project directory: ');
  if (at == null || !plainPath(at)) return done('failed', 'The source repository does not have exactly one project of this name at that tag');
  env.DIR = at === '.' ? '' : at;

  // The tools the published wheel names, at their versions; when those cannot be had together with what the project asks for, without them.
  const pins = kind === 'wheel' ? generatorPins(published) : [];
  const tries = pins.length ? [pins, []] : [[]];
  let ready = false, firstFailure = null;
  for (const wanted of tries) {
    run = await runIn('tools', { PINS: wanted.join(' ') });
    if (stopped(run, 'tools')) return stopped(run, 'tools');
    row.toolchain = toolchainOf(logOf('tools'), python);
    if (run.code === 0) { ready = true; break; }
    firstFailure ??= `tools failed: ${pipFailureLine(logOf('tools')).slice(0, 160)}`;
  }
  if (!ready) return done('failed', firstFailure, 'tools');

  run = await runIn('build');
  if (stopped(run, 'build')) return stopped(run, 'build');
  if (run.code !== 0) return done('failed', `build failed: ${pipFailureLine(logOf('build')).slice(0, 160)}`, 'build');

  // What the build left: from the source archive it made, and from the checkout. The closer one is judged
  // (fewest files that differ). Whatever is in the output directory: only a regular file is read, up to the size limit.
  const outputs = kind === 'wheel' ? ['via-sdist.whl', 'direct.whl'] : ['sdist.tar.gz'];
  const differing = (c) => c.changed.length + c.missing.length + c.extra.length + (c.record ? 1 : 0);
  let cmp = null, unreadable = null;
  for (const f of outputs) {
    if (!fs.readdirSync(outDir).includes(f)) continue;
    const built = path.join(outDir, f), stat = fs.lstatSync(built);
    if (!stat.isFile()) { unreadable ??= 'The build step left something other than a file'; continue; }
    if (stat.size > MAX_FILE_BYTES) { unreadable ??= `The rebuilt file is larger than ${MAX_FILE_BYTES / 2 ** 20} MB`; continue; }
    let c;
    try { const buf = fs.readFileSync(built); c = compareFiles(published, kind === 'wheel' ? wheelFiles(buf) : sdistFiles(buf, f), registryBuf, buf); } catch (e) { unreadable ??= `The rebuilt file could not be read: ${String(e.message).slice(0, 120)}`; continue; }
    fs.appendFileSync(logFile, `== comparison of ${f} ${JSON.stringify({ ...c, missing: c.missing.slice(0, 50), extra: c.extra.slice(0, 50), changed: c.changed.slice(0, 50), lineEndings: c.lineEndings.slice(0, 50) }).slice(0, 20000)}\n`);
    if (!cmp || differing(c) < differing(cmp)) cmp = c;
  }
  if (!cmp) return done('failed', unreadable || 'The build left no file to compare', 'compare');
  const ok = pipReproducedNote(cmp, kind, compiled);
  if (ok) return done('reproduced', ok);
  return done('failed', `Rebuilt tarball differs: ${pipDiffNote(cmp) || 'only the record of the files (RECORD)'}`.slice(0, 400), 'compare');
}
