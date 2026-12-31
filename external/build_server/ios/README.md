# iOS verifications

Checks App Store apps the way ABS checks every other app: an approved verifier publishes a verification with a build script attached, and from then on ABS rebuilds every new version with that script and compares the result with what the store delivers.

Two things differ from the other platforms, and this folder is what handles them:

- **The store copy** is tied to an Apple account, so nobody can register it as an asset. ABS downloads it itself with [ipatool](https://github.com/majd/ipatool) and keeps it on the build server. It is never uploaded anywhere.
- **The build** needs Xcode, so the build script does not run on the build server. ABS sends it to a GitHub-hosted Mac (the workflow of `WalletScrutiny/ios-builds`), fetches the unsigned app it leaves and compares on the build server.

The comparison needs no decryption: the store copy's code is encrypted, but its signature keeps a SHA-256 of every page of the code as it was before encryption, and the rebuild is checked against those.

`FEATURE_IOS` in `config.mjs` turns all of it on or off; it is on. `IOS_PUBLISH_VERIFICATIONS` decides whether results are published on Nostr; it is on too.

The same Macs also build the parts of a desktop release that need one. That is separate from the iOS verifications, and only a person starts it: see "Building the Mac part of a desktop release".

## Where to start

- **You develop a wallet or write its build script:** "A wallet's build script", "Trying a script on your own Mac" and "Getting it published". What makes an app reproducible in the first place is on [walletscrutiny.com/build-scripts](https://walletscrutiny.com/build-scripts/#iphone).
- **You want to know what a result means:** "Results", "Entitlements", "Asset catalogs" and "Limits".
- **You are on the WalletScrutiny team:** everything from "What happens in a cycle" on.

## A wallet's build script

One file whose name ends in `build.sh`, attached to a verification with platform `iphone`. It runs on a GitHub-hosted Mac only (`workflow/build.yml`), in an empty folder, with the Xcode of the store copy already selected:

```
<script> --version <version> --build <build number> --output <folder>
```

`<version>` and `<build number>` are the store copy's (`CFBundleShortVersionString` and `CFBundleVersion`; the build number can be empty). `<folder>` exists and is empty.

- It must leave exactly one unsigned `.app` folder in `<folder>`.
- Next to it, it leaves the entitlements file each signed bundle is built with (the target's `CODE_SIGN_ENTITLEMENTS`), named after the bundle: `Wallet.app.entitlements`, and `Widget.appex.entitlements` for an extension. Take them from the release's own source. Without them the result is at best `inconclusive`. Of Xcode's variables, a file may hold `$(AppIdentifierPrefix)`, `$(TeamIdentifierPrefix)`, `$(DEVELOPMENT_TEAM)` and `$(PRODUCT_BUNDLE_IDENTIFIER)`; any other one also ends as `inconclusive` (see "Entitlements").
- A non-zero exit is `ftbfs`.
- The whole run on the Mac may take 4 hours.
- It may install what it needs (the example uses Homebrew) and download what it needs. Pin every download to a commit or a hash.
- File names in the app must be plain: no line breaks or other control characters, and no leading space. The app must hold no symbolic link. ABS gives no result for an app that has either.
- It gets no secret and no token, and the hosted Mac is thrown away after the run.
- Set `SCRIPT_VERSION="v1.2.3"` on a line of its own, like the other scripts; it ends up in the verification.
- At most 48,235 bytes, the limit for a file attached to a verification. After gzip and base64 it must also stay under about 60,000 characters (GitHub's limit for a workflow's inputs).

A build that matches the store needs the developer's pins (build path, compiler batch count, path remaps, exact Xcode), so the script is per wallet.

**Example: Gem Wallet.** The [verification of Gem 2.114.106](https://walletscrutiny.com/iphone/com.gemwallet.ios/#verificationId=52846872a3eae33027157eb8bad47d8edf21a182b595c0b1860625b74eda539a) is the first of an iPhone app. Two scripts are behind it:

- Ours, attached to it: [`examples/com.gemwallet.ios_build.sh`](examples/com.gemwallet.ios_build.sh). It fetches the source, calls Gem's script and leaves the app and its entitlements file.
- Gem's own: [`ios/reproducible/build.sh`](https://github.com/gemwalletcom/wallet/blob/19c86194cb8ccb3a3c7ea7060cf2cb0bfe1ee5d3/ios/reproducible/build.sh). It holds the pins and builds the unsigned app. Tags after 2.114.109 need it [from a later commit](https://github.com/gemwalletcom/wallet/blob/a90bfffdeec18b96432d5e8607c24aaa31bddebe/ios/reproducible/build.sh).

## Trying a script on your own Mac

Nobody outside the team gets a shell on the build server. This checks most of what ABS checks, with your own Mac and Apple account:

1. **Get the store copy.** Install [ipatool](https://github.com/majd/ipatool) and log in (`store-watch/README.md`), then:
   ```bash
   python3 store-watch/ios_store_watch.py download com.example.wallet --state ~/store-copies
   ```
   It leaves the IPA and a `record.json` in `~/store-copies/com.example.wallet/<version>/`. The record names the `version`, the `build`, the `xcode_build` the copy was made with and its `executable_sha256`.
2. **Select that Xcode** (`xcode-select`, or `DEVELOPER_DIR`). `xcodebuild -version` must print the record's `xcode_build` as its build version.
3. **Run the script** the way the Mac of ABS does, in an empty folder:
   ```bash
   mkdir -p ~/try/work ~/try/output && cd ~/try/work
   /path/to/example_build.sh --version 1.2.3 --build 45 --output ~/try/output
   ```
4. **Compare** with the comparer ABS uses, Gem Wallet's `compare.py` at the commit `IOS_COMPARER` in `config.mjs` names:
   ```bash
   git init ~/try/comparer && cd ~/try/comparer
   git fetch --depth 1 https://github.com/gemwalletcom/wallet.git <commit> && git checkout FETCH_HEAD
   ios/reproducible/compare.py --app-store ~/try/output/Example.app ~/store-copies/com.example.wallet/1.2.3/com.example.wallet-1.2.3.ipa
   ```
   Exit code 0 means every file matches apart from what the App Store and code signing add. Any other code is no match, or a part that could not be compared; the lines it prints name the files.
5. **Look at the entitlements.** `python3 entitlements.py <store copy>.ipa` prints what the store copy is granted. Every key must be in the file your script leaves, with the same value; the exceptions are in "Entitlements".

ABS is stricter than the comparer in a few places (see "Limits"), so a match here is not yet its verdict. The team gets that verdict before anything is published (next section).

## Getting it published

ABS only uses scripts from verifications of approved verifiers (`APPROVED_VERIFIERS_PUBKEY_HEX` in `../config/config.mjs`).

- **Everybody else:** send us the script on the [WalletScrutiny Discord](https://discord.gg/yCNdcSJw9k), with the bundle id and the version you tried it on. We try it on the build server ("Trying a script without the service account") and create the verification.
- **Approved verifiers** publish a verification with:
  - platform `iphone` (iPhone in the site's form)
  - app id: the App Store bundle id (ABS watches the App Store for exactly this id)
  - hash: the `executable_sha256` of the store copy the script was tried on. ABS then leaves that version alone and builds the next ones.
  - the script attached as a script ("Upload new scripts" in the form). ABS does not read a script that is attached as an output file.

  A verifier listed in `SCOPED_VERIFIER_APP_IDS` needs the bundle id added there first, or ABS ignores the verification.

## What ABS does with a published script

- It looks once an hour, in the US App Store (`IOS_STORE_COUNTRY`; `IOS_STORE_COUNTRY_BY_APP` names another storefront for an app).
- It builds only the newest App Store version, and only with the newest script for the app. To change a script, publish a newer verification with the new script attached.
- A result with a verdict is published as a WS Bot verification, with the recording of the run ("Results").
- A build that ends without a result is not tried again with the same script ("Day to day").

## What happens in a cycle

1. ABS takes the verifications with platform `iphone` that have a file ending in `build.sh` attached. Their `i` tags are the App Store bundle ids to watch.
2. `store-watch/ios_store_watch.py` asks the App Store for the current version of each and downloads the ones not on disk yet, to `<store folder>/<bundle id>/<version>/` with a `record.json` (version, build number, Xcode build, hashes). The folder is named after the version the app itself claims; when the store lists it in another form (`1.2` for `1.2.0`), the record keeps that form too, so the version is not downloaded again.
3. For each app, the newest store copy is queued with the newest script, unless that copy already has a verification (by a person or by ABS) or was already tried with this script. A version on `DEBUG_APP_IDS.forceRebuild` in `../config/config.mjs` (`{ appId: '<bundle id>', version: '<version>' }`) is queued anyway, every round: a Mac build an hour, each result published. Remove the entry once the result is in.
4. The job runs `verify.mjs` under asciinema, like a build script. It:
   - starts the workflow with the script, the version, the build number and the Xcode build of the store copy;
   - waits for the run and prints the Mac's log into the recording;
   - downloads the unsigned app and compares it with the store copy;
   - compares the store copy's entitlements with the source's (see "Entitlements");
   - writes `COMPARISON_RESULTS.yaml`.
5. ABS posts the result in Buzz and, with `IOS_PUBLISH_VERIFICATIONS` on, publishes it as a WS Bot verification.

## Results

| Result | When | Published |
| --- | --- | --- |
| `reproducible` | Every difference is one the App Store or code signing makes | yes |
| `not_reproducible` | Anything else differs, or the store copy is granted an entitlement the source does not declare; the recording names the files and entitlements | yes |
| `ftbfs` | The build script ended with an error on the Mac: the step named `Build` failed and its log holds the script's exit code | yes |
| `inconclusive` | Nothing differed, but a part could not be compared: an `Assets.car` the catalog reader could not read (see "Asset catalogs"), a store copy without pre-encryption hashes, a file the comparer skipped for its name (see Limits), or entitlements that were not compared (see "Entitlements") | never |
| none | Anything else: no such Xcode on the runner, a cancelled run, a runner that died in the build, GitHub down, a missing token, an app the comparer refuses. The database row becomes `error` | never |

"Published" needs `IOS_PUBLISH_VERIFICATIONS`. While it is `false`, a result only reaches the database and Buzz, so the first ones can be checked by hand.

A verification is filed under the SHA-256 of the store copy's main executable (`executable_sha256` in `record.json`). The IPA cannot serve: it carries the Apple account it was downloaded with. The executable should be the same for every account; that has not been checked with a second account yet.

## Setup, once

1. **ipatool** on the build server, logged in as the service user with an Apple account that "bought" each app (free apps too; `--purchase` does that on first download). See `store-watch/README.md`. Put the keychain passphrase in a file only the service user can read.
2. **The workflow.** Copy `workflow/build.yml` to `.github/workflows/build.yml` on the `main` branch of `WalletScrutiny/ios-builds`, again whenever it changes here. ABS never pushes to that repository. The workflow only takes the runner labels it lists; a store copy that needs another image means adding the label there and setting `IOS_RUNNER`.
   For the Mac parts of desktop releases, copy `workflow/mac.yml` to `.github/workflows/mac.yml` in the same way. The iOS builds work without it, and it needs no other token.
3. **A GitHub token** for ABS: fine-grained, access to that one repository, permission "Actions: Read and write" and nothing else. Put it in a file only the service user can read. Both secret files hold one line: the secret alone, or a shell line like `export NAME='secret'`.
4. **Where the files are.** By default `~/ios-store-copies`, `~/.ios-builds-token` and `~/.ipatool-passphrase` of the service user. `IOS_STORE_STATE`, `IOS_BUILDS_TOKEN_FILE` and `IPATOOL_PASSPHRASE_FILE` in the service's environment move them; the unit file loads both secrets from the credential store like the others, so create both credentials before installing it: the service does not start without them.
5. Check that `FEATURE_IOS` in `config.mjs` is `true` and restart the service. On a new install, turn `IOS_PUBLISH_VERIFICATIONS` off until a few results were checked; the committed config has it on.
6. Publish the first verification of an app with platform `iphone`, its build script attached ("Getting it published").

## Committed scripts, for trying the flow

`IOS_LOCAL_SCRIPTS` in `config.mjs` maps a bundle id to a script in this folder. ABS uses it like a script attached to an `iphone` verification, so the whole flow (store watch, Mac build, comparison, Buzz) runs before any verifier has published one. It is empty today.

- A script published on Nostr for the same app always goes first.
- A result from a committed script is never published on Nostr, whatever `IOS_PUBLISH_VERIFICATIONS` says; it is only posted in Buzz.
- Its database row is filed under `local-` and the script's SHA-256, so an edited script is tried again on the same store copy.
- Remove the entry once a verifier publishes a script for the app.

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

## Trying a script without the service account

A verifier checks that a build script reproduces the store copy before publishing it, since the verification puts the script on Blossom and ABS uses it for every later version. A verifier with a shell on the build server, but not the service account's, does it through `try-script.sh`. It is the only thing a sudo rule lets them run as the service account, and it takes only checked arguments (a bundle id, a version) and the script on stdin. A free path would let them pass a file only the service account can read, such as its GitHub token, as the script, and the script goes into the inputs of a public workflow.

### Once, by an admin

1. A group for the verifiers who may try scripts, and each of them in it:
   ```bash
   sudo addgroup ios-testers
   sudo usermod -aG ios-testers <user>   # takes effect at their next login
   ```
2. The sudo rule, in a file of its own (`sudo visudo -f /etc/sudoers.d/ios-testers`):
   ```
   %ios-testers ALL=(build-server) NOPASSWD: /opt/build-server/walletScrutinyCom/external/build_server/ios/try-script.sh
   ```
   - Keep `Defaults env_reset` of the stock `/etc/sudoers`, and never add `SETENV` or an `env_keep` for this rule. ABS reads where its token and folders are from the environment.
   - The verifiers must not be able to write that file or its folder. The deploy leaves both to the service account.
   - Under sudo the script uses only `/usr/local/bin:/usr/bin:/bin`, so `node`, `python3` and `ipatool` must be there. Check with `sudo -u build-server -H sh -c 'PATH=/usr/local/bin:/usr/bin:/bin; command -v node python3 ipatool'`.
3. The GitHub token and ipatool's passphrase as files of the service account. The service gets them from systemd's credential store, which a sudo shell does not reach:
   ```bash
   sudo -v
   sudo systemd-creds decrypt --name=build-server-ios-builds-token /etc/credstore.encrypted/build-server-ios-builds-token - \
     | sudo -u build-server -H sh -c 'umask 077; cat > ~/.ios-builds-token'
   sudo systemd-creds decrypt --name=build-server-ipatool-passphrase /etc/credstore.encrypted/build-server-ipatool-passphrase - \
     | sudo -u build-server -H sh -c 'umask 077; cat > ~/.ipatool-passphrase'
   ```
   These are plain copies outside the credential store, readable by the service account only. Repeat this step when either credential changes, or the copies go stale.

### Every try, by the verifier

On the build server, in your own shell. `TRY` stands for the whole command:

```bash
TRY="sudo -u build-server /opt/build-server/walletScrutinyCom/external/build_server/ios/try-script.sh"
```

1. **See which store copies there are.** `$TRY list` prints one line per copy: bundle id, version, the Xcode build it was made with, and the `executable_sha256` its verification is filed under.
2. **Download the version, if it is not listed.** `$TRY download com.example.wallet` fetches the version the App Store offers now, with ABS's Apple account. Notes:
   - An older version cannot be downloaded this way.
   - When ABS's store watch has already fetched the current version, it is listed and there is nothing to download.
   - Download only apps you mean to verify. Each one "buys" the app on ABS's Apple account and stays on the server's disk.
3. **Copy your build script to the server**, for example `scp example_build.sh buildserver:`. The rules for it are in "A wallet's build script" above.
4. **Run it:**
   ```bash
   $TRY verify com.example.wallet 1.2.3 < example_build.sh
   ```
   It starts the build on a GitHub-hosted Mac and prints the link to the run. It follows the run (up to `IOS_BUILD_TIMEOUT_MINUTES`), compares the result with the store copy and prints `COMPARISON_RESULTS.yaml`.
   - Run it inside `tmux` or `screen`, so a dropped connection does not end it.
   - The `/tmp/ios-try.*` folder named on the first line keeps the output (`output.log`), the result, the script and the rebuilt app.
   - Only one try runs at a time, whoever started it. Each holds a GitHub-hosted Mac, and ABS's own builds need one too.
5. **Read the verdict.** `reproducible` means every file and the entitlements match. Otherwise the notes name the differing files or entitlements. Change the script and repeat from step 3.
6. **Publish.** Once it says `reproducible`, publish a verification for that version:
   - platform `iphone`
   - hash: the `executable_sha256` from step 1
   - the script attached

   ABS takes the script from there for every new version and leaves this one alone.
7. **Clean up.** `$TRY clean` removes every `/tmp/ios-try.*` folder. Each can hold a rebuilt app of up to a gigabyte, and only the service account can remove them.

Nothing in these steps is published, and ABS's database is not touched. Each try uses the same Mac minutes as an ABS build.

## Building the Mac part of a desktop release

Some desktop releases hold a macOS program that only a Mac can build. Its build script then has two parts in one file:

- On a Mac it builds only that program. `workflow/mac.yml` calls it with `--version <version> --output <folder>`; it leaves its files directly in that folder, with plain names, and exits non-zero when it cannot. It gives no result.
- In a container it does the rest as always: it takes the files from the Mac, builds everything else, compares with the official release and writes `COMPARISON_RESULTS.yaml`.

ABS never starts the Mac part, so it builds no new macOS release by itself. A verifier who may use `try-script.sh` does it, on the build server:

1. **Run the script on a Mac.** The arguments are the app's name, the version and the build number of the Xcode the release needs:
   ```bash
   $TRY mac gocoin 1.12.3 17F42 < gocoin_build.sh
   ```
   With exit code 0, the `/tmp/ios-try.*` folder named on the first line holds:
   - `files/`: what the Mac built. Each file has the SHA-256 that the Mac's log gives for it.
   - `mac-job.log`: the whole log of the Mac job.
   - `MAC_BUILD.json`: the run's address, the workflow's commit, the runner, the Xcode build and the SHA-256 of the script, the log and every file.
2. **Copy the folder to a place of your own** before anyone runs `$TRY clean`. GitHub deletes its copy of the files after 14 days and the log after 90, so keep the log and the files with the result.
3. **Run the same script in a container**, with that folder. How it takes the folder is in the script's own help.
4. **Publish by hand**, with platform `macos` and never `desktop`: ABS takes up the scripts of `desktop` verifications for every new version, and has no Mac to run them on.

The notes of the result say which part was built on a GitHub-hosted Mac, outside our container, and link the run. That part rests on GitHub's machine and its Xcode; nobody can rebuild it in a container.

The runner is written in `workflow/mac.yml` and is not an input. GitHub offers the same image on paid runners, and nobody who can start a run may choose one.

## Day to day

- Every result is posted in the channel of the regression alerts, first line `📱 [ios]` (`IOS_BUZZ_RESULTS`). A build without a result names the step it stopped at and the Mac run; the reason is in the ABS log and the recording.
- A build that ended in `error` is not tried again with the same script. Remove its row ("Retry a build the ABS already attempted" in the main README) or publish a newer script.
- To build a version that already has a verification again (say, with a fixed script), put it on `DEBUG_APP_IDS.forceRebuild` ("What happens in a cycle").
- A GitHub outage (an HTTP 5xx answer, a timeout, a reset connection, a name that does not resolve) is retried later, like a package-server outage. A single failed question about the run's state is not an outage: only ten in a row end the job.
- A run that GitHub found no Mac for is retried later in the same way. GitHub gives up after about 15 minutes: the run is a failure, and its job is cancelled without a runner or a step.
- A store copy made with an Xcode that the runner image no longer has cannot be rebuilt: the run fails in the step `Xcode`, which is no verdict. GitHub replaces old Xcode patch versions, so old store copies go first.
- An iOS job holds one of the queue's slots while it waits for the Mac, up to `IOS_BUILD_TIMEOUT_MINUTES`. A cycle ends only when the queue is empty, so until then ABS takes up no new verification of any platform, as with any other long build.
- Results from before `IOS_PUBLISH_VERIFICATIONS` was turned on are not published afterwards: their rows say the version is done. Remove a row to have that version built again and published.
- "Handed to the WS Bot for publishing" in a Buzz message means the result is recorded and went to the publishing step; when that step fails, the message says so and the ABS log has the reason.
- ipatool's login expires now and then; the store watch then logs an auth error and `ipatool auth login` has to be repeated by hand.

## Asset catalogs

Two builds never write an `Assets.car` with the same bytes. The comparer compares what Xcode's `assetutil --info` lists of the two instead: a header, and each rendition (an image at one scale, a colour, a vector) with its attributes and a digest of its pixels. The build server has no Xcode, so ABS runs the comparer with `catalog-reader/xcrun` first on its PATH: a stand-in that answers `xcrun assetutil --info <file>` by reading the catalog itself. The comparer is unchanged.

- assetutil's `SHA1Digest` is the SHA-256 of a rendition's bytes as stored in the catalog, and `SizeOnDisk` their length. The reader gives the same two values. Nothing is decoded: neither tool compares pixels, only the stored bytes. Checked against assetutil's listings of Gem Wallet 2.114.106 (Xcode 27B52): all 768 renditions of its two catalogs, the same digests.
- The other fields are the reader's own (the attributes of the catalog's key format, the asset and file names, the pixel size), not assetutil's names for them. Both apps go through the same reader, so only the comparison has to agree, not the wording.
- Xcode packs small images into sheets (`ZZZZPackedAsset-…`) and does not always pack them the same way. Such a sheet then has another digest, and the comparer calls it `DIFFERENT IMAGES`, as it would with assetutil: neither can tell the same images in another place from other images.
- A catalog the reader cannot read (not a catalog, cut short, a newer layout) is not compared: `inconclusive`, with a note that says so, never `reproducible`.

## Entitlements

Entitlements are the powers an app is granted: which keychain groups and app groups it shares with other apps, which websites open it, push, iCloud, NFC and so on. They are in the code signature, which the comparer leaves out, so a match of every file says nothing about them. The rebuild is unsigned and has none; what it has is the source's entitlements file, which its build script leaves next to the app and the workflow packs into `Entitlements/` of `unsigned.ipa`, outside the app.

`entitlements.py` reads the entitlements from the signature of every app, extension and XPC service of the store copy, and the files of the rebuild; `entitlements.mjs` compares them, bundle by bundle:

- In the source's file, `$(AppIdentifierPrefix)` and `$(TeamIdentifierPrefix)` become the store copy's team followed by a dot, `$(DEVELOPMENT_TEAM)` the team, `$(PRODUCT_BUNDLE_IDENTIFIER)` the bundle's id. Any other variable makes the result `inconclusive`.
- Every entitlement of the store copy must be in the source's file with the same value (an array in the same order). Two values may change on the way to the store: `aps-environment` from `development` to `production`, and `com.apple.developer.icloud-container-environment` from `Development` to `Production`.
- Apple's signing adds four keys of its own. They pass only with the values it gives them: `application-identifier` (team and bundle id), `com.apple.developer.team-identifier`, `get-task-allow` false, `beta-reports-active` true.
- Anything else the store copy is granted is `not_reproducible`, with `Differing entitlements:` in the notes.
- An entitlement only the source declares is no power the store copy has: it passes, and is listed as `Entitlements only in the source:`. Gem's file, for one, also declares macOS-only keys.
- A bundle with entitlements but no file for it, a file that is no property list, a store copy whose signature cannot be read: `inconclusive`, listed as `Entitlements not compared:`.

The recording shows both sides in full. The notes' lines that name entitlements stay out of the Buzz message, like file names.

The source's file is whatever the build script leaves, and the store copy's entitlements are readable by anyone who has it: a script could write those instead of the project's file. The check is only as good as the review of the script, which must take the file from the release's source, as `CODE_SIGN_ENTITLEMENTS` names it.

Only the XML form of the signed entitlements is read; a signature that has them in DER form only (the form iOS goes by) is not compared. Apple's signing writes both.

Not checked against a real App Store copy yet: which keys Apple's signing adds or rewrites comes from Apple's documentation and from Xcode's behaviour, and may need another entry after the first real results.

## Limits

- **The comparer** is Gem Wallet's `compare.py` (GPL-3.0) at a commit of a pull request that Gem closed without merging on 2026-12-14 (`IOS_COMPARER` in `config.mjs`); GitHub still serves the commit. It is not copied into this repository: ABS downloads it once, checks every file's SHA-256 and refuses any change. It runs as the ABS user on a file that comes from the Mac build.
- **ABS is stricter than the comparer** in three places, because the rebuilt app comes from a script and must not be able to talk its way to a result:
  - The comparer lets a file differ when its name ends like a signing file's (`…embedded.mobileprovision`, `…_CodeSignature/CodeResources`) or sits in a folder named `SC_Info`. ABS accepts that only where such files belong: at the top of the app or of a bundle inside it, and in `SC_Info` only files the rebuild does not have. Anything else the comparer skipped makes the result `inconclusive`, with the file named.
  - The comparer does not compare code that both apps mark as encrypted. No build marks its code so; ABS checks the rebuilt app itself and reports such a file as `not_reproducible`.
  - ABS reads the comparer's report line by line, and a file name with a line break could write lines of its own. ABS refuses both apps before comparing when a name is not plain, and takes no result from a report whose lines do not add up to its own count.
- **No result for some apps.** The comparer refuses an app with a symbolic link inside, and ABS refuses one with a file name that is not plain. Both end as `error`, not as a verdict.
- **The signature is not verified.** The comparison trusts the page hashes in the store copy's signature; that the copy is Apple's rests on ABS downloading it itself.
- **Not covered by a match:** the rest of the signature (entitlements are compared on their own, see "Entitlements"), and whatever an IPA holds outside the app.
- **The passphrase** is passed to ipatool on its command line (it has no other way), so other users of the build server can see it while a download runs. It only unlocks ipatool's session file in the service user's home.
- **Other apps' build scripts can read the new secrets.** Every app outside `BUILD_USER_APP_IDS` builds as the service user, so its script can read the GitHub token, the passphrase and ipatool's Apple session, like ABS's other files. Use an Apple account made for this and nothing else.
- **The workflows run whatever script they are given.** The jobs have no secret and a token without permissions, and scripts come only from approved verifiers. Whoever holds ABS's token can run code on the runners the workflows list, in the organization's name, and can cancel or re-run its runs; the token reaches nothing outside that repository's Actions.
- **Text in a Buzz message** comes from ABS's own words, the validated version fields of the store copy and a GitHub run address of the builds repository. File names stay in the recording.

## Files

| File | Does |
| --- | --- |
| `config.mjs` | The flags and every setting |
| `ios.mjs` | The iOS part of a cycle: which apps, store watch, queueing, what happens with a result |
| `store-watch.mjs`, `store-watch/` | Runs the store watch and reads the store copies it leaves |
| `verify.mjs` | The driver a job runs: Mac build, download, comparison, result |
| `mac.mjs` | Builds the Mac part of a desktop release and fetches its files; ABS never runs it |
| `try-script.sh` | Lets a verifier try a script, or build a Mac part, through sudo, with checked arguments |
| `github-actions.mjs` | The GitHub API calls: start a run, follow it, fetch its log and artifact |
| `catalog-reader/xcrun` | Reads asset catalogs for the comparer, in place of Xcode's `assetutil` |
| `comparer.mjs` | Fetches the pinned comparer, runs it and reads its report |
| `entitlements.py`, `entitlements.mjs` | Read the entitlements of both apps and compare them |
| `workflow/build.yml` | The workflow of the builds repository |
| `workflow/mac.yml` | Its second workflow, for the Mac parts of desktop releases |
| `examples/` | An example build script |
| `test/` | Tests; `npm test` runs them with the others |

The rest of ABS knows about iOS in three places: `index.mjs` calls `runIosCycle`, `verifications.mjs` lets a job name what it launches and what happens with its result (`prepareLaunch`, `publishResult`) and skips assets of platform `iphone`, and `inconclusive` is a result that is recorded and never published.

## Tests

`npm test` covers everything here against stand-ins: a local server in place of GitHub's API, synthetic apps built by `test/fixtures/make_ipas.py` (an "encrypted" executable with a signature that carries pre-encryption hashes), a stand-in for ipatool. `IOS_NETWORK_TESTS=1 npm test` also downloads the pinned comparer and runs the driver with it on those apps.

Not covered by any test, because it needs the real thing: a run of the workflows on GitHub, a real build on a Mac, and a real App Store copy.
