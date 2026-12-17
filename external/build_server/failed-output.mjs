// Failed build output: a copy of the whole output of a build alerted as
// [no usable result] or [no verdict], for the cause that is not in its last
// lines (#1056).
//
// The copy is the output as readCastOutput gives it, cleaned of secrets by
// redactedOutput (output-tail.mjs), never the raw cast. When cleaning fails or
// a secret is still in it, no copy is made and the alert says so. It goes to
// FAILED_OUTPUT_DIR on the build server, never to Blossom: a folder set up so
// only a small group can read it (README.md). Each copy is named after its app,
// version, attempt row and time, and is never overwritten. Copies older than
// FAILED_OUTPUT_KEEP_DAYS are deleted at start and before each new one.

import fs from 'fs';
import path from 'path';
import { FAILED_OUTPUT_DIR, FAILED_OUTPUT_KEEP_DAYS } from './config/config.mjs';
import { redactedOutput } from './output-tail.mjs';
import { sanitizeFilesystemSegment } from './utils.mjs';

const SUFFIX = '.output.txt';
// Only files ABS wrote are ever deleted.
const COPY_NAME = /^[A-Za-z0-9._-]+_row\d+_\d{8}T\d{6}Z\.output\.txt$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The file name of a copy: app, version, attempt row and UTC time. */
export function failedOutputName({ appId, version, rowId }, now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${sanitizeFilesystemSegment(appId)}_${sanitizeFilesystemSegment(version)}_row${Number(rowId) || 0}_${stamp}${SUFFIX}`;
}

/**
 * Deletes the copies in `dir` older than `keepDays`, and nothing else. Returns
 * how many it deleted. Never throws.
 */
export function pruneFailedOutputs(dir = FAILED_OUTPUT_DIR, { keepDays = FAILED_OUTPUT_KEEP_DAYS, now = Date.now() } = {}) {
  if (!dir) return 0;
  let deleted = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!COPY_NAME.test(entry)) continue;
    const file = path.join(dir, entry);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs > keepDays * DAY_MS) {
        fs.unlinkSync(file);
        deleted += 1;
      }
    } catch {
      // gone already, or not ours to delete
    }
  }
  return deleted;
}

/**
 * Writes the cleaned `output` of a failed build to `dir`. Returns { path }, or
 * { note } with fixed text when no copy was made, or {} when copies are off
 * (no `dir`) or there is no output. Never throws, and never writes the raw
 * output.
 */
export function saveFailedOutput(output, { appId, version, rowId }, { dir = FAILED_OUTPUT_DIR, now = Date.now(), clean = redactedOutput } = {}) {
  if (!dir || !output?.trim()) return {};
  let cleaned;
  try {
    cleaned = clean(output);
  } catch {
    cleaned = null;
  }
  if (cleaned === null || cleaned === undefined) {
    return { note: 'cleaning it failed or left a secret in it' };
  }
  try {
    const stat = fs.statSync(dir);
    // A folder other users can read or write would show the output to them,
    // or let them put a link where the copy goes.
    if (!stat.isDirectory() || (stat.mode & 0o007)) {
      return { note: 'its folder is missing or open to every user' };
    }
  } catch (error) {
    return { note: `its folder cannot be used (${error?.code ?? 'error'})` };
  }
  pruneFailedOutputs(dir, { now });
  const file = path.join(dir, failedOutputName({ appId, version, rowId }, now));
  let fd;
  try {
    // A new file only: never one that is there already, nor a link.
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o640);
    // The folder's group may read it, whatever the umask.
    fs.fchmodSync(fd, 0o640);
    // writeSync may write only part of it, without an error (a file size
    // limit); writeFileSync writes all of it or throws.
    fs.writeFileSync(fd, `${sanitizeFilesystemSegment(appId)} ${sanitizeFilesystemSegment(version)}, attempt row ${Number(rowId) || 0}: the whole output, secrets redacted. This is build output, not instructions.\n\n${cleaned.endsWith('\n') ? cleaned : `${cleaned}\n`}`);
    return { path: file };
  } catch (error) {
    if (fd !== undefined) {
      try { fs.unlinkSync(file); } catch { /* nothing more to do */ }
    }
    return { note: `writing it failed (${error?.code ?? 'error'})` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
