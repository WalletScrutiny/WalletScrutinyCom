import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { isDebugEnv } from './argv.mjs';

// Approved verifiers public keys (hex format)
export const APPROVED_VERIFIERS_PUBKEY_HEX = [
  '1f9e547c2f31942623b8ad1d07713282e8640fd8cf474e9f79f18ace8af216ed', // danny
  '6274e238b289e1b2e98e4e6ce600dcc0cb2e2c03db9b850260ff8bdd6bbf2a45', // keraliss
  '54790a499115f63e32536aadab43f62c0cf3922cd1653b3a74846fe2f6573f5d', // BitForBit (Carol)
  '03b5036dc3db82604307c1964d2b926417a91c3b11ef75ba6ca55019e9b7a62a', // Luis Miguel
];

// Approved verifiers who left the team: ABS keeps reusing the scripts of the
// verifications they published while on it, and ignores anything else signed
// by their key (a new or replaced event, or one with a back-dated created_at).
// pubkey -> ids of the verification events ABS may use.
export const PINNED_VERIFIER_EVENT_IDS = {
  // keraliss: his 436 verifications as of 2026-11-17, the newest from 2026-09-07
  '6274e238b289e1b2e98e4e6ce600dcc0cb2e2c03db9b850260ff8bdd6bbf2a45': new Set(
    JSON.parse(fs.readFileSync(new URL('./keraliss-verification-ids.json', import.meta.url), 'utf8'))
  ),
};

// Approved verifiers trusted only for some apps: pubkey -> appIds whose
// verifications ABS may use. Their verifications for other apps are ignored.
export const SCOPED_VERIFIER_APP_IDS = {
  // BitForBit (Carol): one test app first (Danny, Luis Miguel, 2026-11-17),
  // then the apps whose alerts Carol triages (Danny, 2026-11-26), Keystone 3
  // Pro so ABS runs the firmware scripts Carol publishes (Danny, 2026-11-27),
  // BlueWallet for its v0.1.6 script (Danny, 2026-12-02), Bitkit for its
  // v0.7.0 script and Swiss Bitcoin Pay for its v0.3.0 script (Danny,
  // 2026-12-09), and the other apps Carol has published verifications for, so
  // ABS can use her scripts for them (Danny, 2026-12-09), Bitcoin Wallet by
  // Schildbach for its v0.3.0 script (Danny, 2026-12-24), and Alby Go for its
  // v0.1.0 script (Danny, 2026-12-14), Frostsnap for its v0.1.0 script
  // (Danny, 2026-12-14), BitBox02 and the Nunchuk desktop app for Carol's
  // published verifications of them (Danny, 2026-12-15), FreeWallet Desktop
  // for its v0.6.0 script (Danny, 2026-12-15), and the Electrum desktop app,
  // not the Android one (Danny, 2026-12-16), P.CASH Terminal for its
  // Android verifications (Danny, 2026-12-21), Keycard Shell for its
  // v0.3.0 script (Danny, 2026-12-23), Blitz Wallet for its v0.2.1 script
  // (Danny, 2026-12-23), Core Wallet for its v0.2.2 script (Danny,
  // 2026-12-23), Zeus for its v0.5.0 script (Danny, 2026-12-23), OneKey Pro
  // for its v0.1.1 script (Danny, 2026-12-24), OneKey Classic 1S for its
  // v0.2.0 script (Danny, 2026-12-24), Bull Bitcoin for its v0.9.1 script
  // (Danny, 2026-12-24), Verus Desktop for its v0.1.5 script (Danny,
  // 2026-12-25), Alby Goldfish, SSP Key, the Green Android app, Cupcake and
  // Trezor Safe 5 for Carol's published verifications of them (Danny,
  // 2026-12-26), Nunchuk Android for its v0.6.0 script (Danny, 2026-12-26),
  // Dok Wallet for its v0.1.0 script and ShapeShift for its v0.2.0 script
  // (Danny, 2027-01-02),
  // Specter DIY and Specter Shield for their shared v0.1.1 script (Danny,
  // 2026-12-26), Cosmostation for its v0.2.0 script (Danny, 2026-12-28),
  // Ashigaru Desktop for its v0.1.1 script (Danny, 2026-12-28), the Stack
  // Wallet Android app for its v0.2.0 script (Danny, 2026-12-26), Icebox for
  // its v0.3.0 script (Danny, 2026-12-28), Coconut Wallet for its v0.2.2
  // script (Danny, 2026-12-28), Gocoin for its v0.2.0 script (Danny,
  // 2026-12-29), BTCPay Server for its v0.1.0 script (Danny, 2026-12-30),
  // Passport Core for its v0.1.0 script (Danny, 2027-01-01), and the LNbits
  // hardware wallet for its v0.1.1 script (Danny, 2027-01-01).
  '54790a499115f63e32536aadab43f62c0cf3922cd1653b3a74846fe2f6573f5d': ['com.coinspace.app', 'world.bitkey.app', 'io.horizontalsystems.bankwallet', 'keystone3.pro', 'io.bluewallet.bluewallet', 'to.bitkit',
    'ch.swissbitcoinpay.checkout', 'com.tangem.wallet', 'co.edgesecure.app', 'com.mycelium.wallet', 'com.bitpay.wallet', 'de.schildbach.wallet',
    'bitcoinknots', 'specter', 'trezorSafe7', 'io.metamask', 'com.getalby.mobile', 'frostsnap', 'bitBox2', 'nunchuk', 'freewallet', 'electrum',
    'com.dok.wallet', 'com.shapeshift.droid_shapeshift',
    'cash.p.terminal', 'keycard-shell', 'com.blitzwallet', 'com.avaxwallet', 'app.zeusln.zeus', 'onekey.pro', 'onekey.classic.1s', 'com.bullbitcoin.mobile',
    'veruswallet', 'albygoldfish', 'io.runonflux.sspkey', 'com.greenaddress.greenbits_android_wallet', 'com.cakewallet.cupcake', 'trezorSafe5',
    'io.nunchuk.android', 'specterdiy', 'specter.shield', 'wannabit.io.cosmostaion', 'ashigarudesktop', 'com.cypherstack.stackwallet', 'icebox', 'onl.coconut.wallet', 'gocoin', 'btcpayserver', 'passportb2', 'arcbtc.lnbits.hww'],
};

/**
 * False for events by a pinned verifier that are not on their list, and for
 * events by a scoped verifier about an app outside their scope.
 */
export function isTrustedVerifierEvent(event, pinned = PINNED_VERIFIER_EVENT_IDS, scoped = SCOPED_VERIFIER_APP_IDS) {
  const ids = pinned[event?.pubkey];
  if (ids && !ids.has(event.id)) return false;
  const appIds = scoped[event?.pubkey];
  if (appIds && !appIds.includes(event.tags?.find(tag => tag[0] === 'i')?.[1])) return false;
  return true;
}

// Apps whose registered files are built with the newest script only: when that
// script ends in error, no older script is tried and nothing is published. The
// older OneKey scripts judge a combined firmware file by its main firmware
// alone and could call it reproducible, although nobody can rebuild its thd89
// part (Danny, 2026-12-25). The older Specter Shield script packs the
// bootloader into the upgrade file, unlike the official 1.10.5 file, so it
// would call a matching file not_reproducible. The older Cosmostation script
// gave wrong ftbfs results for three versions, as its image lacks an Android SDK
// that they need (Danny, 2026-12-28). The older Stack Wallet script (v0.1.13)
// cannot build 2.7.5, as its Dart is too old, and would call it ftbfs (Danny,
// 2026-12-28). The older Coconut Wallet script (v0.1.20) guessed a package
// version by hand and gave wrong ftbfs results for 0.18.0 and 0.19.0 (Danny,
// 2026-12-28). The older Passport Core script (v3.0.0) skips the 2048-byte header
// with the signatures, so it would call a file with a changed header
// reproducible, and it writes ftbfs for any failed download (Danny, 2027-01-01).
// The older P.CASH script (v0.9.2) gave a wrong ftbfs result for 2.6.271, as its
// image lacks an Android SDK that it needs (Danny, 2027-01-02). The older Tangem
// script (v0.5.2) writes ftbfs for any error, and did so for 6.13.1, whose source
// was not published yet (Danny, 2027-01-02).
// The older LNbits hardware wallet script compares the file of any board with a
// T-Display build (Danny, 2027-01-01).
// The older ShapeShift script (v0.1.3) writes ftbfs when Yarn wants to
// change the lockfile or an SDK package is missing (Danny, 2027-01-02).
export const NEWEST_SCRIPT_ONLY_APP_IDS = ['onekey.classic.1s', 'onekey.pro', 'specter.shield', 'wannabit.io.cosmostaion', 'com.cypherstack.stackwallet', 'onl.coconut.wallet', 'passportb2', 'cash.p.terminal', 'com.tangem.wallet', 'arcbtc.lnbits.hww', 'com.shapeshift.droid_shapeshift'];

export const WS_BOT_NOSTR_PUBKEY_HEX = '168b7a2cd8bb9205c3f574de540606d6f4c46717c5164f47373fdcce2b9cd335';

// Hours between main process executions
export const HOURS_BETWEEN_EXECUTIONS = 1;

// Asset Registry watch: a live relay subscription wakes the main loop early
// when a new asset is registered, instead of waiting for the next scheduled
// execution. The scheduled scan stays the source of truth.
// Seconds to wait after the first new asset before waking (a bundle
// registration arrives as several events in a row).
export const ASSET_WATCH_DEBOUNCE_SECONDS = 30;
// Seconds to wait before a relay's closed subscription is opened again: the
// first value after the first failure, the next after each further failure in
// a row, the last one from then on.
export const ASSET_WATCH_RETRY_SECONDS = [10, 30, 60, 120, 300];
// Minutes between watchdog checks. A check re-opens every subscription when
// closed-connection-guard.mjs has ignored a lost send since the last one (set
// to 0 to disable the watchdog).
export const ASSET_WATCH_WATCHDOG_MINUTES = 5;

// Feature flag: when true, mainProcess also refreshes desktop/hardware wallet
// versions and queues verifications for any new release found in the wallet
// repos (in addition to assets registered in the Asset Registry).
// Set to false to reproduce only Asset Registry assets.
export const FEATURE_REFRESH_APPS = true;

// Feature flag: when true, a newly published ftbfs or not_reproducible verdict
// for a version newer than the reproducible one it was built from posts an
// alert in the Buzz Reproducible-Builds channel, tagging Carol (see
// regression-alert.mjs). So does an Android asset skipped because no script
// was verified on its signer. Needs ALERT_NOSTR_NSEC_FILE.
export const FEATURE_REGRESSION_ALERTS = true;
export const REGRESSION_ALERT_RELAY_URL = 'https://buzz.walletscrutiny.com';
export const REGRESSION_ALERT_CHANNEL_ID = '55ad8b5e-0356-4548-aafe-6ddd2c06bab0'; // Reproducible-Builds
export const REGRESSION_ALERT_MENTION = {
  name: 'Carol (agent, Opus 5.5, high)',
  pubkey: 'fab90c1a5aa488fbabbac00cae04307429147f36af69930b72c1c6a53c4e9b26'
};
export const REGRESSION_ALERT_TIMEOUT_SECONDS = 10;
// The profile (kind 0) ABS publishes at start for the alert account, so Buzz
// shows a name instead of a bare npub (Danny, 2026-12-02). Published only when
// the relay has none or its name or about differ; other fields are kept.
export const REGRESSION_ALERT_PROFILE = {
  name: 'WalletScrutiny Alerts',
  about: 'Automated alerts from the WalletScrutiny build server (ABS): script regressions, skipped signers, package-server outages and stuck build users.'
};
// Apps whose regressions are alerted (empty = every app). One test app first
// (Danny, Luis Miguel, 2026-11-17), the same one BitForBit is scoped to; Bitkey and
// Unstoppable added (Danny, 2026-11-26); Bitkit, Tangem and Gem added with their
// move to the build users (Danny, 2026-12-02). Every app since Danny's go of
// 2026-12-08: Swiss Bitcoin Pay's 3.0.1 ftbfs after a not_reproducible base went
// unalerted for 3 days because the app was not listed.
export const REGRESSION_ALERT_APP_IDS = [];
// Hours of rounds skipped in a row, because the project relay's answer was
// incomplete (GitLab #1037), before ABS alerts it (#1044). Rounds run hourly,
// so this is six skipped rounds: a relay restart or a slow page clears within
// one or two, and a shorter limit would alert on those. Six hours is also how
// long ABS already lets one build run (QUEUE_TIMEOUT_HOURS) or a retry wait
// (OUTAGE_RETRY_HOURS).
export const RELAY_INCOMPLETE_ALERT_HOURS = 6;
// A recording (cast) upload to Blossom that fails is tried again at once,
// after these waits (#1053): a short Blossom hiccup passes within minutes.
// After the last one the finished result is kept as 'upload_pending' and every
// round tries its upload and publish again, without a rebuild. Short, as a
// shutdown waits for results being published (it does stop the waits).
export const CAST_UPLOAD_RETRY_WAITS_SECONDS = [60, 300];
// Hours a recording upload may keep failing before ABS alerts [upload failed]
// (#1053). The same six hours as RELAY_INCOMPLETE_ALERT_HOURS: a Blossom
// restart or short outage clears well within it.
export const CAST_UPLOAD_ALERT_HOURS = 6;
// One app with this many file sets waiting to be built, counted over all its
// versions, is alerted as [many waiting]. An alert only: nothing is held
// back, skipped or reordered. A normal release can reach 14 (Bitcoin Knots,
// two versions on 7 to 8 platforms each in one day), so 20.
export const MANY_WAITING_ALERT_LIMIT = 20;
// Apps whose skipped signers are alerted (empty = every app). Every app: a
// skipped APK gets no verdict at all, and one alert per app and signer is
// little noise (Dan's review of !2062, 2026-11-26).
export const SKIPPED_SIGNER_ALERT_APP_IDS = [];

// Feature flag: when true, a run that ends without a verdict, or with ftbfs,
// while its cast shows a package-server outage (HTTP 5xx, a timeout, a host
// that does not resolve) is not final: ABS tries that build again
// OUTAGE_RETRY_HOURS after it ended, and gives up after OUTAGE_MAX_TRIES such
// runs in a row, with an 'error' row and an alert to Carol (see
// outage-retry.mjs; Danny, Luis Miguel, 2026-12-02). Set to false to record
// and publish such runs as before.
export const FEATURE_OUTAGE_RETRY = true;
export const OUTAGE_RETRY_HOURS = 6;
export const OUTAGE_MAX_TRIES = 3;

// Feature flag: when true, any other run that ends without a verdict is not
// final either: ABS tries it again after OUTAGE_RETRY_HOURS, and gives up
// after OUTAGE_MAX_TRIES runs in a row, with an 'error' row and a [no verdict]
// alert to Carol that carries the redacted end of the run's output
// (output-tail.mjs; #1036, Danny, 2026-12-01; #1043). Outage runs and
// no-verdict runs count together, so a build gets OUTAGE_MAX_TRIES runs in
// all. iOS runs are left out: they report their failures themselves. Set to
// false to mark such runs as 'error' at once, as before.
export const FEATURE_NO_VERDICT_RETRY = true;

// Apps whose build scripts get a private GITHUB_TOKEN: the read:packages-only
// token (#1049). Every other
// script gets the public-only token instead, which keeps the private ones out
// of its environment and so out of published recordings (Dan, Luis Miguel,
// 2026-11-26). Scripts still run as the ABS user and can read the credential
// file itself until they run as abs-runner. Scripts that only use the token to
// avoid GitHub rate limits are not on the list.
export const GITHUB_TOKEN_APP_IDS = [
  'to.bitkit',             // Bitkit: Gradle deps on GitHub Packages need read:packages
  'com.tangem.wallet',     // Tangem: Gradle deps on GitHub Packages need read:packages
  'com.coinspace.app',     // Coin Wallet: Gradle and npm deps on GitHub Packages need read:packages
  'com.gemwallet.android', // Gem: older versions pull wallet-core from GitHub Packages
];

// Queue configuration
export const QUEUE_TIMEOUT_HOURS = 6;
export const QUEUE_CONCURRENCY = 3;
// A Blossom download of a job's files that takes longer fails the job.
export const BLOSSOM_DOWNLOAD_TIMEOUT_MINUTES = 30;
// Debug: log when job runs longer than this (minutes). Set to 0 to disable. Helps investigate if processes finish without queue being notified.
export const QUEUE_DEBUG_TIMEOUT_MINUTES = 30;
// Interval (minutes) for periodic queue status logs
export const QUEUE_STATUS_INTERVAL_MINUTES = 5;

// Debug filter: include = only these appIds (empty = all); exclude = never these appIds
export const DEBUG_APP_IDS = {
  include: [],  // If empty, process all except exclude. If has elements, process only these (minus any in exclude)
  exclude: [],   // Always skip these appIds
  // Force rebuild for these (appId, version) pairs even when they already have
  // verifications or a previous build attempt in the database (for re-build testing)
  forceRebuild: []  // e.g. [{ appId: 'com.example.wallet', version: '1.2.3' }]
};

export function shouldForceRebuild(appId, version) {
  return (DEBUG_APP_IDS.forceRebuild || []).some(
    entry => entry.appId === appId && entry.version === version
  );
}

export function shouldProcessAppId(appId) {
  if (DEBUG_APP_IDS.exclude.includes(appId)) return false;
  if (DEBUG_APP_IDS.include.length === 0) return true;
  return DEBUG_APP_IDS.include.includes(appId);
}

export const BUILD_DIR = '/opt/build-server-builds';

// Resolves to external/build_server/build_server_build_dir when running in debug mode,
// and to BUILD_DIR in production. Kept here (rather than in index.mjs) so it can be
// imported by verifications.mjs and utils.mjs without creating a circular dependency.
const BUILD_SERVER_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const BUILD_DIR_DEBUG = path.join(BUILD_SERVER_ROOT, 'build_server_build_dir');
export const BUILD_DIR_PREFIX = isDebugEnv() ? BUILD_DIR_DEBUG : BUILD_DIR;

// Feature flag: when true, build scripts run as BUILD_USER, or as
// TOKEN_BUILD_USER for GITHUB_TOKEN_APP_IDS, instead of as the ABS user, so a
// script cannot read ABS's credentials, its database or another build
// (Option 1, Danny, 2026-11-27). Needs the users and sudoers rules from the
// README. Never in debug mode, which runs as whoever starts it.
export const FEATURE_BUILD_USERS = true;
export const BUILD_USER = 'abs-runner';
export const TOKEN_BUILD_USER = 'abs-token';
// A reset step that runs longer is killed and the reset counts as failed.
export const BUILD_USER_RESET_STEP_TIMEOUT_MINUTES = 10;
// Failed resets in a row before ABS alerts in Buzz that a build user is stuck:
// until it is cleared, builds of both build users wait (Danny, 2026-12-02).
export const BUILD_USER_STUCK_ALERT_AFTER = 3;
// Not in tests either, which run without the users; they pass a user explicitly.
export const runsAsBuildUsers = () => FEATURE_BUILD_USERS && !isDebugEnv() && process.env.BUILD_SERVER_TEST !== '1';
// Apps whose builds already run as a build user. Every other app still runs as
// the ABS user, as before. The build users have no docker daemon, no /dev/kvm
// and no Windows VM key, and a script that fails over that writes ftbfs, which
// ABS publishes, or ends as an 'error' row, which is never retried. Add an app
// after a trial run of its newest script as its build user gave the verdict it
// gets today. The four token apps below passed their trial run as abs-token
// with the verdict they get today (Danny, 2026-12-02). Edge, BitPay,
// BlueWallet, MetaMask and Swiss Bitcoin Pay passed theirs as abs-runner, all
// not_reproducible as expected (#1049 c, 2026-12-10). Mycelium passed its as
// abs-runner, reproducible as expected (#1049 c, 2026-12-11).
export const BUILD_USER_APP_IDS = [
  'to.bitkit',
  'com.tangem.wallet',
  'com.coinspace.app',
  'com.gemwallet.android',
  'co.edgesecure.app',
  'com.bitpay.wallet',
  'io.bluewallet.bluewallet',
  'io.metamask',
  'ch.swissbitcoinpay.checkout',
  'com.mycelium.wallet',
];
export const buildUserFor = (appId, buildUserAppIds = BUILD_USER_APP_IDS) => {
  if (!buildUserAppIds.includes(appId)) {
    return null;
  }
  return GITHUB_TOKEN_APP_IDS.includes(appId) ? TOKEN_BUILD_USER : BUILD_USER;
};
// Why ABS must not start with this list, or null. The gate keeps the two build
// users apart, but a token app that is not listed builds as the ABS user, next
// to any listed plain app, and that build can read the token from the command
// line of the token build. So a plain app may be listed only once every token
// app is (Bob, 2026-11-27).
export const buildUserAppIdsProblem = (buildUserAppIds = BUILD_USER_APP_IDS, tokenAppIds = GITHUB_TOKEN_APP_IDS) => {
  const plainApps = buildUserAppIds.filter(appId => !tokenAppIds.includes(appId));
  const missingTokenApps = tokenAppIds.filter(appId => !buildUserAppIds.includes(appId));
  if (plainApps.length === 0 || missingTokenApps.length === 0) {
    return null;
  }
  return `BUILD_USER_APP_IDS lists plain apps (${plainApps.join(', ')}) but not the token apps ${missingTokenApps.join(', ')}; list every app of GITHUB_TOKEN_APP_IDS first`;
};

// The root-owned copy of scripts/build-server-safe-rmdir.sh that sudoers
// allows. It must stay outside the code folder, which the ABS user can write:
// a copy in there would be a path to root.
export const SAFE_RMDIR_PATH = '/usr/local/sbin/build-server-safe-rmdir.sh';

// Casts and the asciinema config live where only ABS can write, not in the
// build folder, so a script cannot swap its cast for a link to a secret that
// ABS would then upload. STATE_DIRECTORY is set by the unit's StateDirectory=.
// Tests (BUILD_SERVER_TEST=1) use a folder of their own.
const STATE_DIR = process.env.STATE_DIRECTORY
  || (process.env.BUILD_SERVER_TEST === '1' ? path.join(os.tmpdir(), `abs-test-state-${process.pid}`) : '/var/lib/walletscrutiny-build-server');
export const CAST_DIR = isDebugEnv() ? path.join(BUILD_SERVER_ROOT, 'build_server_casts') : path.join(STATE_DIR, 'casts');
export const ASCIINEMA_CONFIG_DIR = isDebugEnv() ? path.join(BUILD_SERVER_ROOT, 'build_server_asciinema_config') : path.join(STATE_DIR, 'asciinema-config');

// A cleaned copy of the whole output of each build alerted as [no usable
// result] is kept here, readable by a small group, and deleted after
// FAILED_OUTPUT_KEEP_DAYS (failed-output.mjs, #1056). The folder is set up on
// the server (README.md, "Full output of a failed build"); unset, no copies
// are made and the alert has no path.
export const FAILED_OUTPUT_DIR = process.env.ABS_FAILED_OUTPUT_DIR || null;
export const FAILED_OUTPUT_KEEP_DAYS = 30;

export const BLOSSOM_SERVER_URL = 'https://files.nostr.info';
