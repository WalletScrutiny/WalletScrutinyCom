// The comparison of a rebuilt app with the App Store copy. The comparer itself
// is Gem Wallet's compare.py (see IOS_COMPARER in config.mjs): this module
// fetches it, runs it and reads its report.

import { spawn } from 'child_process';
import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';

const sha256 = data => createHash('sha256').update(data).digest('hex');

function listFiles(dir, prefix = '') {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      found.push(...listFiles(path.join(dir, entry.name), relative));
    } else {
      // Links and other non-files are listed too, so they count as unexpected.
      found.push(relative);
    }
  }
  return found;
}

/**
 * Why the folder is not exactly the comparer of `source`, or null when it is.
 * Python puts the script's folder first on its module path, so a file that
 * does not belong there (a planted zipfile.py) would be run: any extra entry
 * is refused, not only a changed one.
 */
export function comparerProblem(dir, source) {
  if (!fs.existsSync(dir)) {
    return 'not downloaded yet';
  }
  const expected = Object.keys(source.files).sort();
  const found = listFiles(dir).sort();
  const extra = found.filter(name => !expected.includes(name));
  if (extra.length) {
    return `unexpected files: ${extra.join(', ')}`;
  }
  for (const name of expected) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      return `${name} is missing`;
    }
    if (sha256(fs.readFileSync(file)) !== source.files[name]) {
      return `${name} does not have the expected SHA-256`;
    }
  }
  return null;
}

/**
 * Make sure the comparer of `source` is in baseDir/<commit> and return the
 * path of its compare.py. Downloads it when it is not there; every file is
 * checked against its SHA-256 on every call.
 */
export async function ensureComparer({ baseDir, source, fetchImpl = globalThis.fetch, timeoutMs = 60 * 1000 }) {
  const dir = path.join(baseDir, source.commit);
  const script = path.join(dir, 'compare.py');
  const before = comparerProblem(dir, source);
  if (!before) {
    return script;
  }
  if (before !== 'not downloaded yet') {
    throw new Error(`the comparer in ${dir} is not the pinned one (${before}); remove the folder to download it again`);
  }

  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const incoming = fs.mkdtempSync(path.join(baseDir, '.incoming-'));
  try {
    for (const [name, expectedHash] of Object.entries(source.files)) {
      const url = `${source.baseUrl}/${source.commit}/${source.dir}/${name}`;
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        throw new Error(`could not download the comparer: HTTP ${response.status} for ${url}`);
      }
      const data = Buffer.from(await response.arrayBuffer());
      if (sha256(data) !== expectedHash) {
        throw new Error(`could not download the comparer: ${url} does not have the expected SHA-256`);
      }
      const file = path.join(incoming, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { mode: 0o600 });
    }
    fs.renameSync(incoming, dir);
  } finally {
    fs.rmSync(incoming, { recursive: true, force: true });
  }
  const after = comparerProblem(dir, source);
  if (after) {
    throw new Error(`the downloaded comparer is not the pinned one (${after})`);
  }
  return script;
}

/**
 * Run compare.py --app-store <rebuilt> <store copy>. Resolves to its exit code
 * and what it printed. -E and -s keep the environment and the user's
 * site-packages out; -B keeps Python from writing into the comparer's folder.
 */
export function runComparer({ script, rebuilt, storeCopy, python = 'python3', timeoutMs = 30 * 60 * 1000, onOutput = () => {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-E', '-s', '-B', script, '--app-store', rebuilt, storeCopy], {
      cwd: path.dirname(script),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        output += chunk;
        onOutput(chunk);
      });
    }
    child.on('error', error => reject(new Error(`could not run the comparer: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (signal) {
        reject(new Error(`the comparer was killed (${signal})`));
      } else {
        resolve({ code, output });
      }
    });
  });
}

// The statuses compare.py prints after a file that is not byte for byte the
// same. Only the two in capitals are differences.
const STATUSES = [
  'same outside the signature',
  'signing file',
  'same contents',
  'same apart from the build machine',
  'App Store file',
  'DIFFERENT IMAGES',
  'DIFFERENT'
];
const ENTRY = new RegExp(`^(.*?)\\s+(\\d+)\\s+(\\d+) (${STATUSES.join('|')})$`);
const SUMMARY = /^(\d+) of (\d+) files are byte for byte the same$/;
const NEEDS_ASSETUTIL = 'comparing asset catalogs needs assetutil from Xcode';

/** The entries of a compare.py report, its summary line and the lines that are neither. */
export function parseComparerReport(output) {
  const files = [];
  const unparsed = [];
  let summary = null;
  let closing = [];
  for (const line of output.split(/\r?\n/)) {
    if (summary) {
      if (line.trim()) closing.push(line.trim());
      continue;
    }
    const total = line.match(SUMMARY);
    if (total) {
      summary = { same: Number(total[1]), total: Number(total[2]) };
      continue;
    }
    if (line.startsWith('    ') && files.length) {
      files[files.length - 1].details.push(line.trim());
      continue;
    }
    const entry = line.match(ENTRY);
    if (entry) {
      files.push({ name: entry[1], status: entry[4], details: [] });
    } else if (line.trim()) {
      unparsed.push(line);
    }
  }
  return { files, summary, closing, unparsed };
}

/**
 * What a compare.py run says about the rebuild:
 * - reproducible: it exited 0, its own word for "no difference outside what
 *   the store adds".
 * - inconclusive: nothing differs, but something could not be compared: asset
 *   catalogs (Assets.car need Xcode's assetutil, which only a Mac has) or
 *   encrypted code the store copy carries no hashes for.
 * - not_reproducible: anything else it reported.
 * Throws when it printed no report at all (an app it refused to read).
 */
export function classifyComparison({ code, output }) {
  const report = parseComparerReport(output);
  if (!report.summary) {
    throw new Error(`the comparer gave no report (exit code ${code}): ${output.trim().slice(0, 300)}`);
  }
  const different = report.files.filter(file => file.status === 'DIFFERENT' || file.status === 'DIFFERENT IMAGES');
  const counts = `${report.summary.same} of ${report.summary.total} files are byte for byte the same`;
  const result = (outcome, reason) => ({ outcome, reason, counts, files: report.files, different });

  if (code === 0) {
    if (different.length || report.unparsed.length) {
      throw new Error('the comparer exited 0 but its report lists differences or lines that could not be read');
    }
    return result('reproducible', report.summary.same === report.summary.total
      ? 'every file is byte for byte the same'
      : 'every difference is one the App Store or code signing makes');
  }
  if (code === 2) {
    return result('inconclusive', 'the store copy has encrypted code without pre-encryption hashes, which cannot be compared');
  }
  if (code !== 1 && code !== 3) {
    throw new Error(`the comparer ended with exit code ${code}`);
  }
  const uncompared = different.filter(file =>
    file.status === 'DIFFERENT' &&
    path.posix.basename(file.name) === 'Assets.car' &&
    file.details.length === 1 && file.details[0] === NEEDS_ASSETUTIL);
  if (code === 1 && different.length > 0 && uncompared.length === different.length && report.unparsed.length === 0) {
    return result('inconclusive',
      `everything else matches, but ${uncompared.length === 1 ? 'the asset catalog' : `${uncompared.length} asset catalogs`} ` +
      `(${uncompared.map(file => file.name).join(', ')}) could not be compared: that needs Xcode's assetutil, which only a Mac has`);
  }
  return result('not_reproducible', different.length
    ? `${different.length} file${different.length === 1 ? '' : 's'} differ${different.length === 1 ? 's' : ''}`
    : 'the comparer reported differences');
}
