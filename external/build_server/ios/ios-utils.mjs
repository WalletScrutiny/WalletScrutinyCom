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
  const assignment = lines[0].match(/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(.*)$/);
  let value = assignment ? assignment[1] : lines[0];
  const quoted = value.match(/^'([^']*)'$/) ?? value.match(/^"([^"\\$`]*)"$/);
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
          fail(new Error(`${path.basename(zipPath)} holds no ${entryName} (it holds: ${names.slice(0, 5).join(', ') || 'nothing'})`));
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
