// Outage retry: a build that hit a package-server outage is tried again later.
//
// When apt, Gradle, npm, git or a container registry cannot reach its server,
// a build script ends without a verdict, or writes ftbfs although the source
// was never compiled. ABS used to record the first as an 'error' row, which is
// never retried, and to publish the second. Both said nothing about the app
// (Bitkey 2026.16.0 and Mycelium 3.23.0.4, 2026-11-30: Ubuntu's snapshot
// server answered 503 and 500 during apt update).
//
// No script reports an outage, so ABS reads it from the cast: a run without a
// verdict, or with ftbfs, whose output has one of the lines below is recorded
// as 'outage' instead. That row does not block the build: the next scan tries
// it again once OUTAGE_RETRY_HOURS have passed. After OUTAGE_MAX_TRIES such
// runs in a row ABS gives up: the row becomes 'error', nothing is published,
// and Carol gets an [outage] alert (regression-alert.mjs).
// (Danny, Luis Miguel, 2026-12-02.)
//
// The lines are only looked for in runs that would otherwise count against
// the app. A reproducible build can show the same line for a download that
// its tool then repeated with success.

// Server errors of the kind that pass: 500, 502, 503, 504. Not 501 or 505,
// and not 4xx: a missing file or a refused token does not come back by waiting.
const HTTP_5XX = '50[0234]';

// label: fixed text for the alert and the log. Cast output is written by the
// build, so the alert only ever carries these labels, never a line of it.
export const OUTAGE_PATTERNS = [
  // apt: "Failed to fetch https://…  503  Service Unavailable [IP: …]"
  // docker, podman: "received unexpected HTTP status: 503 Service Unavailable"
  { label: 'HTTP 5xx', regex: new RegExp(`\\b${HTTP_5XX}\\s+(?:Internal Server Error|Bad Gateway|Service (?:Temporarily )?Unavailable|Gateway Time-?out)\\b`, 'i') },
  // Gradle: "Received status code 503 from server"
  // curl, git: "The requested URL returned error: 503"; git: "RPC failed; HTTP 503"
  { label: 'HTTP 5xx', regex: new RegExp(`\\b(?:status code|returned error|HTTP(?: status)?(?: code)?|response code)\\s*:?\\s*${HTTP_5XX}\\b`, 'i') },
  // curl, git: "Could not resolve host: github.com"; Gradle: "Could not resolve host"
  { label: 'Could not resolve host', regex: /\bCould not resolve host\b/i },
  // glibc resolver, apt, pip: "Temporary failure in name resolution"; npm: EAI_AGAIN
  { label: 'Could not resolve host', regex: /\bTemporary failure in name resolution\b|\bEAI_AGAIN\b/i },
  // Gradle, Java: "Read timed out"
  { label: 'Read timed out', regex: /\bRead timed out\b/i },
  // curl: "Connection timed out", "Operation timed out"; npm: ETIMEDOUT;
  // Go tools, docker: "i/o timeout", "TLS handshake timeout"
  { label: 'Connection timed out', regex: /\b(?:Connection|Connect|Operation) timed out\b|\bETIMEDOUT\b|\bi\/o timeout\b|\bTLS handshake timeout\b/i },
  // curl: "Connection refused", "Connection reset by peer"; npm: ECONNRESET, ECONNREFUSED
  { label: 'Connection refused or reset', regex: /\bConnection (?:refused|reset by peer)\b|\bECONNRESET\b|\bECONNREFUSED\b/i },
  // The iOS driver (ios/verify.mjs), when GitHub never gave the run a Mac
  { label: 'No Mac available', regex: /\bGitHub had no Mac available\b/ },
];

/**
 * The outage lines in the plain output of a cast: one entry per label, with
 * how many lines carried it and the first of them, in printable ASCII and cut
 * to 200 characters, for the log. Empty when the output shows no outage.
 */
export function findOutageSigns(output) {
  const signs = new Map();
  for (const line of (output ?? '').split(/\r?\n|\r/)) {
    const pattern = OUTAGE_PATTERNS.find(({ regex }) => regex.test(line));
    if (!pattern) continue;
    const sign = signs.get(pattern.label);
    if (sign) {
      sign.count += 1;
    } else {
      signs.set(pattern.label, { label: pattern.label, count: 1, firstLine: line.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 200) });
    }
  }
  return [...signs.values()];
}

/**
 * Milliseconds until a build whose last run was an outage, or gave no
 * verdict, may be tried again, or 0 when it may run now. lastOutageAt is that
 * run's end, in ms.
 */
export function outageRetryWaitMs(lastOutageAt, retryHours, now = Date.now()) {
  if (lastOutageAt === null || lastOutageAt === undefined) return 0;
  return Math.max(0, lastOutageAt + retryHours * 60 * 60 * 1000 - now);
}
