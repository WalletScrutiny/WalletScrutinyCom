// Small helpers of the iOS verifications that need nothing else of ABS, so the
// driver (verify.mjs), which runs as its own process, can use them too.

import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { open as openZip } from 'yauzl';

// What the driver leaves in its output folder when it ends without a result:
// { stage, runUrl }, for the Buzz message about it.
export const FAILURE_FILE = 'IOS_FAILURE.json';

// The lines of a result's notes that name files of the app. The names are the
// app's own text, so these lines never go into a Buzz message.
export const FILE_NAMES_NOTE = /^(?:Differing|Accepted by name only): /;

export const sha256Hex = data => createHash('sha256').update(data).digest('hex');

export function sha256OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * The secret a file holds: either the bare value, or a shell line that sets
 * it (export NAME='value'), which is how the ipatool passphrase is kept so a
 * shell can source it. Throws without naming the content.
 */
export function readSecretFile(filePath, name) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`${name}: cannot read ${filePath} (${error.code ?? 'error'})`);
  }
  const lines = content.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (lines.length !== 1) {
    throw new Error(`${name}: ${filePath} must hold exactly one line with the secret`);
  }
  // A shell line only when it looks like one: export NAME=..., or NAME=...
  // with a name in capitals. A bare secret may hold "=" itself (base64, also
  // as padding at its end) and must not be cut at it.
  let assignment = lines[0].match(/^export\s+[A-Za-z_][A-Za-z0-9_]*=(.*)$/) ?? lines[0].match(/^[A-Z_][A-Z0-9_]*=(.*)$/);
  if (assignment && /^=*$/.test(assignment[1]) && !lines[0].startsWith('export')) {
    assignment = null;
  }
  let value = assignment ? assignment[1] : lines[0];
  const quoted = assignment && (value.match(/^'([^']*)'$/) ?? value.match(/^"([^"\\$`]*)"$/));
  if (quoted) {
    value = quoted[1];
  }
  if (!value || /\s/.test(value)) {
    throw new Error(`${name}: ${filePath} does not hold a usable secret`);
  }
  return value;
}

/**
 * A build script as a workflow input: gzip, then base64. GitHub limits all
 * inputs of a dispatch together to 65,535 characters, and a script can be
 * 48 KB, which base64 alone would push over it.
 */
export function encodeRecipe(content, maxChars) {
  const encoded = zlib.gzipSync(content, { level: 9 }).toString('base64');
  if (encoded.length > maxChars) {
    throw new Error(`the build script is too large to send to the Mac: ${encoded.length} characters after gzip and base64, the limit is ${maxChars}`);
  }
  return encoded;
}

export function decodeRecipe(encoded) {
  return zlib.gunzipSync(Buffer.from(encoded, 'base64'));
}

/**
 * Write the one entry called entryName of a zip to destinationPath. Nothing
 * else of the archive is written, and no name from it is used as a path.
 * Rejects when the entry is missing, there twice, or larger than maxBytes.
 */
export function extractZipEntry(zipPath, entryName, destinationPath, { maxBytes }) {
  return new Promise((resolve, reject) => {
    // autoClose would close the file after the last entry, before the wanted
    // one is read.
    openZip(zipPath, { lazyEntries: true, autoClose: false }, (openError, zipFile) => {
      if (openError) {
        reject(new Error(`cannot read ${path.basename(zipPath)}: ${openError.message}`));
        return;
      }
      const names = [];
      let wanted = null;
      const fail = error => {
        zipFile.close();
        fs.rmSync(destinationPath, { force: true });
        reject(error);
      };
      zipFile.on('error', fail);
      zipFile.on('entry', entry => {
        names.push(entry.fileName);
        if (entry.fileName === entryName) {
          if (wanted) {
            fail(new Error(`${path.basename(zipPath)} holds ${entryName} twice`));
            return;
          }
          wanted = entry;
        }
        zipFile.readEntry();
      });
      zipFile.on('end', () => {
        if (!wanted) {
          fail(new Error(`${path.basename(zipPath)} holds no ${entryName} (it holds: ${names.slice(0, 5).map(name => plainText(name, 60)).join(', ') || 'nothing'})`));
          return;
        }
        if (wanted.uncompressedSize > maxBytes) {
          fail(new Error(`${entryName} is ${wanted.uncompressedSize} bytes, more than the ${maxBytes} allowed`));
          return;
        }
        zipFile.openReadStream(wanted, (streamError, stream) => {
          if (streamError) {
            fail(streamError);
            return;
          }
          const out = fs.createWriteStream(destinationPath, { mode: 0o600 });
          stream.on('error', fail);
          out.on('error', fail);
          out.on('close', () => {
            zipFile.close();
            resolve();
          });
          stream.pipe(out);
        });
      });
      zipFile.readEntry();
    });
  });
}

// The whole of a zip entry, or only its SHA-256 without keeping it; refused
// past maxBytes.
function readEntry(zipFile, entry, maxBytes, keepData) {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > maxBytes) {
      reject(new Error(`${plainText(entry.fileName, 80)} is ${entry.uncompressedSize} bytes, more than the ${maxBytes} allowed`));
      return;
    }
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      const chunks = [];
      const hash = createHash('sha256');
      stream.on('error', reject);
      stream.on('data', chunk => {
        hash.update(chunk);
        if (keepData) {
          chunks.push(chunk);
        }
      });
      stream.on('end', () => resolve({ data: keepData ? Buffer.concat(chunks) : null, sha256: hash.digest('hex') }));
    });
  });
}

/**
 * The entries of a zip that `wanted(name)` picks: resolves to
 * [{ name, data, sha256 }] in the zip's order, data null unless keepData.
 * Rejects when one is larger than maxBytes or more than maxEntries are
 * picked. No name from the archive is used as a path.
 */
export function readZipEntries(zipPath, wanted, { maxBytes, maxEntries = 100, keepData = true }) {
  return new Promise((resolve, reject) => {
    openZip(zipPath, { lazyEntries: true, autoClose: false }, (openError, zipFile) => {
      if (openError) {
        reject(new Error(`cannot read ${path.basename(zipPath)}: ${openError.message}`));
        return;
      }
      const found = [];
      const fail = error => {
        zipFile.close();
        reject(new Error(`cannot read ${path.basename(zipPath)}: ${error.message}`));
      };
      zipFile.on('error', fail);
      zipFile.on('end', () => {
        zipFile.close();
        resolve(found);
      });
      zipFile.on('entry', async entry => {
        try {
          if (!entry.fileName.endsWith('/') && wanted(entry.fileName)) {
            if (found.length >= maxEntries) {
              throw new Error(`more than ${maxEntries} entries of the kind wanted`);
            }
            const { data, sha256 } = await readEntry(zipFile, entry, maxBytes, keepData);
            found.push({ name: entry.fileName, data, sha256 });
          }
          zipFile.readEntry();
        } catch (error) {
          fail(error);
        }
      });
      zipFile.readEntry();
    });
  });
}

/** Whether a name in an IPA is an asset catalog, which the comparer only compares with assetutil. */
export const isAssetCatalog = name => name.startsWith('Payload/') && path.posix.basename(name) === 'Assets.car';

/**
 * A value that others wrote (a file name from an app, a key of its
 * Info.plist), made safe to show in a note: letters, digits and a few signs,
 * everything else a "?", cut to maxLength. No "@", so it cannot mention
 * anyone, and nothing a renderer reads as markup.
 */
export function plainText(value, maxLength = 120) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9 ._/+-]/g, '?');
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

// Whether the comparer's report can carry this entry on one line of its own:
// no control character (a line break in a name starts a new line of the
// report), and the name inside the app, which is what the report prints, does
// not start with a space (an indented line reads as a detail of the file
// before). `name` is the name's bytes as the zip holds them: a zip reader
// that decodes them may show a control character as a harmless sign (yauzl
// does, for names not flagged as UTF-8) where Python's reads it as it is.
function fitsOneReportLine(name) {
  if (name.some(byte => byte < 0x20 || byte === 0x7f)) {
    return false;
  }
  const parts = name.toString('latin1').split('/');
  return !(parts[0] === 'Payload' && parts.length > 2 && parts.slice(2).join('/').startsWith(' '));
}

const MACH_O_THIN_64 = 0xfeedfacf;
const LC_ENCRYPTION_INFO_64 = 0x2c;
const MACH_O_HEADER_BYTES = 32;
const MACH_O_COMMANDS_MAX_BYTES = 1024 * 1024;

/** Whether the start of a file is a 64-bit Mach-O whose load commands mark its code as encrypted. */
export function isMarkedEncrypted(head) {
  if (head.length < MACH_O_HEADER_BYTES || head.readUInt32LE(0) !== MACH_O_THIN_64) {
    return false;
  }
  const commandCount = head.readUInt32LE(16);
  let offset = MACH_O_HEADER_BYTES;
  for (let index = 0; index < commandCount && offset + 8 <= head.length; index++) {
    const command = head.readUInt32LE(offset);
    const size = head.readUInt32LE(offset + 4);
    if (command === LC_ENCRYPTION_INFO_64 && offset + 20 <= head.length && head.readUInt32LE(offset + 16) !== 0) {
      return true;
    }
    if (size < 8) {
      break;
    }
    offset += size;
  }
  return false;
}

// The first `wanted` bytes of a zip entry (fewer when it is shorter).
function readEntryHead(zipFile, entry, wanted) {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          stream.destroy();
          resolve(Buffer.concat(chunks).subarray(0, wanted));
        }
      };
      stream.on('error', streamError => { if (!done) { done = true; reject(streamError); } });
      stream.on('data', chunk => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= wanted) {
          finish();
        }
      });
      stream.on('end', finish);
    });
  });
}

/**
 * What ABS checks in an IPA itself before it trusts the comparer's report on
 * it: resolves to { files, oddNames, encrypted }, the number of files, how
 * many have a name that would not stay on one line of the report, and the
 * names of the executables whose code is marked as encrypted.
 */
export function inspectIpa(zipPath) {
  return new Promise((resolve, reject) => {
    // decodeStrings: false gives the names as bytes (see fitsOneReportLine).
    // No name from the archive is used as a path here.
    openZip(zipPath, { lazyEntries: true, autoClose: false, decodeStrings: false }, (openError, zipFile) => {
      if (openError) {
        reject(new Error(`cannot read ${path.basename(zipPath)}: ${openError.message}`));
        return;
      }
      const found = { files: 0, oddNames: 0, encrypted: [] };
      const fail = error => {
        zipFile.close();
        reject(new Error(`cannot read ${path.basename(zipPath)}: ${error.message}`));
      };
      zipFile.on('error', fail);
      zipFile.on('end', () => {
        zipFile.close();
        resolve(found);
      });
      zipFile.on('entry', async entry => {
        try {
          if (entry.fileName[entry.fileName.length - 1] !== 0x2f) {
            found.files += 1;
            if (!fitsOneReportLine(entry.fileName)) {
              found.oddNames += 1;
            }
            if (entry.uncompressedSize >= MACH_O_HEADER_BYTES) {
              let head = await readEntryHead(zipFile, entry, MACH_O_HEADER_BYTES);
              if (head.length >= MACH_O_HEADER_BYTES && head.readUInt32LE(0) === MACH_O_THIN_64) {
                const commandsSize = Math.min(head.readUInt32LE(20), MACH_O_COMMANDS_MAX_BYTES);
                head = await readEntryHead(zipFile, entry, MACH_O_HEADER_BYTES + commandsSize);
                if (isMarkedEncrypted(head)) {
                  found.encrypted.push(entry.fileName.toString('utf8'));
                }
              }
            }
          }
          zipFile.readEntry();
        } catch (error) {
          fail(error);
        }
      });
      zipFile.readEntry();
    });
  });
}

/** Seconds as "1 h 05 min" or "7 min". */
export function formatDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min` : `${minutes} min`;
}

/** Of a text longer than maxBytes, the start and the end with a note between. */
export function capText(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) {
    return text;
  }
  const half = Math.floor(maxBytes / 2);
  const buffer = Buffer.from(text);
  const skipped = buffer.length - 2 * half;
  return `${buffer.subarray(0, half).toString()}\n\n[... ${skipped} bytes of the log left out ...]\n\n${buffer.subarray(buffer.length - half).toString()}`;
}
