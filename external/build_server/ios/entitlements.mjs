// The entitlements check: the powers the store copy is granted (keychain
// groups, app groups, associated domains, push, ...) against the ones the
// app's source declares. They live in the code signature, which the comparer
// leaves out, so a match of the code says nothing about them.
//
// The rebuild is unsigned and carries none. Its build script leaves the
// source's entitlements file next to the app, <bundle>.entitlements, and the
// workflow packs it into Entitlements/ of unsigned.ipa. entitlements.py reads
// both halves.

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const READER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'entitlements.py');

// More than this from the reader is no reading of entitlements.
const READER_OUTPUT_MAX_CHARS = 16 * 1024 * 1024;

/**
 * Run entitlements.py on an IPA; resolves to what it printed, parsed.
 * declaredOnly reads only the source's entitlements files (the rebuild).
 */
export function readEntitlements({ ipa, declaredOnly = false, python = 'python3', timeoutMs = 10 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-E', '-s', '-B', READER, ipa, ...(declaredOnly ? ['--declared-only'] : [])], { stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    let output = '';
    let errors = '';
    let tooMuch = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (output.length + chunk.length > READER_OUTPUT_MAX_CHARS) {
        tooMuch = true;
        child.kill('SIGKILL');
      } else {
        output += chunk;
      }
    });
    child.stderr.on('data', chunk => { errors = `${errors}${chunk}`.slice(-4096); });
    child.on('error', error => reject(new Error(`could not read the entitlements: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (tooMuch) {
        reject(new Error(`could not read the entitlements of ${path.basename(ipa)}: the reader wrote more than ${READER_OUTPUT_MAX_CHARS} characters`));
        return;
      }
      if (code !== 0 || signal) {
        reject(new Error(`could not read the entitlements of ${path.basename(ipa)}: ${signal ?? `exit code ${code}`}: ${errors.trim().split('\n').pop() ?? ''}`));
        return;
      }
      try {
        resolve(JSON.parse(output));
      } catch (error) {
        reject(new Error(`could not read the entitlements of ${path.basename(ipa)}: ${error.message}`));
      }
    });
  });
}

const TEAM_ID = /^[A-Z0-9]{10}$/;

// Keys Apple's signing adds for the App Store, whatever the source says, and
// the only values that make them harmless.
const APPLE_KEYS = {
  'application-identifier': (value, { team, bundleId }) => value === `${team}.${bundleId}`,
  'com.apple.developer.team-identifier': (value, { team }) => value === team,
  'get-task-allow': value => value === false,
  'beta-reports-active': value => value === true
};

// Values Xcode's export for the App Store sets in place of the source's.
const STORE_REWRITES = {
  'aps-environment': [['development', 'production']],
  'com.apple.developer.icloud-container-environment': [['Development', 'Production']]
};

// $(NAME), ${NAME}, and with a modifier, $(NAME:lower), which is not filled in.
const VARIABLE = /\$[({]([A-Za-z0-9_]+)(:[^)}]*)?[)}]/g;

/**
 * The source's value with Xcode's variables filled in as signing for the
 * store copy did, and the names of those it does not know.
 */
function resolveVariables(value, { team, bundleId }, unknown) {
  if (typeof value === 'string') {
    return value.replace(VARIABLE, (whole, name, modifier) => {
      if (modifier) {
        unknown.add(`${name}${modifier}`);
        return whole;
      }
      if (name === 'AppIdentifierPrefix' || name === 'TeamIdentifierPrefix') {
        return `${team}.`;
      }
      if ((name === 'PRODUCT_BUNDLE_IDENTIFIER' || name === 'CFBundleIdentifier') && bundleId) {
        return bundleId;
      }
      if (name === 'DEVELOPMENT_TEAM') {
        return team;
      }
      unknown.add(name);
      return whole;
    });
  }
  if (Array.isArray(value)) {
    return value.map(item => resolveVariables(item, { team, bundleId }, unknown));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveVariables(item, { team, bundleId }, unknown)]));
  }
  return value;
}

// Plist values as entitlements.py writes them: equal JSON is an equal value.
// Key order in a dictionary does not count, the order of an array does.
function sameValue(one, other) {
  if (Array.isArray(one) || Array.isArray(other)) {
    return Array.isArray(one) && Array.isArray(other) && one.length === other.length && one.every((item, index) => sameValue(item, other[index]));
  }
  if (one && other && typeof one === 'object' && typeof other === 'object') {
    const keys = Object.keys(one);
    return keys.length === Object.keys(other).length && keys.every(key => Object.hasOwn(other, key) && sameValue(one[key], other[key]));
  }
  return one === other;
}

const rewritten = (key, declared, signed) => Object.hasOwn(STORE_REWRITES, key) && STORE_REWRITES[key].some(([from, to]) => declared === from && signed === to);

/** The team the store copy is signed for, from its main app's entitlements. */
function storeTeam(main) {
  const entitlements = main?.entitlements ?? {};
  const team = entitlements['com.apple.developer.team-identifier'];
  if (typeof team === 'string' && TEAM_ID.test(team)) {
    return team;
  }
  const prefix = String(entitlements['application-identifier'] ?? '').split('.')[0];
  return TEAM_ID.test(prefix) ? prefix : null;
}

/**
 * What the entitlements say about the rebuild, from entitlements.py's reading
 * of the store copy (`store`) and of the rebuild (`rebuilt`):
 * - reproducible: every power the store copy is granted is declared by the
 *   source with the same value, or is one Apple's signing adds.
 * - not_reproducible: the store copy is granted a power the source does not
 *   declare, or another value of one.
 * - inconclusive: something was not compared: no entitlements file for a
 *   bundle that has entitlements, a file that could not be read, a variable
 *   that could not be filled in, a store copy that could not be read.
 * `differing`, `onlyDeclared` and `unreadable` name "<bundle>: <key>": the
 * app's own text, to be cleaned before it is shown.
 */
export function compareEntitlements({ store, rebuilt }) {
  const bundles = [...store.bundles].sort((one, other) => one.path.length - other.path.length);
  const declaredByName = new Map();
  const unreadable = [
    ...store.problems.map(problem => `store copy: ${problem}`),
    ...(rebuilt.problems ?? []).map(problem => `rebuild: ${problem}`)
  ];
  for (const entry of rebuilt.declared) {
    if (entry.error || declaredByName.has(entry.name)) {
      unreadable.push(`${entry.name}.entitlements: ${entry.error ?? 'given twice'}`);
    } else {
      declaredByName.set(entry.name, entry.entitlements);
    }
  }
  const team = storeTeam(bundles[0]);
  const differing = [];
  const onlyDeclared = [];
  const undeclared = [];
  let compared = 0;
  if (!bundles.length) {
    unreadable.push('store copy: no app found');
  } else if (!team) {
    unreadable.push('store copy: its entitlements name no team');
  }

  const names = new Map();
  for (const bundle of bundles) {
    const name = bundle.path.split('/').pop();
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  for (const bundle of team ? bundles : []) {
    const signed = bundle.entitlements ?? {};
    const name = bundle.path.split('/').pop();
    if (!Object.keys(signed).length) {
      continue;
    }
    if (names.get(name) > 1) {
      unreadable.push(`${bundle.path}: two bundles are named ${name}, so its entitlements file cannot be told apart`);
      continue;
    }
    if (!declaredByName.has(name)) {
      undeclared.push(bundle.path);
      continue;
    }
    const unknown = new Set();
    const declared = resolveVariables(declaredByName.get(name), { team, bundleId: bundle.bundle_id }, unknown);
    if (unknown.size) {
      unreadable.push(`${name}.entitlements: unknown variables ${[...unknown].sort().join(', ')}`);
      continue;
    }
    compared += 1;
    for (const [key, value] of Object.entries(signed)) {
      if (Object.hasOwn(declared, key) && (sameValue(declared[key], value) || rewritten(key, declared[key], value))) {
        continue;
      }
      if (Object.hasOwn(APPLE_KEYS, key) && APPLE_KEYS[key](value, { team, bundleId: bundle.bundle_id })) {
        continue;
      }
      differing.push(`${bundle.path}: ${key}`);
    }
    for (const key of Object.keys(declared)) {
      if (!Object.hasOwn(signed, key)) {
        onlyDeclared.push(`${bundle.path}: ${key}`);
      }
    }
  }

  const plural = (count, one, many) => (count === 1 ? one : `${count} ${many}`);
  const result = (outcome, reason) => ({ outcome, reason, differing, onlyDeclared, unreadable, undeclared });
  if (differing.length) {
    return result('not_reproducible', `the store copy is granted ${plural(differing.length, 'an entitlement', 'entitlements')} the source does not declare as such`);
  }
  if (!declaredByName.size && !unreadable.length && undeclared.length) {
    return result('inconclusive', 'the build script left no entitlements file, so the store copy\'s entitlements were not compared');
  }
  if (unreadable.length) {
    return result('inconclusive', `${plural(unreadable.length, 'an entitlements file or signature', 'entitlements files or signatures')} could not be read or filled in, so not every entitlement was compared`);
  }
  if (undeclared.length) {
    return result('inconclusive', `the build script left no entitlements file for ${plural(undeclared.length, 'a bundle', 'bundles')} of the store copy, so ${undeclared.length === 1 ? 'its' : 'their'} entitlements were not compared`);
  }
  return result('reproducible', compared
    ? `every entitlement of the store copy is declared by the source or added by Apple's signing (${plural(compared, '1 bundle', 'bundles')})`
    : 'the store copy carries no entitlements');
}
