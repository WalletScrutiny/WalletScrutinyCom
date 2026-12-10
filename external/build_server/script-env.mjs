import fs from 'fs';
import { ASCIINEMA_CONFIG_DIR, GITHUB_TOKEN_APP_IDS, BISQ_TOKEN_APP_IDS } from './config/config.mjs';

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const NIX_PATH_ENTRIES = [
  '/nix/var/nix/profiles/default/bin',
  '/run/current-system/sw/bin',
];

function readTokenFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return undefined;
  }
  return fs.readFileSync(filePath, 'utf8').trim() || undefined;
}

/**
 * The public-only GitHub token from GITHUB_PUBLIC_TOKEN_FILE (the
 * build-server-gh-public-token credential), or undefined when it is not set up.
 * It is a fine-grained token on a separate account with read-only access to
 * public repositories and no permissions: it only lifts the rate limit.
 */
export function readPublicGithubToken() {
  return readTokenFile(process.env.GITHUB_PUBLIC_TOKEN_FILE);
}

/**
 * The read:packages-only GitHub token from GITHUB_PACKAGES_TOKEN_FILE (the
 * build-server-gh-packages-token credential), or undefined when it is not set
 * up. A classic token with no scope but read:packages: enough for Gradle and
 * npm packages on GitHub Packages, and nothing else (#1049).
 */
export function readPackagesGithubToken() {
  return readTokenFile(process.env.GITHUB_PACKAGES_TOKEN_FILE);
}

/**
 * Bisq's GitHub token from GITHUB_BISQ_TOKEN_FILE (the build-server-gh-bisq-token
 * credential), or undefined when it is not set up. A fine-grained token for
 * xrviv/WalletScrutinyCom only, with Actions read and write: Bisq's Windows
 * script dispatches a workflow there and downloads its artifacts.
 */
export function readBisqGithubToken() {
  return readTokenFile(process.env.GITHUB_BISQ_TOKEN_FILE);
}

/**
 * Build the environment passed to verification scripts executed via asciinema.
 * Includes Nix profile paths so scripts using `nix develop` or `nix build` can
 * find the `nix` binary when it is installed on the build server host.
 * GITHUB_TOKEN is Bisq's token for apps in bisqTokenAppIds, the
 * read:packages-only token for the other apps in githubTokenAppIds, and the
 * public-only token for every other app.
 */
export function buildScriptExecutionEnv({
  publicGithubToken = readPublicGithubToken(),
  packagesGithubToken = readPackagesGithubToken(),
  bisqGithubToken = readBisqGithubToken(),
  appId = null,
  githubTokenAppIds = GITHUB_TOKEN_APP_IDS,
  bisqTokenAppIds = BISQ_TOKEN_APP_IDS,
  asciinemaConfigDir = ASCIINEMA_CONFIG_DIR,
} = {}) {
  const home = process.env.HOME || '/tmp';
  const nixUserProfileBin = `${home}/.nix-profile/bin`;

  const pathParts = [
    ...NIX_PATH_ENTRIES,
    nixUserProfileBin,
    process.env.PATH,
    DEFAULT_PATH,
  ];

  const path = [...new Set(
    pathParts
      .filter(Boolean)
      .join(':')
      .split(':')
      .filter(Boolean)
  )].join(':');

  const env = {
    PATH: path,
    HOME: home,
    // asciinema runs as ABS. Its config used to be /tmp/.config, which after a
    // reboot any user could create first; the folder in ABS's state dir is
    // ABS's own. sudo drops both for the script, which gets its user's ~/.config.
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || asciinemaConfigDir,
    ASCIINEMA_CONFIG_HOME: process.env.ASCIINEMA_CONFIG_HOME || asciinemaConfigDir,
  };

  // Other apps get the public-only token under the same name, so scripts that
  // call the GitHub API get 5,000 requests an hour instead of the shared 60
  // (Dan's review of !2072). Without it they get no token, never the real one.
  // Omit the key rather than set it to null: spawn() would pass the string
  // "null", and scripts would send it to GitHub as a token.
  // Token apps get the read:packages-only token, and Bisq gets its own token
  // for one repository's Actions (#1049). Each token app gets only its own
  // token; without it, it gets none. ABS holds no broader GitHub token.
  let token = publicGithubToken;
  if (bisqTokenAppIds.includes(appId)) {
    token = bisqGithubToken;
  } else if (githubTokenAppIds.includes(appId)) {
    token = packagesGithubToken;
  }
  if (token) {
    env.GITHUB_TOKEN = token;
  }

  if (process.env.NIX_SSL_CERT_FILE) {
    env.NIX_SSL_CERT_FILE = process.env.NIX_SSL_CERT_FILE;
  }

  return env;
}
