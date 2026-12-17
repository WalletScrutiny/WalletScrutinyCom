// Output tail: the last lines of a run's output, for the no-verdict and
// no-usable-result alerts.
//
// The cast is the only place a failed run says why it failed, and only ABS can
// read it (#1043). The alert carries its last lines instead, with every secret
// taken out first. A run can reach more than its own GITHUB_TOKEN: a script
// that runs as ABS can read every credential of the unit. So the tail is
// cleaned of the exact value of each of them, in the forms a tool prints
// (plain, hex or nsec for Nostr keys, base64, URL- and JSON-encoded), and of
// the token and header patterns of known services.
//
// Order matters: the whole output is cleaned before it is cut, so a token split
// over two cast frames, or a private key whose BEGIN line is above the cut, is
// still found. If anything goes wrong, or a secret is still there after
// cleaning, also one broken up by a line wrap or by spaces, there is no tail
// at all: the alert goes out without it. The raw output is never logged or
// stored.
//
// The tail is written by upstream build code and read by Carol, who acts on
// alerts. It is printable ASCII only, without backticks (so it cannot close
// its code block), without working mentions or nostr: links, and capped in
// line length and size. The alert puts it under a fixed line that says it is
// build output, not instructions.

import fs from 'fs';
import path from 'path';
import { nip19 } from 'nostr-tools';
import { IOS_BUILDS_TOKEN_FILE, IPATOOL_PASSPHRASE_FILE } from './ios/config.mjs';

export const OUTPUT_TAIL_LINES = 25;
export const OUTPUT_TAIL_LINE_CHARS = 160;
export const OUTPUT_TAIL_MAX_CHARS = 3000;
// The no-usable-result alert shows more: a compile error is often followed by
// many lines from make or Docker (#1056). 60 full lines fit in the size.
export const FAILED_BUILD_TAIL_LINES = 60;
export const FAILED_BUILD_TAIL_MAX_CHARS = 10000;
export const REDACTED = '[REDACTED]';

// Files that hold a secret ABS has, by the env var that names them. The unit
// loads each from the credential store (config/walletscrutiny-build-server.service).
const SECRET_FILE_ENVS = [
  'GITHUB_PUBLIC_TOKEN_FILE',
  'GITHUB_PACKAGES_TOKEN_FILE',
  'WS_BOT_PK_FILE',
  'ALERT_NOSTR_NSEC_FILE',
  'IOS_BUILDS_TOKEN_FILE',
  'IPATOOL_PASSPHRASE_FILE',
];

// Secrets by shape, for the ones ABS does not hold: a script's own downloads
// may print a token from somewhere else. A header, a URL scheme or a variable
// name in front of the secret is kept, so the line still says what it was.
export const SECRET_PATTERNS = [
  // A private key block, also one whose END line never came.
  { regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, keep: '' },
  // HTTP headers: Authorization or Proxy-Authorization, whatever the scheme.
  { regex: /\b((?:proxy-)?authorization["']?\s*[:=]\s*)[^\r\n"',}]+/gi, keep: '$1' },
  // A scheme and its credentials outside a header.
  { regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g, keep: '' },
  // GitHub: classic, OAuth, user, server and refresh tokens; fine-grained PATs.
  { regex: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, keep: '' },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, keep: '' },
  // GitLab personal, project and group tokens (old and new format).
  { regex: /\bglpat-[A-Za-z0-9_.-]{20,}/g, keep: '' },
  // Nostr secret keys.
  { regex: /\bnsec1[02-9ac-hj-np-z]{58}\b/g, keep: '' },
  // Credentials in a URL: https://user:pass@host, https://token@host.
  { regex: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, keep: '$1', after: '@' },
  // NAME=value for variables that say they hold a secret (GITHUB_TOKEN=...).
  { regex: /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_?KEY|NSEC)[A-Z0-9_]*["']?\s*[:=]\s*["']?)[^\s"']+/g, keep: '$1' },
  // password=..., api_key: ... in config dumps and logged requests.
  { regex: /\b((?:password|passwd|passphrase|secret|api_?key|access_?token|auth_?token|client_?secret)["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, keep: '$1' },
];

function redactPatterns(text) {
  let out = text;
  for (const { regex, keep, after = '' } of SECRET_PATTERNS) {
    out = out.replace(regex, `${keep}${REDACTED}${after}`);
  }
  return out;
}

function secretValuesInFile(content) {
  const values = [content.trim()];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    values.push(trimmed);
    // NAME=value and export NAME=value, with or without quotes.
    const assignment = trimmed.match(/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(.*)$/);
    if (assignment) values.push(assignment[1].replace(/^(["'])(.*)\1$/, '$2'));
  }
  return values;
}

/**
 * Every secret ABS holds, from the files the unit's environment names, every
 * file in the unit's credential folder, and GITHUB_TOKEN when it is set
 * directly. Throws when a named file or the folder exists but cannot be read:
 * the caller then sends no tail. A file that does not exist holds nothing a
 * run could read.
 */
export function loadRunSecrets({ env = process.env, extra = [] } = {}) {
  const files = new Set();
  for (const name of SECRET_FILE_ENVS) {
    if (env[name]) files.add(env[name]);
  }
  // The iOS files have defaults in the service user's home.
  files.add(IOS_BUILDS_TOKEN_FILE);
  files.add(IPATOOL_PASSPHRASE_FILE);
  if (env.CREDENTIALS_DIRECTORY) {
    for (const entry of fs.readdirSync(env.CREDENTIALS_DIRECTORY)) {
      files.add(path.join(env.CREDENTIALS_DIRECTORY, entry));
    }
  }
  const secrets = [...extra];
  if (env.GITHUB_TOKEN) secrets.push(env.GITHUB_TOKEN);
  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new Error(`cannot read a secret file (${error.code ?? 'error'})`);
    }
    secrets.push(...secretValuesInFile(content));
  }
  return [...new Set(secrets.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()))];
}

// The parts of base64(any text that holds `value`) that come from `value`
// alone, for each of the three places it can start in a 3-byte group.
function base64Cores(value) {
  const bytes = Buffer.from(value, 'utf8');
  const cores = [];
  for (let offset = 0; offset < 3; offset++) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const start = Math.ceil((offset * 8) / 6);
    const end = Math.floor(((offset + bytes.length) * 8) / 6);
    const core = encoded.slice(start, end);
    if (core.length >= 8) cores.push(core);
  }
  return cores;
}

/**
 * Every form of each secret that a tool may print: the value, its Nostr hex or
 * nsec twin, base64 at any alignment, URL-encoded and JSON-escaped. Longest
 * first, so a longer form is replaced before a shorter one inside it.
 */
export function secretForms(secrets) {
  const forms = new Set();
  for (const secret of secrets) {
    const values = [secret];
    if (/^nsec1/.test(secret)) {
      try {
        values.push(Buffer.from(nip19.decode(secret).data).toString('hex'));
      } catch {
        // Not a valid nsec: the text itself is still redacted.
      }
    } else if (/^[0-9a-f]{64}$/i.test(secret)) {
      values.push(nip19.nsecEncode(Uint8Array.from(Buffer.from(secret, 'hex'))));
    }
    for (const value of values) {
      forms.add(value);
      forms.add(encodeURIComponent(value));
      forms.add(JSON.stringify(value).slice(1, -1));
      for (const core of base64Cores(value)) {
        forms.add(core);
        forms.add(encodeURIComponent(core));
        forms.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
      }
    }
  }
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function redactForms(text, forms) {
  let out = text;
  for (const form of forms) {
    // Hex is printed in either case.
    const flags = /^[0-9a-f]+$/i.test(form) ? 'gi' : 'g';
    out = out.replace(new RegExp(escapeRegExp(form), flags), REDACTED);
  }
  return out;
}

/** `text` with every form of every secret, and every SECRET_PATTERNS match, replaced. */
export function redactSecrets(text, forms) {
  return redactPatterns(redactForms(text, forms));
}

/** True when `text` still holds a form of a secret or a pattern match. */
export function holdsSecret(text, forms) {
  const lower = text.toLowerCase();
  for (const form of forms) {
    if (/^[0-9a-f]+$/i.test(form) ? lower.includes(form.toLowerCase()) : text.includes(form)) return true;
  }
  // The patterns find nothing more in text they already cleaned.
  return redactPatterns(text) !== text;
}

// A secret shorter than this is not looked for in pieces: a few characters
// turn up in any long output by chance.
const SPLIT_SECRET_MIN_CHARS = 8;

/**
 * True when `text` holds a form of a secret broken up by whitespace: a tool
 * that wraps its lines, base64 in its default 76 columns, or hex printed in
 * groups, puts a line break or spaces inside the secret, and redactSecrets
 * then does not find it. Checked with all whitespace taken out of both.
 */
export function holdsSplitSecret(text, forms) {
  const joined = text.replace(/\s+/g, '');
  const lower = joined.toLowerCase();
  for (const form of forms) {
    const bare = form.replace(/\s+/g, '');
    if (bare.length < SPLIT_SECRET_MIN_CHARS) continue;
    if (/^[0-9a-f]+$/i.test(bare) ? lower.includes(bare.toLowerCase()) : joined.includes(bare)) return true;
  }
  return false;
}

// Escape sequences that are not colours (window titles, links, character set
// switches) and other control characters: readCastOutput leaves them in, and
// inside a secret they would hide it from every search below.
function withoutControls(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[()*+][0-9A-Za-z]/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// What a terminal shows of one line: a carriage return goes back to its start.
function shownLine(line) {
  const parts = line.split('\r');
  return parts.reverse().find(part => part.trim()) ?? '';
}

function safeLine(line) {
  const text = line
    .replace(/[^\x20-\x7e]/g, ' ')
    // No code-block end, no mention, no nostr: link.
    .replace(/`/g, "'")
    .replace(/@/g, '(at)')
    .replace(/nostr:/gi, 'nostr-')
    .trimEnd();
  return text.length > OUTPUT_TAIL_LINE_CHARS ? `${text.slice(0, OUTPUT_TAIL_LINE_CHARS - 3)}...` : text;
}

/**
 * The last `lines` lines of a run's output with secrets removed, at most
 * `maxChars` in all, as { tail }, or { tail: null, note } when there is none
 * to send: the output is empty, or cleaning it failed or left a secret. note
 * is fixed text. Never throws, and never returns the raw output.
 */
export function outputTail(output, { loadSecrets = loadRunSecrets, lines = OUTPUT_TAIL_LINES, maxChars = OUTPUT_TAIL_MAX_CHARS } = {}) {
  try {
    if (!output?.trim()) return { tail: null, note: 'the run printed nothing' };
    const forms = secretForms(loadSecrets());
    const withoutValues = redactForms(withoutControls(output), forms);
    // A secret in pieces cannot be cut out; then there is no tail. Looked for
    // before the patterns run: they would take its first piece and so hide
    // that the rest is still there.
    if (holdsSplitSecret(withoutValues, forms)) return { tail: null, note: 'a secret was still in it after redaction' };
    const redacted = redactPatterns(withoutValues);
    const shown = redacted.split('\n').map(shownLine).map(safeLine);
    while (shown.length && !shown[shown.length - 1].trim()) shown.pop();
    let tail = shown.slice(-lines);
    while (tail.join('\n').length > maxChars) tail = tail.slice(1);
    const text = tail.join('\n');
    // Cutting and cleaning the lines must not have made a secret appear.
    if (holdsSecret(text, forms)) return { tail: null, note: 'a secret was still in it after redaction' };
    return { tail: text };
  } catch {
    return { tail: null, note: 'redacting it failed' };
  }
}

/**
 * The whole output with secrets removed, for a log line, or null when that
 * failed. Never throws.
 */
export function redactedOutput(output, { loadSecrets = loadRunSecrets } = {}) {
  try {
    const forms = secretForms(loadSecrets());
    const withoutValues = redactForms(withoutControls(output ?? ''), forms);
    if (holdsSplitSecret(withoutValues, forms)) return null;
    const redacted = redactPatterns(withoutValues);
    return holdsSecret(redacted, forms) ? null : redacted;
  } catch {
    return null;
  }
}
