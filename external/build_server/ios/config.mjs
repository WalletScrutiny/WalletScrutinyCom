// Settings of the iOS verifications (see README.md in this folder).

import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { isDebugEnv } from '../config/argv.mjs';

// Feature flag: when true, every cycle also checks the App Store for the apps
// that have a build script on an `ios` verification, downloads new versions,
// rebuilds them on a GitHub-hosted Mac and compares the result with the store
// copy. Needs ipatool logged in, IOS_BUILDS_TOKEN_FILE and the workflow in
// IOS_BUILDS_REPO (README.md).
export const FEATURE_IOS = true;

// Feature flag: when true, an iOS result with a verdict is published as a WS
// Bot verification on Nostr, like every other build. While false, results are
// only stored in the database and posted in Buzz, so the first ones can be
// checked by hand before anything is public.
export const IOS_PUBLISH_VERIFICATIONS = false;

// For trying the whole flow before a verifier has published a script: build
// scripts committed in this folder (paths relative to it), by bundle id. Such
// a script is used for its app like one attached to an `ios` verification,
// and any script published on Nostr takes its place. A result from it is
// never published, only posted in Buzz. Remove an entry once it is not needed.
export const IOS_LOCAL_SCRIPTS = {
  'com.gemwallet.ios': 'examples/com.gemwallet.ios_build.sh'
};

// Post every iOS result in the Buzz channel of the regression alerts, signed
// by the same account. Needs FEATURE_REGRESSION_ALERTS's ALERT_NOSTR_NSEC_FILE.
export const IOS_BUZZ_RESULTS = true;

// The `platform` tag of iOS verifications; the site's upload form gives an
// .ipa this platform (src/drag-and-drop-utils.mjs).
export const IOS_PLATFORM = 'ios';

// The public GitHub repository whose workflow builds on a hosted Mac. Public,
// because hosted Macs are free only for public repositories.
export const IOS_BUILDS_REPO = 'WalletScrutiny/ios-builds';
export const IOS_BUILDS_WORKFLOW = 'build.yml';
export const IOS_BUILDS_REF = 'main';
// GitHub's runner label. The xcode-27 image holds every Xcode 27.x build; a
// store copy made with an Xcode that no hosted image has cannot be rebuilt.
// The workflow only takes the labels it lists.
export const IOS_BUILDS_RUNNER = 'xcode-27';
// Names the workflow file uses. A failed run counts as "failed to build" only
// when this step failed; a failure anywhere else is ours or GitHub's.
export const IOS_BUILD_STEP_NAME = 'Build';
export const IOS_ARTIFACT_NAME = 'unsigned-app';
export const IOS_ARTIFACT_FILE = 'unsigned.ipa';

// The second job of the workflow lists the asset catalogs (Assets.car) of the
// rebuild and of the store copy with Xcode's assetutil, which the comparer
// needs and the build server does not have. The store's catalogs reach it on
// a draft release named IOS_CATALOG_RELEASE_PREFIX and the run's request id,
// which ABS deletes when the run is over; one left behind (ABS stopped
// mid-run) is deleted by a later verification once it is this old.
export const IOS_CATALOG_JOB_NAME = 'Asset catalogs';
export const IOS_CATALOG_ARTIFACT_NAME = 'catalog-listings';
export const IOS_CATALOG_RELEASE_PREFIX = 'ws-catalogs-';
export const IOS_CATALOG_RELEASE_MAX_AGE_HOURS = 24;
// A store copy's catalog larger than this is not sent; nor is a listing larger
// than this read.
export const IOS_CATALOG_MAX_BYTES = 256 * 1024 * 1024;

export const GITHUB_API_URL = 'https://api.github.com';

// How long ABS waits for a Mac build: the workflow's own limits (240 minutes
// for the build, 20 for the catalogs) plus 20 minutes of waiting for the two
// runners. With the download of the app and the comparison (up to 30 minutes
// each) and the listings (5) it must stay below QUEUE_TIMEOUT_HOURS.
export const IOS_BUILD_TIMEOUT_MINUTES = 280;
export const IOS_BUILD_POLL_SECONDS = 60;
// GitHub starts a dispatched run within seconds; give it this long to show up.
export const IOS_RUN_START_TIMEOUT_SECONDS = 300;
// GitHub's limit for all inputs of one dispatch is 65,535 characters.
export const IOS_RECIPE_INPUT_MAX_CHARS = 60000;
// The Mac's build log is printed into the recording up to this size; of a
// longer log the start and the end are kept.
export const IOS_BUILD_LOG_MAX_BYTES = 4 * 1024 * 1024;
// A rebuilt app larger than this is not downloaded.
export const IOS_ARTIFACT_MAX_BYTES = 1024 * 1024 * 1024;

// Storefront the App Store is asked in, per app when it is not the default.
export const IOS_STORE_COUNTRY = 'us';
export const IOS_STORE_COUNTRY_BY_APP = {};
// The store watch (lookups and downloads of every app) may take this long.
export const IOS_STORE_WATCH_TIMEOUT_MINUTES = 60;

const home = process.env.HOME || os.homedir();
const IOS_ROOT = path.dirname(fileURLToPath(import.meta.url));

// Where the store copies are kept: <dir>/<bundle id>/<version>/ with the IPA
// and its record.json. They are Apple's files, tied to the Apple account that
// downloaded them. Only their asset catalogs leave the server, for the
// length of a run, on a draft release of IOS_BUILDS_REPO (see above).
export const IOS_STORE_DIR = process.env.IOS_STORE_STATE || path.join(home, 'ios-store-copies');

// Secrets, each in a file only the ABS user can read. Both the bare value and
// a shell line (export NAME='value') are accepted.
export const IOS_BUILDS_TOKEN_FILE = process.env.IOS_BUILDS_TOKEN_FILE || path.join(home, '.ios-builds-token');
export const IPATOOL_PASSPHRASE_FILE = process.env.IPATOOL_PASSPHRASE_FILE || path.join(home, '.ipatool-passphrase');

// The comparer is fetched once and kept here; in debug mode next to the code.
const STATE_DIR = process.env.STATE_DIRECTORY
  || (process.env.BUILD_SERVER_TEST === '1' ? path.join(os.tmpdir(), `abs-test-state-${process.pid}`) : '/var/lib/walletscrutiny-build-server');
export const IOS_COMPARER_DIR = isDebugEnv() ? path.join(IOS_ROOT, '.comparer') : path.join(STATE_DIR, 'ios-comparer');

// The comparer is Gem Wallet's compare.py (GPL-3.0), which checks a rebuild
// against an encrypted App Store copy through the page hashes Apple signs. It
// is not copied into this repository (MIT): ABS downloads these files at this
// commit and refuses any whose SHA-256 differs.
export const IOS_COMPARER = {
  baseUrl: 'https://raw.githubusercontent.com/gemwalletcom/wallet',
  commit: '19c86194cb8ccb3a3c7ea7060cf2cb0bfe1ee5d3',
  dir: 'ios/reproducible',
  files: {
    'compare.py': '6cb4d0ad90b4b66ae6dc155800dd7a3635045b57b2300a012f2c723166c7b8c3',
    'lib/__init__.py': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'lib/bundle.py': '600effd6eb47291029376cf011158aee64e3d72b35957a13c88b6f58b457aa9f',
    'lib/catalog.py': '9b24adacbdff08c62211e8fb6295d764b8523e82f47c8bf78889f734fca887fb',
    'lib/code_signature.py': 'eb2462c4709938aa609d8ac24b35d336c3dbbdbb18b7fabf3a1afeb9c8acabc9',
    'lib/macho.py': '217f9e8a9ebaed8a8005a33af427e2786151001501f21f546dc62c22e9c8124e',
    'lib/property_list.py': '6c8eb47da95f67bc7c78d5e743050c4110b0cbb5c15beb2c563c8121ea8b8749',
    'lib/records.py': 'b005f50de532f7aa373c8f974de1bbf4dae2e9be2940b8adf81315bcbc94c7d3'
  }
};
