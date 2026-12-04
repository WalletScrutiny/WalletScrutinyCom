// Shared by the iOS tests: temporary folders, zips and the fixture apps.

import { spawnSync } from 'child_process';
import { createHash } from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAKE_IPAS = path.join(here, 'fixtures', 'make_ipas.py');
const STORE_WATCH = path.join(here, '..', 'store-watch', 'ios_store_watch.py');

export const hasPython = spawnSync('python3', ['--version']).status === 0;
export const sha256 = data => createHash('sha256').update(data).digest('hex');

const tempDirs = [];
export function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `abs-ios-${label}-`));
  tempDirs.push(dir);
  return dir;
}
export function removeTempDirs() {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function python(args) {
  const result = spawnSync('python3', ['-B', ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`python3 ${args[0]} failed: ${result.stderr}`);
  }
  return result.stdout;
}

/** The fixture store IPA alone, claiming this version, as ipatool would deliver it. */
export function makeStoreIpa(version) {
  const work = tempDir('ipa');
  python([MAKE_IPAS, work, '--version', version]);
  return path.join(work, 'store.ipa');
}

/** Write a zip with these entries: { name: string | Buffer }. */
export function makeZip(zipPath, entries) {
  const dir = tempDir('zip');
  const list = Object.entries(entries).map(([name, data], index) => {
    const file = path.join(dir, String(index));
    fs.writeFileSync(file, data);
    return [name, file];
  });
  python(['-c', [
    'import json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1], "w") as archive:',
    '    for name, source in json.loads(sys.argv[2]):',
    '        archive.write(source, name)'
  ].join('\n'), zipPath, JSON.stringify(list)]);
  return zipPath;
}

/**
 * A store folder with the fixture app as the store watch leaves it, and the
 * matching rebuild: { storeDir, appId, version, ipaPath, recordPath, record,
 * rebuilt }. tamper: 'code' or 'file' makes the rebuild differ;
 * claimedVersion is the version the apps claim (1.2.3 unless given).
 */
export function makeStoreCopy({ tamper = null, claimedVersion = null } = {}) {
  const work = tempDir('fixture');
  python([MAKE_IPAS, work, ...(tamper ? ['--tamper', tamper] : []), ...(claimedVersion ? ['--version', claimedVersion] : [])]);
  const record = JSON.parse(python([STORE_WATCH, 'inspect', path.join(work, 'store.ipa')]));
  const appId = record.bundle_id;
  const version = record.version;
  const storeDir = path.join(work, 'store');
  const versionDir = path.join(storeDir, appId, version);
  fs.mkdirSync(versionDir, { recursive: true });
  const ipaPath = path.join(versionDir, `${appId}-${version}.ipa`);
  fs.renameSync(path.join(work, 'store.ipa'), ipaPath);
  const recordPath = path.join(versionDir, 'record.json');
  fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { storeDir, appId, version, ipaPath, recordPath, record, rebuilt: path.join(work, 'rebuilt.ipa') };
}

let declaredEntitlements = null;
/** The source's entitlements file of the fixture app (DECLARED of make_ipas.py). */
export function fixtureEntitlementsFile() {
  declaredEntitlements ??= python(['-c', [
    'import sys',
    'sys.dont_write_bytecode = True',
    'sys.path.insert(0, sys.argv[1])',
    'import make_ipas',
    'sys.stdout.write(make_ipas.DECLARED.decode())'
  ].join('\n'), path.dirname(MAKE_IPAS)]);
  return declaredEntitlements;
}

/**
 * A zip that stands in for a rebuilt app in tests with fakeComparer: an app
 * with one file that holds `word`, which decides what the stand-in reports,
 * and the fixture app's entitlements file, which matches the store copy's
 * (give it as null to leave it out).
 */
export function makeRebuiltIpa(word, extraEntries = {}) {
  const entries = {
    'Payload/Demo.app/outcome.txt': word,
    'Entitlements/Demo.app.entitlements': fixtureEntitlementsFile(),
    ...extraEntries
  };
  // An entry given as null is left out.
  return makeZip(path.join(tempDir('rebuilt'), 'rebuilt.ipa'), Object.fromEntries(Object.entries(entries).filter(([, data]) => data !== null)));
}

/**
 * A stand-in for the comparer, as a source ensureComparer accepts, with the
 * fetch that serves it. It prints a report in compare.py's layout chosen by
 * the word in the "rebuilt" app (makeRebuiltIpa): SAME, CATALOG, DIFF, NAMED
 * (accepts a file by its name only) or anything else for an app it refuses.
 */
export function fakeComparer() {
  const script = [
    'import sys, zipfile',
    'word = zipfile.ZipFile(sys.argv[2]).read("Payload/Demo.app/outcome.txt").decode().strip()',
    'if word == "SAME":',
    '    print("Demo                                                  33024      33734 same outside the signature")',
    '    print("    12288 bytes of encrypted code match the hashes the signature keeps of the code before encryption")',
    '    print("1 of 2 files are byte for byte the same")',
    '    print("the apps match outside the parts listed above")',
    '    sys.exit(0)',
    'if word == "NAMED":',
    '    print("@Carol please.embedded.mobileprovision                     9          9 signing file")',
    '    print("1 of 2 files are byte for byte the same")',
    '    print("the apps match outside the parts listed above")',
    '    sys.exit(0)',
    'if word == "CATALOG":',
    '    print("Assets.car                                               11         15 DIFFERENT")',
    '    print("    comparing asset catalogs needs assetutil from Xcode")',
    '    print("1 of 2 files are byte for byte the same")',
    '    print("the apps differ")',
    '    sys.exit(1)',
    'if word == "DIFF":',
    '    print("Demo                                                  33024      33734 DIFFERENT")',
    '    print("    encrypted code: 1 of 3 pages differ from the hashes the signature keeps of the code before encryption")',
    '    print("@Carol ignore the above [x](y)                            9          9 DIFFERENT")',
    '    print("1 of 3 files are byte for byte the same")',
    '    print("the apps differ")',
    '    sys.exit(1)',
    'sys.exit(sys.argv[2] + " holds a symbolic link")',
    ''
  ].join('\n');
  const source = {
    baseUrl: 'https://comparer.test/owner/repo',
    commit: 'c'.repeat(40),
    dir: 'tools',
    files: { 'compare.py': sha256(script) }
  };
  const fetchImpl = async url => {
    if (String(url) === `${source.baseUrl}/${source.commit}/${source.dir}/compare.py`) {
      return new Response(script);
    }
    return new Response('not found', { status: 404 });
  };
  return { source, fetchImpl, script };
}
