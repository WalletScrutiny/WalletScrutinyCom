// The order of version strings, shared by the website, its social cards and the build
// server (external/build_server/utils.mjs).

// Marks a test version, weakest first. "a" and "b" only count with a number after
// them (4.6.0b1), and a number before them must have a dot (fw-v0.3.4b1): T2B1 is a
// Trezor model.
const TEST_VERSION_STAGES = [
  /(?:^|[^a-z])test(?:net|ing)?/,
  /(?:^|[^a-z])(?:(?:pre)?alpha|dev|nightly)|(?:^|[^a-z0-9]|\.\d+)a(?=\d)/,
  /(?:^|[^a-z])beta|(?:^|[^a-z0-9]|\.\d+)b(?=\d)/,
  /(?:^|[^a-z])(?:rc|pre[- ]?release|preview|pre)/
].map((words) => new RegExp(`(?:${words.source})[-. ]?(\\d*)(?![0-9a-z])`, 'i'));

// The numbers after X.Y.Z. Skips a number that runs into other letters than a
// test version (0.17.0.1rc1), like a commit hash.
const MORE_NUMBERS =
  /^((?:\.\d+)*)(-\d+(?:[.-]\d+)*)?(?=$|[^0-9a-z]|(?:rc|beta|alpha|pre|nightly|[ab])\d*(?![0-9a-z]))/i;

function parseTestStage(rest) {
  for (const [stage, pattern] of TEST_VERSION_STAGES.entries()) {
    const match = rest.match(pattern);
    if (match) return [stage, Number(match[1])];
  }
  return [TEST_VERSION_STAGES.length, 0];
}

/**
 * Split a version string into what decides its order. Handles prefixes like
 * "v" and "refs/tags/".
 *   numbers: the numbers between dots, "2.0.17.2" -> [2, 0, 17, 2]
 *   build:   the numbers after a dash, "1.3.0-3" -> [3]
 *   date:    the Bitcoin Knots date, "29.3.knots20260508" -> [20260508]
 *   stage:   test versions (rc, beta, testnet, ...) rank below the final release
 * Any other text is a label or an edition ("1.5.3Q", "7.14.3-BTC only") and is
 * left out, so it never makes a version newer or older.
 */
export function parseVersionComponents(version) {
  // A slash inside a label is no path: "26.08.0 - Yahboom/Cube".
  const normalized = String(version).replace(/^(?!v?\d).*\//i, '').replace(/^v/i, '');
  if (!normalized) {
    return null;
  }

  const [leading] = normalized.match(/^\d+(?:\.\d+){0,2}/) ?? [];
  if (leading === undefined) {
    return {
      numbers: normalized.split('.').map((part) => parseInt(part, 10) || 0),
      build: [],
      date: [],
      stage: parseTestStage(normalized)
    };
  }

  let rest = normalized.slice(leading.length);
  const [more, dots, dashes = ''] = rest.match(MORE_NUMBERS) ?? ['', ''];
  rest = rest.slice(more.length);
  const date = rest.match(/^\.?knots(\d{8})/i);

  return {
    numbers: `${leading}${dots}`.split('.').map(Number),
    build: dashes.split(/[.-]/).filter(Boolean).map(Number),
    date: date ? [Number(date[1])] : [],
    stage: parseTestStage(rest)
  };
}

/** Sort comparator, see parseVersionComponents for the order of the parts. 0 when neither is newer. */
export function oldestFirst(a, b) {
  const pa = parseVersionComponents(a);
  const pb = parseVersionComponents(b);

  if (!pa || !pb) {
    return 0;
  }

  for (const key of ['numbers', 'build', 'date', 'stage']) {
    for (let i = 0; i < Math.max(pa[key].length, pb[key].length); i++) {
      const aNumber = pa[key][i] ?? 0;
      const bNumber = pb[key][i] ?? 0;
      if (aNumber !== bNumber) return aNumber < bNumber ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Sort comparator for { version, resultAt }, where resultAt is the time of the newest result
 * for that name. Of several names for the same version ("3.21.0", "3.21.0-BTC only") the one
 * with the newest result comes last; a name without a result comes before those with one.
 */
export function oldestResultFirst(a, b) {
  return oldestFirst(a.version, b.version) || (a.resultAt ?? 0) - (b.resultAt ?? 0);
}
