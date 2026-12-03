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
    try {
      fs.renameSync(incoming, dir);
    } catch (error) {
      // Another job put it there in the meantime; the check below decides.
      if (!fs.existsSync(dir)) {
        throw error;
      }
    }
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
 * and what it printed. `env` is added to ABS's environment: verify.mjs puts
 * its xcrun stand-in on the PATH there (catalog-reader/xcrun). -E and -s keep the environment and the user's
 * site-packages out; -B keeps Python from writing into the comparer's folder.
 */
export function runComparer({ script, rebuilt, storeCopy, python = 'python3', timeoutMs = 30 * 60 * 1000, env = {}, onOutput = () => {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-E', '-s', '-B', script, '--app-store', rebuilt, storeCopy], {
      cwd: path.dirname(script),
      env: { ...process.env, ...env },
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
// What it says when assetutil, here the build server's catalog reader
// (catalog-reader/xcrun), fails on a catalog.
const UNREADABLE_CATALOG = 'assetutil could not read the catalog';
const ONLY_IN_STORE_COPY = 'only in the second';

/**
 * The entries of a compare.py report, its summary line and the lines that are
 * neither. The summary is the last line of that form: compare.py prints it
 * after every file, so one further up was not printed as a summary.
 */
export function parseComparerReport(output) {
  const lines = output.split(/\r?\n/);
  let summaryAt = -1;
  for (let index = lines.length - 1; index >= 0 && summaryAt < 0; index--) {
    if (SUMMARY.test(lines[index])) {
      summaryAt = index;
    }
  }
  const files = [];
  const unparsed = [];
  for (const line of summaryAt < 0 ? lines : lines.slice(0, summaryAt)) {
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
  const total = summaryAt < 0 ? null : lines[summaryAt].match(SUMMARY);
  return {
    files,
    summary: total ? { same: Number(total[1]), total: Number(total[2]) } : null,
    closing: summaryAt < 0 ? [] : lines.slice(summaryAt + 1).map(line => line.trim()).filter(Boolean),
    unparsed
  };
}

// `tail` as whole path parts at the end of a name, at the root of the app or
// of a bundle inside it.
function isIn(name, tail) {
  if (name === tail) {
    return true;
  }
  return name.endsWith(`/${tail}`) && /\.(?:app|appex|framework|bundle|xpc)$/.test(name.slice(0, -tail.length - 1));
}

/**
 * Whether a file compare.py accepted although it is not byte for byte the
 * same is one ABS accepts too. Where compare.py compared contents, yes. Where
 * it went by the name, it takes anything that ends in
 * embedded.mobileprovision or lies under SC_Info/, so a file an app could
 * load, named to fit, would pass: here the name has to be the real one.
 */
function accepted(file) {
  switch (file.status) {
    case 'same outside the signature':
    case 'same contents':
    case 'same apart from the build machine':
      return true;
    case 'signing file':
      return isIn(file.name, '_CodeSignature/CodeResources') || isIn(file.name, 'embedded.mobileprovision');
    case 'App Store file':
      if (file.name.startsWith('SC_Info/')) {
        return file.details.length === 1 && file.details[0] === ONLY_IN_STORE_COPY;
      }
      return file.name === 'Info.plist' || path.posix.basename(file.name) === 'Assets.car';
    default:
      return false;
  }
}

/**
 * What a compare.py run says about the rebuild:
 * - reproducible: it exited 0, its own word for "no difference outside what
 *   the store adds", and every file it accepted is one ABS accepts too.
 * - not_reproducible: it found a difference (exit 1 or 3).
 * - inconclusive: nothing differs, but something was not compared: asset
 *   catalogs the build server's catalog reader could not read (or, without
 *   it, any catalog: compare.py needs Xcode's assetutil), encrypted code the store copy keeps no hashes for (exit 2), or
 *   files it accepted by a name that is not theirs.
 * `different` and `questioned` are the files that differ and the ones
 * accepted by name only. Their names are the app's own text: clean them
 * before showing them. Throws when it printed no report (an app it refused
 * to read) or one that does not bear out its exit code.
 */
export function classifyComparison({ code, output }) {
  const report = parseComparerReport(output);
  if (!report.summary) {
    throw new Error(`the comparer gave no report (exit code ${code})`);
  }
  if (![0, 1, 2, 3].includes(code)) {
    throw new Error(`the comparer ended with exit code ${code}`);
  }
  const different = report.files.filter(file => file.status === 'DIFFERENT' || file.status === 'DIFFERENT IMAGES');
  const questioned = report.files.filter(file => !different.includes(file) && !accepted(file));
  // Every file that is not the same has one line; more or fewer, or a line
  // that is none, means part of the report was not written as a report line.
  const addsUp = report.unparsed.length === 0 && report.files.length === report.summary.total - report.summary.same;
  const counts = `${report.summary.same} of ${report.summary.total} files are byte for byte the same`;
  const result = (outcome, reason) => ({ outcome, reason, counts, files: report.files, different, questioned });
  const plural = (count, one, many) => (count === 1 ? one : `${count} ${many}`);
  const byNameOnly = `the comparer accepted ${plural(questioned.length, 'a file', 'files')} as signing or App Store files that are not where such files belong, so ${questioned.length === 1 ? 'it was' : 'they were'} not compared`;

  if (code === 1 || code === 3) {
    // The exit code alone says the apps differ. What is left to tell is
    // whether all of it is asset catalogs nobody could compare here.
    const uncompared = different.filter(file =>
      file.status === 'DIFFERENT' &&
      path.posix.basename(file.name) === 'Assets.car' &&
      file.details.length === 1 && [NEEDS_ASSETUTIL, UNREADABLE_CATALOG].includes(file.details[0]));
    if (code === 1 && addsUp && different.length > 0 && uncompared.length === different.length) {
      const why = uncompared.every(file => file.details[0] === UNREADABLE_CATALOG)
        ? 'the build server\'s catalog reader could not read them'
        : 'that needs Xcode\'s assetutil, which the build server does not have';
      const catalogs = `everything else matches, but ${plural(uncompared.length, 'the asset catalog', 'asset catalogs')} could not be compared: ${why}`;
      return result('inconclusive', questioned.length ? `${catalogs}; also, ${byNameOnly}` : catalogs);
    }
    return result('not_reproducible', different.length
      ? `${plural(different.length, '1 file differs', 'files differ')}`
      : 'the comparer reported differences');
  }

  // 0 and 2: compare.py found no difference. Its report has to bear that out.
  if (!addsUp || different.length) {
    throw new Error(`the comparer exited ${code}, but its report lists differences or does not add up`);
  }
  if (questioned.length) {
    return result('inconclusive', byNameOnly);
  }
  if (code === 2) {
    return result('inconclusive', 'nothing differs, but the store copy keeps no usable pre-encryption hashes for a part of its encrypted code, which could not be compared');
  }
  return result('reproducible', report.summary.same === report.summary.total
    ? 'every file is byte for byte the same'
    : 'every difference is one the App Store or code signing makes');
}
