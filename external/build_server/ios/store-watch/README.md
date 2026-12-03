# ios-store-watch

Steps 1 and 2 of automated iOS verification: spot new App Store versions, then download the encrypted store copy without an iPhone.

ABS runs it every cycle when `FEATURE_IOS` is on (`../README.md`): it writes the list of apps that have an iOS build script to `.watched-apps.json` in the store folder and calls `run` with it. `apps.json` here is only the list for running the script by hand.

Needs Python 3 (stdlib only) and [ipatool](https://github.com/majd/ipatool) 2.8.1 or later. Runs on Linux.

## Install ipatool

- macOS: `brew install ipatool`
- Linux: download `ipatool-<version>-linux-amd64.tar.gz` from the [releases](https://github.com/majd/ipatool/releases), check it against its `.sha256sum`, and put `bin/ipatool-*` on your `PATH` as `ipatool` (or point `IPATOOL` at it).

## One-time login

```bash
ipatool auth login --email <apple id> --password '<password>' --keychain-passphrase '<passphrase>'
export IPATOOL_KEYCHAIN_PASSPHRASE='<passphrase>'
```

It asks for the 2FA code sent to the account's trusted device (or pass `--auth-code`). The passphrase is any secret you choose; on Linux it encrypts the stored session. On macOS the session goes into the system keychain and the passphrase is not needed. Re-run the login when downloads start failing with an auth error.

The password is never stored by this script, and never needed again after the login.

## Use

```bash
./ios_store_watch.py check                    # current store version per app in apps.json, "new" if not downloaded yet
./ios_store_watch.py run                      # check, then download every new version
./ios_store_watch.py download world.bitkey.app [--external-version-id ID]   # one app, latest or a given version
./ios_store_watch.py inspect some.ipa         # print the record for an IPA you already have
```

Downloads land in `store-copies/<bundle id>/<version>/` under the current folder, ignored by git (override with `--state` or `IOS_STORE_STATE`): the IPA and a `record.json` with the version and build, `DTXcodeBuild` (the Xcode the rebuild needs), SHA-256 of the IPA and executable, the encrypted range, and the CodeDirectories. `pre_encryption_hashes: true` means the signature carries the pre-encryption page hashes that a rebuild is compared against. `run` prints `NO PRE-ENCRYPTION HASHES` when it doesn't.

`run` exits 1 if a lookup or a download failed, so cron can alert on it; one app's failure does not stop the others. Older versions: `ipatool list-versions -b <bundle id>` gives the external version IDs.

`apps.json` lists the apps to watch, with the storefront to look them up in (some apps exist only in some countries).
