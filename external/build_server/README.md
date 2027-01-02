# Build Server App

This Node.js application connects to Nostr to fetch verification scripts from wallets that have "reproducible" status and downloads them locally for execution if a new version of the wallet is found, or an asset has been registered by a user into our Asset Registry.

## What does it do?

1. Check for new versions of desktop and hardware apps
2. Gets all the wallet information from WS files, and the verifications information from Nostr (see `docs/verifications.md`)
3. For each wallet that has a new version, we filter the verifications to only include those with "reproducible" status and exclude "macos" platform (for now)
4. We check if the verification has attachment files ending with `build.sh`
5. The file gets downloaded from Nostr and executed with asciinema recording the execution
6. A new verification is created in Nostr with the result (reproducible or not) of the execution, and the asciinema recording file is attached to the verification

## Requirements
- Node.js >= 18.6.0
- asciinema
- docker.io and podman (for container-based verification scripts)
- Nix with flakes enabled (for Nix-native verification scripts; optional but required when a script uses `nix develop` or `nix build`)
- read:packages-only GitHub token for the apps in `GITHUB_TOKEN_APP_IDS` in `config/config.mjs`, whose builds download packages from GitHub Packages: a classic token with no scope but `read:packages`, on any account. Stored as the credential `build-server-gh-packages-token`; the service does not start without it:
  `sudo systemd-creds encrypt --name=build-server-gh-packages-token - /etc/credstore.encrypted/build-server-gh-packages-token` (paste the token, Enter, Ctrl-D)
- Public-only GitHub token for every other build script and for the desktop and hardware refresh, so their GitHub API calls are not limited to 60 an hour: a fine-grained token on a separate GitHub account, repository access "Public repositories (read-only)", no permissions. Stored as the credential `build-server-gh-public-token`:
  `echo -n 'github_pat_xxx' | sudo systemd-creds encrypt --name=build-server-gh-public-token - /etc/credstore.encrypted/build-server-gh-public-token`
- Nostr private key from the `WalletScrutiny Bot` account

## Usage

### Manual execution for development or debug

```bash
cd external/build_server
npm install
node index.mjs --wsBotNostrPrivateKey <nostr_private_key>
```

## Install and run as a systemd service

`npm run provision:build-server` sets up what "Server preparation", "Install the dependencies", "Install Nix" and "Build users" below describe (packages, Nix, users, groups, sudo rules, folders) and can be run again at any time; the deploy does the rest. The commands stay here to show what it does. The whole order for a new machine, with every other service that runs on the build server, is in the [repository README](../../README.md#rebuilding-the-build-server-from-scratch).

### Server preparation

- Create a new user for the application:
```bash
sudo adduser build-server
```

- Create the group for the application:
```bash
sudo addgroup build-server
```

- Add subgids and subuids to the build-server user:
```bash
sudo usermod --add-subgids 100000-165535 build-server
sudo usermod --add-subuids 100000-165535 build-server
```

- Enable linger for the build-server user. You'll have problems running containers if you don't do this:
```bash
sudo loginctl enable-linger build-server
```

- Create a new directory for the application:
```bash
sudo mkdir -p /opt/build-server/walletScrutinyCom
```

### Deploy from your machine

The ABS `WorkingDirectory` is `/opt/build-server/walletScrutinyCom/external/build_server` (`ExecStart=/usr/bin/node index.mjs`). Runtime imports `src/` and `scripts/` from the WalletScrutiny repo root, so each deploy copies the full project tree (excluding generated site assets, `images/`, `node_modules/`, and `.git`).

```bash
npm run deploy:build-server
```

Requires SSH to `build.walletscrutiny.com` as root (see `~/.ssh/config`).

### Install the application
- Copy the application to the server (or use `npm run deploy:build-server` above):
```bash
sudo cp -r walletScrutinyCom /opt/build-server/walletScrutinyCom
```

### Install the dependencies
```bash
sudo apt install asciinema docker.io podman nodejs npm -y
```

Note: if the version of nodejs is older than 22.22.2, you can use `nodesource` distribution to install a newer version with `curl -fsSL https://deb.nodesource.com/setup_22.x | bash -` and then `sudo apt install -y nodejs` or install it globally: `bash -c "sudo npm install --global npm@latest"`

### Install Nix (for Nix-native verification scripts)

Some verification scripts follow a vendor-documented Nix recipe instead of wrapping the build in a container. They run `nix develop` or `nix build` on the host, so Nix is installed there, multi-user and with flakes enabled. `npm run provision:build-server` does it (`install_nix` in `external/configs/build_server/provision.sh`: the pinned release's installer, `experimental-features = nix-command flakes` in `/etc/nix/nix.conf`).

Verify that the `build-server` user can use Nix:

```bash
sudo -u build-server nix --version
sudo -u build-server nix flake metadata nixpkgs
```

The provisioning links `nix` into `/usr/local/bin` because `sudo -u build-server` does not load `/etc/profile.d/nix.sh` (non-login shell). Without that link, `nix: command not found` is expected even when Nix is installed.

**Disk usage:** the `/nix/store` grows with each distinct build closure. Monitor free space; the first cold run of a Nix-based wallet can download several gigabytes. Parallel ABS jobs share the store safely (Nix handles locking).

**Garbage collection:** nothing collects the store on a schedule today. The deploy installs and enables `walletscrutiny-build-server-nix-gc.timer`, but the script its unit names is not in the repository, so the provisioning adds a drop-in that makes the unit do nothing. To free space by hand: `sudo nix-collect-garbage --delete-older-than 30d`.

- Install npm modules:
```bash
cd /opt/build-server/walletScrutinyCom/external/build_server
sudo npm install
```

- Create the build directory. Build users can enter it but not create, rename or replace anything in it:
```bash
sudo mkdir -p /opt/build-server-builds
sudo chown build-server:build-server /opt/build-server-builds
sudo chmod 2750 /opt/build-server-builds
```

### Build users

Build scripts do not run as `build-server`, which can read ABS's credentials and database, but as one of two users of their own (`FEATURE_BUILD_USERS` in `config/config.mjs`):

- `abs-token` for the apps in `GITHUB_TOKEN_APP_IDS`, the only scripts that get a private `GITHUB_TOKEN` (the read:packages-only one);
- `abs-runner` for every other app.

Only the apps in `BUILD_USER_APP_IDS` run as these users; every other app still runs as `build-server`. The users have no docker daemon, no `/dev/kvm` and no Windows VM key, so add an app only after a trial run of its newest script as its build user gave the verdict it gets today. List every app of `GITHUB_TOKEN_APP_IDS` before the first other app: a token app that is not listed builds as `build-server`, next to the listed plain builds, so ABS refuses to start with such a list.

Builds of only one of the two users run at a time, and that user is cleared before a build of the other one starts: a script that puts the token on a command line shows it to every account on the host. If clearing fails, the other user's builds keep waiting, and ABS retries every five minutes. A build that waits stays in the queue: it takes none of the three slots, its 6-hour limit starts only when it starts, and builds of other apps run meanwhile.

Each build folder belongs to the group of its user (`rwxrws---`), so a build cannot read or change the other user's builds. A build that runs as `build-server` itself gets a folder with `build-server`'s own group and no setgid: rootless Podman has no mapping for `abs-builds`, so a `chown` inside a container would fail on files that inherited it. The cast is recorded into `/var/lib/walletscrutiny-build-server/casts`, which only `build-server` can write, and ABS refuses to read a file from a build folder that is a link or not where it claims to be. When a user has no build running, ABS clears what its builds left behind: processes, user systemd units and Podman quadlets, cron and at jobs, and Podman containers. It also sets the user's home back to `0700`, because `adduser --system` creates it `0755`.

- Create the users, with subuids for rootless Podman and linger for their user systemd. Pick subuid ranges that are free in `/etc/subuid` and `/etc/subgid`:
```bash
sudo addgroup --system abs-builds
for user in abs-runner abs-token; do
  sudo adduser --system --group --home "/home/${user}" --shell /bin/bash "${user}"
  sudo usermod -aG abs-builds "${user}"
  sudo loginctl enable-linger "${user}"
done
sudo usermod --add-subuids 165536-231071 --add-subgids 165536-231071 abs-runner
sudo usermod --add-subuids 231072-296607 --add-subgids 231072-296607 abs-token
sudo chgrp abs-builds /opt/build-server-builds
sudo usermod -aG abs-runner,abs-token build-server
```
Restart the service afterwards: a running `build-server` process does not get new groups.

- Install the helper ABS runs as root to delete build folders. It must be root-owned and outside `/opt/build-server`, which `build-server` can write: a copy in there would let it, or anything running as it, become root. `npm run deploy:build-server` reinstalls it on every deploy.
```bash
sudo install -o root -g root -m 755 external/build_server/scripts/build-server-safe-rmdir.sh /usr/local/sbin/build-server-safe-rmdir.sh
```

- Add the sudo rules with `sudo visudo`, in place of any older safe-rmdir rule. Put the two users' uids into the third line (`id -u abs-runner`, `id -u abs-token`):
```
build-server ALL=(root) NOPASSWD: /usr/local/sbin/build-server-safe-rmdir.sh *
build-server ALL=(abs-runner,abs-token) NOPASSWD:SETENV: ALL
build-server ALL=(root) NOPASSWD: /usr/bin/systemctl restart user@<abs-runner uid>.service, /usr/bin/systemctl restart user@<abs-token uid>.service
Defaults>abs-runner,abs-token !log_allowed
```
The first deletes build folders whose files belong to container UIDs. The second starts builds as the two users and clears what they leave behind; `SETENV` lets ABS pass `GITHUB_TOKEN` through sudo, and grants nothing beyond what those two users can already do. The third restarts a build user's systemd after clearing it. The fourth keeps the token out of the system log: sudo logs every variable passed with `--preserve-env` with its value (`ENV=GITHUB_TOKEN=...` in `/var/log/auth.log` and the journal), and this line switches that log line off for commands run as the two build users. Commands run as root are still logged.

- Before adding an app to `BUILD_USER_APP_IDS`, run its newest script once as its build user with `scripts/trial-run.mjs` (usage at the top of the file). It starts the script the way ABS does, publishes nothing, compares the verdict with the one you expect, and refuses to run while sudo would log the token.

- Check the result as root with the step-4 script from the Reproducible-Builds channel, once per user (`R=abs-runner` and `R=abs-token`).

### Install the service

```bash
sudo cp external/build_server/config/walletscrutiny-build-server.service /etc/systemd/system/
sudo cp external/build_server/config/walletscrutiny-build-server-builds-cleanup.service /etc/systemd/system/
sudo cp external/build_server/config/walletscrutiny-build-server-builds-cleanup.timer /etc/systemd/system/
sudo cp external/build_server/config/walletscrutiny-build-server-nix-gc.service /etc/systemd/system/
sudo cp external/build_server/config/walletscrutiny-build-server-nix-gc.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now walletscrutiny-build-server.service
sudo systemctl enable --now walletscrutiny-build-server-builds-cleanup.timer
sudo systemctl enable --now walletscrutiny-build-server-nix-gc.timer
```

`npm run deploy:build-server` copies these units and enables the service.

## Build Server admin

### Start/stop the WS Build Server service

```bash
service walletscrutiny-build-server start
service walletscrutiny-build-server stop
```

### Check the service status

```bash
sudo systemctl status walletscrutiny-build-server.service
```

### Check the service logs

```bash
sudo journalctl -u walletscrutiny-build-server.service -f
```

### Retry a build the ABS already attempted

The ABS skips a build whose earlier attempt with the same build script is `queued` or `error` in its database. To have it tried again (for example after an ABS fix), list the app's rows and delete the one that blocks it; the next pass picks the build up again.

```bash
cd /opt/build-server/walletScrutinyCom/external/build_server
sudo -u build-server node scripts/verifications-db.mjs list com.example.wallet          # all versions
sudo -u build-server node scripts/verifications-db.mjs list com.example.wallet 1.2.3    # one version
sudo -u build-server node scripts/verifications-db.mjs delete 42                        # by row id
```

It uses the service's database (`/var/lib/walletscrutiny-build-server/verifications.db`) unless `--db <path>` or `BUILD_SERVER_DB_PATH` says otherwise. A newer build script (a new build script event) is tried without deleting anything, and a build that already has a published WS Bot verification is skipped whatever the database says.

### Which build script an asset gets

For a registered asset the ABS tries the build scripts attached to the app's verifications, newest first, at most 3 (`MAX_SCRIPTS_TO_TRY`). For Android it first reads the APK's signing certificate (v3, else v2 signing block; a few range requests to Blossom, no full download) and orders the scripts by the APK each one was verified on:

1. same signer as the asset, newest first;
2. signer unknown (that APK is not on Blossom, or is v1-only), newest first, after every same-signer script;
3. a different signer: dropped. When every script is dropped, the asset is skipped and Carol is alerted (see below).

So an F-Droid re-signed APK goes to a script verified on an F-Droid build, however old, and never to the script for the developer-signed APK. If the asset's own signer cannot be read, the order is recency only. After 3 failed Blossom lookups in a cycle, the rest of that cycle treats uncached signers as unknown, and an absent or unreadable APK is asked again after a day. A store build reaches its script only once one verification with that script covers an APK that is on Blossom; register that APK in the Asset Registry, or verify an asset that is already there.

When the newest script that fits a file gives no result (no verdict or an outage in every try, stopped at the time limit, or failed before it ran), the older scripts are tried, but their `ftbfs` is not published: older scripts often write it for any error, as Tangem's did for 6.13.1, whose source was not published yet. The attempt row becomes `error`, the next script is tried, and once none is left, Carol gets the `[no usable result]` alert with this reason. The other verdicts of an older script are published as usual, and so is an `ftbfs` of the newest script. A second upload of the newest script counts as the newest script.

For the apps in `NEWEST_SCRIPT_ONLY_APP_IDS` (config: OneKey Classic 1S, OneKey Pro, Specter Shield, Cosmostation, Stack Wallet Android, Coconut Wallet, Passport Core, P.CASH, Tangem, the LNbits hardware wallet and ShapeShift) only the script of the newest verification is tried. A script attached to several verifications still matches the signer of each of them, also when it was uploaded more than once: uploads with the same content count as one script. When that script is given up, no older script runs, nothing is published, and Carol gets the alert for the way it ended: `[no verdict]`, `[outage]` or `[no usable result]` (next sections). The older OneKey scripts judge a combined firmware file by its main firmware alone and could call it `reproducible`, although nobody outside OneKey can rebuild its thd89 part. The older Specter Shield script packs the bootloader into the upgrade file, which the official 1.10.5 file does not have, so it would call a matching file `not_reproducible`. The older Cosmostation script gave wrong `ftbfs` results for three versions, as its image lacks an Android SDK that they need. The older Stack Wallet script cannot build 2.7.5, as its Dart is too old, and would call it `ftbfs`. The older Coconut Wallet script guessed a package version by hand and gave wrong `ftbfs` results for 0.18.0 and 0.19.0. The older Passport Core script skips the 2048-byte header with the signatures, so it would call a file with a changed header `reproducible`, and it writes `ftbfs` for any failed download. The older P.CASH script gave a wrong `ftbfs` result for 2.6.271, as its image lacks an Android SDK that it needs. The older Tangem script writes `ftbfs` for any error, and did so for 6.13.1, whose source was not published yet. The older LNbits hardware wallet script compares the file of any board with a T-Display build. The older ShapeShift script writes `ftbfs` when Yarn wants to change the lockfile or an SDK package is missing. The relays sometimes leave out a script, and an older one must not pass for the newest then: scripts older than a verification with a file the relays did not return are left out for these apps. If none is left, the file waits, the ABS log says so, and the next round asks the relays again.

### Regression alerts to Buzz

With `FEATURE_REGRESSION_ALERTS` on (config; set to false to stop the alerts), a published verdict that regresses from the last result of the same kind of file, for a newer version, posts a message: `ftbfs` or `not_reproducible` after a `reproducible` one, and `ftbfs` after a `not_reproducible` one (the build stopped working, most often the script falling behind; `not_reproducible` again is not alerted, as those differences are usually upstream's). It goes to the Buzz Reproducible-Builds channel on `buzz.walletscrutiny.com`, tagging Carol (`REGRESSION_ALERT_*` in config). An Android asset skipped because every script was verified only on other signers posts a second kind of alert in the same way, and so does a build given up after package-server outages or after runs without a verdict, any other build for which no script gave a result ABS could publish, rounds skipped for hours on an incomplete relay answer, a finished result whose recording upload keeps failing, and an app with many file sets waiting (next sections). The first line says which kind it is, `[regression]`, `[skipped signer]`, `[outage]`, `[no verdict]`, `[no usable result]`, `[relay incomplete]`, `[upload failed]` or `[many waiting]`. Carol triages it, fixes or writes the script, and publishes the verdict with her own verifier key.

- Regressions are alerted only for apps in `REGRESSION_ALERT_APP_IDS`, skipped signers only for apps in `SKIPPED_SIGNER_ALERT_APP_IDS`; an empty list means every app, the default of both.
- A build user whose reset fails `BUILD_USER_STUCK_ALERT_AFTER` times in a row (3) is alerted once as `[build user stuck]`, with a follow-up once it is cleared again: until then no build of either build user starts. Each reset step is killed after `BUILD_USER_RESET_STEP_TIMEOUT_MINUTES` (10), so a hung step counts as a failed reset.
- One skipped-signer alert per app and signer, in the `skipped_signer_alerts` table: once one APK on that signer is verified, ABS picks the script up by itself.
- An app can have several files: boards, editions, file types. ABS works out the kind of a file from its name and the page's `builds` patterns, on Android only split APKs or a single APK (`file-kind.mjs`); for a release it found itself the build names the board and type. ABS compares the file with the highest earlier version of that kind. An `ftbfs` is passed over there, so a script that stays broken keeps alerting. When the kind or the earlier result is not clear (no matching pattern, types that share a pattern, an old version built later), it compares with the verification whose script was used, and the alert says that this can be another file of the app.
- One regression alert per app, version and file, recorded in the `regression_alerts` table of the service database. Each message lists every regression not delivered yet, with the file name, or the file's hash for a release ABS found itself; a failed post stays pending and is retried at the start of the next cycle.
- Signed with the WalletScrutiny Notification account, the same credential as the source analysis units (`source-analysis-alert-nsec`, loaded as `ALERT_NOSTR_NSEC_FILE`). That account must be a member of the channel.
- At start ABS publishes the account's profile (kind 0, `REGRESSION_ALERT_PROFILE`) on the same relay, so Buzz shows a name instead of a bare npub: only when the relay has none or its name or about differ, keeping the profile's other fields. A failure is logged and tried again at the next start.
- A post times out after `REGRESSION_ALERT_TIMEOUT_SECONDS`; any error is logged and never blocks or changes a verdict.

### Package-server outages

With `FEATURE_OUTAGE_RETRY` on (config), a run that hit an outage of a package server is not final. ABS reads the outage from the recording: the run ended without a verdict, or wrote `ftbfs`, and its output has an HTTP 500, 502, 503 or 504 answer, a timeout, a refused or reset connection, or a host name that did not resolve (the patterns are in `outage-retry.mjs`). No script reports an outage by itself.

- Such a run gets `endResult` `outage` in the service database and nothing is published, not even the `ftbfs`. The next scan that comes `OUTAGE_RETRY_HOURS` (6) or more after the run ended builds it again with the same script.
- After `OUTAGE_MAX_TRIES` (3) such runs in a row ABS gives up: the row becomes `error`, nothing is published, and Carol gets an `[outage]` alert, one per app and version (`outage_alerts` table). To build it once more, delete the `error` row as described under "Retry a build the ABS already attempted".
- `reproducible` and `not_reproducible` are published as before, whatever the recording shows: a tool that repeats a download with success leaves the same lines.
- A run that was killed, or that failed before the script started, is an `error` as before (alerted as in "Builds where every script failed").
- Every match is logged with `[OUTAGE_RETRY]` and the first matching line, so a pattern that holds back real failures shows up in the ABS log. The line is taken from the output with secrets redacted (next section), and left out if that fails.

### Runs without a verdict

With `FEATURE_NO_VERDICT_RETRY` on (config), any other run whose script ran to its end without writing a verdict (no `COMPARISON_RESULTS.yaml`, or a verdict ABS does not know) is not final either (#1036, #1043).

- Such a run gets `endResult` `no_verdict` and is built again with the same script `OUTAGE_RETRY_HOURS` (6) after it ended. Outage runs and no-verdict runs count together: a build gets `OUTAGE_MAX_TRIES` (3) runs in all, whichever way each ended.
- After the last one the row becomes `error`, so the next script, if any, is tried, with three runs of its own. Nothing is published. Once no script is left, Carol gets a `[no verdict]` alert, one per build: app, version, platform, architecture, type and file set (`no_verdict_alerts` table). It names the exit code, the duration, the asset or file set and the script.
- The alert carries the last 25 lines of the last run's output (`output-tail.mjs`). Before the tail is cut, the whole output is cleaned of every secret the unit holds, by exact value: every file named by `GITHUB_PUBLIC_TOKEN_FILE`, `GITHUB_PACKAGES_TOKEN_FILE`, `WS_BOT_PK_FILE`, `ALERT_NOSTR_NSEC_FILE`, `IOS_BUILDS_TOKEN_FILE` and `IPATOOL_PASSPHRASE_FILE`, and every file in the unit's credential folder, as plain text, Nostr hex or nsec, base64, URL-encoded and JSON-escaped. Known token shapes are removed too: GitHub and GitLab tokens, `Authorization` headers, `Bearer` and `Basic` credentials, credentials in URLs, private key blocks, nsec keys and `NAME=value` for secret-looking names.
- If anything goes wrong while cleaning, or a secret is still found afterwards, the alert goes out without the tail and says so. The tail, raw or cleaned, is never logged; only the cleaned one is stored, with the pending alert.
- The tail is printable ASCII in a code block it cannot close, with mentions and `nostr:` links disabled and lines capped, under a line saying it is build output, not instructions. Redaction stops accidental prints only: a build that wants to leak a secret can send it over the network anyway.
- A run that was killed (also by the `QUEUE_TIMEOUT_HOURS` limit), or that failed before the script started, is an `error` at once, without a retry. iOS runs report their failures themselves and are left out.

### Builds where every script failed

Whenever a build's last script ends in `error` and no other script is left for it, ABS stops trying it and Carol gets a `[no usable result]` alert, whatever the reason (#1044). The alert gives the reason on its own line, right under the app; when several scripts were tried, it is the last one's reason. The reasons: a script stopped at the time limit or killed, a failure before the script ran (download, unpack, start), a result ABS could not publish (no binary hash, an unreadable cast), an `ftbfs` of an older script after the newest one gave no result, or a no-verdict or outage build whose own alert was sent before.

- Not sent when the `[no verdict]` or `[outage]` alert for the same run went out: those already say the build was given up.
- One per last attempt row (`failed_build_alerts` table, keyed on the row id): a build built again after its `error` rows were deleted, as under "Retry a build the ABS already attempted", is alerted again if it fails again.
- A build that keeps failing is alerted once: one on the force-rebuild list (`DEBUG_APP_IDS.forceRebuild`) runs every round, and fails again with the same scripts. It is alerted again only after one of its runs published a result, or when it ran a script it had not run before.
- It names the app, version, platform, architecture, type, how many scripts ended in error, how the last one ended and the asset or file set, the last script and its row. How the last one ended is fixed text, never build output: the verdict it wrote, if ABS knows it, and why it was not published (`wrote ftbfs but no binary hash, so ABS could not publish it`, a recording too large to read), or the cause (time limit, killed, exit code without a verdict, failure before the script ran). The ABS log has the details. iOS runs are left out.
- Below that, in its own block, the alert carries the last 60 lines of the last script's output, at most 10000 characters (#1056). They are cleaned of secrets exactly as the `[no verdict]` tail is (previous section), under the same line saying it is build output, not instructions. If cleaning fails or a secret is still found, the alert goes out without the output and says so.
- No output is shown, and no reason for it given, when there is no recording to read: the script never started, or its recording is larger than 256 MB. A script stopped at the time limit shows its output up to the stop; it is still not tried again as a run without a verdict.
- One alert can name several builds. Their outputs share 30000 characters (`FAILED_BUILD_ALERT_TAIL_CHARS`), so the message stays within what Buzz accepts: each build keeps the end of its output, and with too many builds the alert says it left the output out.
- When the folder below is set up, the alert also gives the path of a copy of the whole output on the build server, cleaned the same way. If cleaning fails or a secret is still found, no copy is made and the alert says so. So does it when the folder is missing, open to every user, or the copy cannot be written. A build that fails again without a new alert gets no new copy. The `[no verdict]` alert gives the path of such a copy too, under its tail.

### Full output of a failed build

ABS writes the copy, for a `[no usable result]` or a `[no verdict]` alert, into the folder named by `ABS_FAILED_OUTPUT_DIR` (`failed-output.mjs`, #1056), never to Blossom. Without that setting no copies are made. Each copy is named after the app, version, attempt row and time (`<appId>_<version>_row<row>_<UTC time>.output.txt`) and is never overwritten. ABS deletes copies older than 30 days (`FAILED_OUTPUT_KEEP_DAYS`) at start and before writing a new one; it deletes no other files there.

Only a small group may read the copies. The unit sets `ABS_FAILED_OUTPUT_DIR=/srv/abs-failed-output`, and `scripts/deploy-build-server.sh` creates the `abs-output` group and that folder if they are missing: owned by ABS, mode 2750, so readable by the group and closed to everyone else. The setgid bit gives each copy the folder's group. Adding the people who may read the copies stays manual, as root:

```sh
# Never the build users abs-runner and abs-token. bob-rb runs third-party
# builds, so adding it lets those builds read the copies too.
usermod -aG abs-output <user>
```

ABS writes each copy with mode 0640 and refuses a folder that other users can read or write. A user added to the group reads the copies after logging in again.

### Rounds skipped on an incomplete relay answer

When the project relay's answer to the verifications or asset registrations is incomplete, ABS skips the round (GitLab #1037) and no build starts. Once the skipped rounds have lasted `RELAY_INCOMPLETE_ALERT_HOURS` (6, about six hourly rounds) with no complete round between, Carol gets one `[relay incomplete]` alert, and a follow-up at the next complete round. A failed send is tried again at the next skipped round. The start of the skipped rounds, their count and whether the alert went out are stored (`relay_incomplete_watch` table, #1053), so a restart neither starts the clock again nor loses the follow-up.

### A recording upload that keeps failing

When a build finishes, ABS uploads its recording (cast) to Blossom before it publishes the result. A failed upload is tried again after 1 and after 5 minutes (`CAST_UPLOAD_RETRY_WAITS_SECONDS`; a shutdown ends the waiting). If all three fail, the finished result is kept, not rebuilt (#1053): the attempt row becomes `upload_pending`, what publishing needs goes into the `pending_uploads` table, and every round tries one upload and the publish again from the build folder. A restart keeps it.

- Once its uploads have failed for `CAST_UPLOAD_ALERT_HOURS` (6), Carol gets one `[upload failed]` alert, and a follow-up when the result is published.
- A kept result that can no longer be published, because its build folder or recording is gone, becomes `error` and is alerted as `[no usable result]`.
- Deleting the `upload_pending` row drops the kept result; the next round builds it again.

### Many file sets of one app waiting

When one app has `MANY_WAITING_ALERT_LIMIT` (20) or more file sets waiting to be built, counted over all its versions, Carol gets one `[many waiting]` alert. It names the app, the number of sets per version and the keys that registered them. It is an alert only: nothing is held back, skipped or reordered.

- A set waits while it has no verification and none of its attempts ended: queued, interrupted, outage and no-verdict runs still wait; any other result, `error` included, does not.
- Once per app (`many_waiting_alerts` table), so a restart does not send it again. A round that finds the app below the limit arms it again.
- A failed send is tried again next round.
- The alert names at most ten versions and ten keys per app, most sets first; the others are summed up as "25 more keys (31)".

### The time limit

A script that runs longer than `QUEUE_TIMEOUT_HOURS` (6) is stopped with everything it started (`stop-build.mjs`, #1050). The job ends only after that, so the app's next script never starts next to a build that still runs.

- ABS kills the recorder and every process below it with SIGKILL. asciinema ignores SIGTERM and would go on recording.
- Containers are not child processes of the script, so ABS finds them by `WS_ABS_JOB`, a value it sets in the script's environment for each run. podman hands it on to conmon. For docker, `bin/docker` is put first on the script's PATH and adds the label `ws.abs.job` to `docker run` and `docker create`; a script that calls docker by its full path, puts an option before `run` (`docker --context x run`), or uses `docker compose`, escapes it.
- For a build user, the reset after the job, not the kill, ends the build. ABS runs its script through sudo, so ABS can kill only the recorder and its shell; sudo and the user's processes refuse the signal (EPERM, logged as "could not kill N process(es) of another user"). The reset kills all of them and removes the user's containers, and the gate starts no build of that user, nor of the other one, until the reset has succeeded.
- The row becomes `error`, and the next candidate script is tried as before. The limit hit itself is not retried, and never counts as a run without a verdict (`no_verdict`), whatever its output shows.
- The queue's own limit is twice as long, as a backstop for a job that hangs outside its script.

### iOS verifications

App Store apps are rebuilt on a GitHub-hosted Mac and compared on the build server; switched by `FEATURE_IOS`. Everything about it, setup included, is in [`ios/README.md`](ios/README.md).

## Technical notes

- The application connects to the same relays as WalletScrutiny.com and publishes the results to Nostr as `WalletScrutiny Bot`
- The application keeps running forever and loops: it scans the Asset Registry, drains the build queue and then sleeps `HOURS_BETWEEN_EXECUTIONS` (config) before the next cycle
- It also keeps a live subscription on the Asset Registry kinds; a new WalletScrutiny registration wakes the loop early (after `ASSET_WATCH_DEBOUNCE_SECONDS`), so a new version is normally picked up within a minute instead of at the next scheduled cycle. The subscription is self-healing (see below) but never load-bearing: the scheduled scan still runs
- Reconnecting to relays is done by the build server, not by nostr-tools: every query connects to the relays it needs, and `asset-watch.mjs` keeps one subscription per relay and opens it again when it closes, after a pause that grows with every failure in a row (`ASSET_WATCH_RETRY_SECONDS`). The library's `enableReconnect` stays off (`NOSTR_POOL_OPTIONS`): with nostr-tools 2.23.8 it ended the process on 2026-12-05, when a relay's handshake finished after a query's connect timeout and the library then sent on the connection it had given up (`SendingOnClosedConnection`, an unhandled rejection)
- `closed-connection-guard.mjs` is the net below that: should that error come up again, it is logged (`Ignored a nostr-tools send on a closed relay connection`) instead of ending the process, and the next watchdog check opens every subscription again. Any other unhandled rejection still ends the process. Both are tested against a local relay with the real library (`test/asset-watch.test.mjs`, `test/closed-connection-guard.test.mjs`); re-check them when the nostr-tools version changes (2.25.2 to 2.26.1 end the process in the same sequence with a stack overflow on Node's built-in WebSocket)
- **Platform filter**: Excludes automatically verifications for macOS for compatibility with Linux servers
