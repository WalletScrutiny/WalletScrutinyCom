# iOS verifications

Checks App Store apps the way ABS checks every other app: an approved verifier publishes a verification with a build script attached, and from then on ABS rebuilds every new version with that script and compares the result with what the store delivers.

Two things differ from the other platforms, and this folder is what handles them:

- **The store copy** is tied to an Apple account, so nobody can register it as an asset. ABS downloads it itself with [ipatool](https://github.com/majd/ipatool) and keeps it on the build server. Only its asset catalogs leave the server, for the length of one run (see "Asset catalogs").
- **The build** needs Xcode, so the build script does not run on the build server. ABS sends it to a GitHub-hosted Mac (the workflow of `WalletScrutiny/ios-builds`), fetches the unsigned app it leaves and compares on the build server.

The comparison needs no decryption: the store copy's code is encrypted, but its signature keeps a SHA-256 of every page of the code as it was before encryption, and the rebuild is checked against those.

`FEATURE_IOS` in `config.mjs` turns all of it on or off; it is on.

## What happens in a cycle

1. ABS takes the verifications with platform `ios` that have a file ending in `build.sh` attached. Their `i` tags are the App Store bundle ids to watch.
2. `store-watch/ios_store_watch.py` asks the App Store for the current version of each and downloads the ones not on disk yet, to `<store folder>/<bundle id>/<version>/` with a `record.json` (version, build number, Xcode build, hashes). The folder is named after the version the app itself claims; when the store lists it in another form (`1.2` for `1.2.0`), the record keeps that form too, so the version is not downloaded again.
3. For each app, the newest store copy is queued with the newest script, unless that copy already has a verification (by a person or by ABS) or was already tried with this script.
4. The job runs `verify.mjs` under asciinema, like a build script. It:
   - starts the workflow with the script, the version, the build number and the Xcode build of the store copy;
   - puts the store copy's asset catalogs on a draft release for the run, and deletes it when the run is over;
   - waits for the run and prints the Mac's log into the recording;
   - downloads the unsigned app and the Mac's listings of the asset catalogs, and compares the app with the store copy;
   - writes `COMPARISON_RESULTS.yaml`.
5. ABS posts the result in Buzz and, with `IOS_PUBLISH_VERIFICATIONS` on, publishes it as a WS Bot verification.

## Results

| Result | When | Published |
| --- | --- | --- |
| `reproducible` | Every difference is one the App Store or code signing makes | yes |
| `not_reproducible` | Anything else differs; the recording names the files | yes |
| `ftbfs` | The build script ended with an error on the Mac: the step named `Build` failed and its log holds the script's exit code | yes |
| `inconclusive` | Nothing differed, but a part could not be compared: an `Assets.car` the Mac did not list (see "Asset catalogs"), a store copy without pre-encryption hashes, or a file the comparer skipped for its name (see Limits) | never |
| none | Anything else: no such Xcode on the runner, a cancelled run, a runner that died in the build, GitHub down, a missing token, an app the comparer refuses. The database row becomes `error` | never |

"Published" needs `IOS_PUBLISH_VERIFICATIONS`. While it is `false`, a result only reaches the database and Buzz, so the first ones can be checked by hand.

A verification is filed under the SHA-256 of the store copy's main executable (`executable_sha256` in `record.json`). The IPA cannot serve: it carries the Apple account it was downloaded with. The executable should be the same for every account; that has not been checked with a second account yet.

## Setup, once

1. **ipatool** on the build server, logged in as the service user with an Apple account that "bought" each app (free apps too; `--purchase` does that on first download). See `store-watch/README.md`. Put the keychain passphrase in a file only the service user can read.
2. **The workflow.** Copy `workflow/build.yml` to `.github/workflows/build.yml` on the `main` branch of `WalletScrutiny/ios-builds`, again whenever it changes here. ABS never pushes to that repository. The workflow only takes the runner labels it lists; a store copy that needs another image means adding the label there and setting `IOS_RUNNER`.
3. **A GitHub token** for ABS: fine-grained, access to that one repository, permissions "Actions: Read and write" and "Contents: Read and write" (for the catalog drafts), nothing else. Put it in a file only the service user can read. Both secret files hold one line: the secret alone, or a shell line like `export NAME='secret'`.
4. **Where the files are.** By default `~/ios-store-copies`, `~/.ios-builds-token` and `~/.ipatool-passphrase` of the service user. `IOS_STORE_STATE`, `IOS_BUILDS_TOKEN_FILE` and `IPATOOL_PASSPHRASE_FILE` in the service's environment move them; the unit file loads both secrets from the credential store like the others, so create both credentials before installing it: the service does not start without them.
5. Check that `FEATURE_IOS` in `config.mjs` is `true` and restart the service. Leave `IOS_PUBLISH_VERIFICATIONS` off until a few results were checked.
6. Publish the first verification of an app with platform `ios`, its build script attached, like for any other app (next section).

## A wallet's build script

One file whose name ends in `build.sh`, attached to a verification with platform `ios`. It runs on the Mac only, in an empty folder, with the Xcode of the store copy already selected:

```
<script> --version <version> --build <build number> --output <folder>
```

- It must leave exactly one unsigned `.app` folder in `<folder>`.
- A non-zero exit is `ftbfs`.
- File names in the app must be plain: no line breaks or other control characters, and no leading space. ABS gives no result for an app that has one.
- It gets no secret and no token, and the hosted Mac is thrown away after the run.
- Set `SCRIPT_VERSION="v1.2.3"` on a line of its own, like the other scripts; it ends up in the verification.
- At most about 60,000 characters after gzip and base64 (GitHub's limit for a workflow's inputs).

A build that matches the store needs the developer's pins (build path, compiler batch count, path remaps, exact Xcode), so the script is per wallet. `examples/com.gemwallet.ios_build.sh` shows the shape; it has not been run.

### Committed scripts, for trying the flow

`IOS_LOCAL_SCRIPTS` in `config.mjs` maps a bundle id to a script in this folder. ABS uses it like a script attached to an `ios` verification, so the whole flow (store watch, Mac build, comparison, Buzz) runs before any verifier has published one. Today it holds Gem Wallet's example.

- A script published on Nostr for the same app always goes first.
- A result from a committed script is never published on Nostr, whatever `IOS_PUBLISH_VERIFICATIONS` says; it is only posted in Buzz.
- Its database row is filed under `local-` and the script's SHA-256, so an edited script is tried again on the same store copy.
- Remove the entry once a verifier publishes a script for the app.

The verification that carries the script needs a hash like any other. Use the `executable_sha256` of the store copy it was tried on. ABS then leaves that version alone and builds the next ones.

## Trying a script by hand

On the build server, in a shell of the service user (`sudo -u build-server -H bash`), with a store copy on disk:

```bash
cd /opt/build-server/walletScrutinyCom/external/build_server
# Only if the store copy is not there yet; needs IPATOOL_KEYCHAIN_PASSPHRASE set.
python3 ios/store-watch/ios_store_watch.py download com.example.wallet --state ~/ios-store-copies
mkdir /tmp/ios-try && node ios/verify.mjs \
  --app-id com.example.wallet \
  --recipe /path/to/example_build.sh \
  --binary ~/ios-store-copies/com.example.wallet/1.2.3/com.example.wallet-1.2.3.ipa \
  --out /tmp/ios-try
```

It prints what ABS would record and writes `COMPARISON_RESULTS.yaml` to `--out`. Nothing is published and the database is not touched.

## Day to day

- Every result is posted in the channel of the regression alerts, first line `📱 [ios]` (`IOS_BUZZ_RESULTS`). A build without a result names the step it stopped at and the Mac run; the reason is in the ABS log and the recording.
- A build that ended in `error` is not tried again with the same script. Remove its row ("Retry a build the ABS already attempted" in the main README) or publish a newer script.
- A GitHub outage (an HTTP 5xx answer, a timeout, a reset connection, a name that does not resolve) is retried later, like a package-server outage. A single failed question about the run's state is not an outage: only ten in a row end the job.
- A store copy made with an Xcode that the runner image no longer has cannot be rebuilt: the run fails in the step `Xcode`, which is no verdict. GitHub replaces old Xcode patch versions, so old store copies go first.
- An iOS job holds one of the queue's slots while it waits for the Mac, up to `IOS_BUILD_TIMEOUT_MINUTES`. A cycle ends only when the queue is empty, so until then ABS takes up no new verification of any platform, as with any other long build.
- Results from before `IOS_PUBLISH_VERIFICATIONS` was turned on are not published afterwards: their rows say the version is done. Remove a row to have that version built again and published.
- "Handed to the WS Bot for publishing" in a Buzz message means the result is recorded and went to the publishing step; when that step fails, the message says so and the ABS log has the reason.
- ipatool's login expires now and then; the store watch then logs an auth error and `ipatool auth login` has to be repeated by hand.

## Asset catalogs

An `Assets.car` is never byte for byte the build's; the comparer compares what Xcode's `assetutil --info` lists of the two (renditions and their pixel hashes), and the build server has no `assetutil`. So the Mac lists them:

1. Before starting the run, ABS reads every `Assets.car` of the store copy and attaches each to a draft release of the builds repository, named after its SHA-256 (`ws-catalogs-<request id>`). Only who can push to the repository sees a draft, and its tag is never created.
2. The workflow's second job, `Asset catalogs`, starts on a fresh Mac once the build succeeded. It downloads the draft's catalogs (checking each SHA-256) and the unsigned app, runs `assetutil --info` on every catalog of both, and uploads the listings as the artifact `catalog-listings`, one `<SHA-256>.json` per catalog. It never runs the build script.
3. ABS deletes the draft as soon as the run is over, and on any error before. A draft left behind (ABS stopped mid-run) is deleted by a later verification once it is a day old (`IOS_CATALOG_RELEASE_MAX_AGE_HOURS`).
4. When the listings cover every catalog of both apps, ABS runs the comparer with `catalog-listings/xcrun` first on its PATH: a stand-in that answers `xcrun assetutil --info <file>` with the listing of the file's SHA-256. The comparer itself is unchanged.

When something in this fails (the draft cannot be created, the job fails, a catalog has no listing), the build still counts and the catalogs stay uncompared, as before: `inconclusive`, with a note that says why. A catalog whose listing differs is `not_reproducible` like any other file.

- The listings are only taken from a job that succeeded. The build job cannot leave listings of its own: an artifact name is taken once per run, so the catalog job's upload would then fail.
- The catalog job's token can push to the builds repository (drafts are only visible with push access). It is handed to the one step that downloads the catalogs; the rebuilt app's catalogs are then read by Apple's `assetutil` on the same runner.
- The store's catalogs sit on GitHub for the length of a run, visible to whoever can push to the builds repository. The listings (names and hashes of images, no pixels) are a public artifact for 3 days.

## Limits

- **The comparer** is Gem Wallet's `compare.py` (GPL-3.0) at a commit of a pull request that is not merged yet (`IOS_COMPARER` in `config.mjs`). It is not copied into this repository: ABS downloads it once, checks every file's SHA-256 and refuses any change. It runs as the ABS user on a file that comes from the Mac build.
- **ABS is stricter than the comparer** in three places, because the rebuilt app comes from a script and must not be able to talk its way to a result:
  - The comparer lets a file differ when its name ends like a signing file's (`…embedded.mobileprovision`, `…_CodeSignature/CodeResources`) or sits in a folder named `SC_Info`. ABS accepts that only where such files belong: at the top of the app or of a bundle inside it, and in `SC_Info` only files the rebuild does not have. Anything else the comparer skipped makes the result `inconclusive`, with the file named.
  - The comparer does not compare code that both apps mark as encrypted. No build marks its code so; ABS checks the rebuilt app itself and reports such a file as `not_reproducible`.
  - ABS reads the comparer's report line by line, and a file name with a line break could write lines of its own. ABS refuses both apps before comparing when a name is not plain, and takes no result from a report whose lines do not add up to its own count.
- **No result for some apps.** The comparer refuses an app with a symbolic link inside, and ABS refuses one with a file name that is not plain. Both end as `error`, not as a verdict.
- **The signature is not verified.** The comparison trusts the page hashes in the store copy's signature; that the copy is Apple's rests on ABS downloading it itself.
- **Not covered by a match:** entitlements and the provisioning profile (they live in the signature), and whatever an IPA holds outside the app.
- **The passphrase** is passed to ipatool on its command line (it has no other way), so other users of the build server can see it while a download runs. It only unlocks ipatool's session file in the service user's home.
- **Other apps' build scripts can read the new secrets.** Every app outside `BUILD_USER_APP_IDS` builds as the service user, so its script can read the GitHub token, the passphrase and ipatool's Apple session, like ABS's other files. Use an Apple account made for this and nothing else.
- **The workflow runs whatever script it is given.** The build job has no secret and a token without permissions, and scripts come only from approved verifiers. Whoever holds ABS's token can run code on the runners the workflow lists, in the organization's name, can cancel or re-run its runs, and can push to the builds repository and manage its releases. Changing the workflow file needs the "Workflows" permission, which the token does not have.
- **Text in a Buzz message** comes from ABS's own words, the validated version fields of the store copy and a GitHub run address of the builds repository. File names stay in the recording.

## Files

| File | Does |
| --- | --- |
| `config.mjs` | The flags and every setting |
| `ios.mjs` | The iOS part of a cycle: which apps, store watch, queueing, what happens with a result |
| `store-watch.mjs`, `store-watch/` | Runs the store watch and reads the store copies it leaves |
| `verify.mjs` | The driver a job runs: Mac build, download, comparison, result |
| `github-actions.mjs` | The GitHub API calls: start a run, follow it, fetch its log and artifacts, the catalog drafts |
| `catalog-listings/xcrun` | The stand-in that answers the comparer's `assetutil` calls from the Mac's listings |
| `comparer.mjs` | Fetches the pinned comparer, runs it and reads its report |
| `workflow/build.yml` | The workflow of the builds repository |
| `examples/` | An example build script |
| `test/` | Tests; `npm test` runs them with the others |

The rest of ABS knows about iOS in three places: `index.mjs` calls `runIosCycle`, `verifications.mjs` lets a job name what it launches and what happens with its result (`prepareLaunch`, `publishResult`) and skips assets of platform `ios`, and `inconclusive` is a result that is recorded and never published.

## Tests

`npm test` covers everything here against stand-ins: a local server in place of GitHub's API, synthetic apps built by `test/fixtures/make_ipas.py` (an "encrypted" executable with a signature that carries pre-encryption hashes), a stand-in for ipatool. `IOS_NETWORK_TESTS=1 npm test` also downloads the pinned comparer and runs the driver with it on those apps.

Not covered by any test, because it needs the real thing: a run of the workflow on GitHub, a real build on a Mac, and a real App Store copy.
