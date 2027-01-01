# Steps shared by the reproducible-build scripts

The build scripts the Automated Build Server runs are single `build.sh` files
attached to a verification event, capped at 48 KB and mostly at that cap. A
step every script needs therefore lives here once, and a script fetches it by
commit and checks its hash before running it.

## ws-depcheck: dependency check of the checkout

`ws-depcheck.sh` looks at the source a build script is about to compile and
answers, in the build recording and in `COMPARISON_RESULTS.yaml`:

- which lockfiles the release ships, and which manifests have none beside them
  (an unlocked `build.gradle` or `package.json` means the build resolves
  versions at build time, which a reproducible build should not),
- how many packages each lockfile pins and how many of them have a known
  advisory on OSV.dev, by severity, with the worst ten listed,
- whether the scan ran at all (`status: ok | no-lockfiles | scanner-failed`),
  so a missing block and a failed scan never look alike,
- for every package the scan found, whether its version can be tied to a
  commit of its source repository (`identity:`, see below).

The scan is [osv-scanner](https://google.github.io/osv-scanner/), pulled by
digest, run in a container with the checkout mounted read-only and no
capabilities: it parses lockfiles and asks api.osv.dev, nothing of the
checkout runs. One checkout takes a few seconds; the first run also pulls the
image (~340 MB).

The step never changes the verdict and exits 0 whatever the scan found: the
build script's own exit code and `verdict` stay what the comparison decided.
The ABS reads only `script_version`, `verdict` and `notes` from the YAML and
publishes them; the `dependencies:` block travels in the recording and in the
YAML for whoever reads the build directory until the ABS learns to forward it.

### Calling it from a build script

Right after the checkout is at the release ref and before the build container
starts (the step needs the lockfiles, not the build output):

```bash
# Dependency check (scripts/rb/ws-depcheck.sh at a fixed commit, hash-checked). Never changes the verdict.
DEPCHECK_REV=<commit>; DEPCHECK_SHA=<sha256 of scripts/rb/ws-depcheck.sh at that commit>
if curl -fsSL --max-time 60 -o "${workspace}/ws-depcheck.sh" \
     "https://gitlab.com/walletscrutiny/walletScrutinyCom/-/raw/${DEPCHECK_REV}/scripts/rb/ws-depcheck.sh" \
   && echo "${DEPCHECK_SHA}  ${workspace}/ws-depcheck.sh" | sha256sum -c --quiet -; then
  WS_DEPCHECK_REV="$DEPCHECK_REV" bash "${workspace}/ws-depcheck.sh" --src "$SRC" --out "${workspace}/dependency-check" --yaml "${SCRIPT_DIR}/COMPARISON_RESULTS.yaml" || true
else
  echo "[WARN] dependency check skipped: could not fetch ws-depcheck.sh ${DEPCHECK_REV} with the expected hash"
fi
```

Eight lines, which fits the size cap. The `--yaml` call must come after the
script wrote its `COMPARISON_RESULTS.yaml`, or the block is appended to a file
the script then overwrites; scripts that write the YAML last (the usual
`generate_yaml` at the end) should run the step without `--yaml` and append
`${workspace}/dependency-check/dependency-check.yaml` inside `generate_yaml`.

Print the current hash with `sha256sum scripts/rb/ws-depcheck.sh` and the
commit with `git log -1 --format=%H -- scripts/rb/ws-depcheck.sh`.

### Identity: can the version be tied to a commit?

Rung one of the dependency ladder (identity, provenance, reproduced). For each
package osv-scanner found, `external/source_analysis/identity-scan-cli.mjs`
asks the registry which repository the package comes from and lists that
repository's tags with `git ls-remote`. Host-side, Node 18+ and git, nothing
of the checkout or of any package runs. Keeper v2.6.3 (1,907 packages) takes
about two to three minutes.

| status | meaning |
|---|---|
| `tag-found` | a tag of the repository reads as this version |
| `commit-named` | no tag, but the npm publish names its commit (`gitHead`) |
| `no-tag` | the repository has no tag for this version: unverified |
| `no-repo` | the registry names no repository: unverified |
| `repo-unreachable` | the named repository is gone or private: unverified |
| `range` | the lockfile holds a range, not a version: the build does not pin |
| `unsupported` | no resolver for the ecosystem yet (RubyGems, Go, CocoaPods) |

`npm_provenance` counts npm versions with a sigstore build attestation. A tag
says the version was cut from that repository; it does not say the published
artifact equals that source. That is the next rung.

The step takes the three files from the same commit as itself
(`WS_DEPCHECK_REV`), checked against the hashes in `IDENTITY_FILES`; run from
a checkout of this repository it uses the files beside it. Without Node, or
without `WS_DEPCHECK_REV` outside a checkout, the block says `status:
skipped` with the reason.

### The APK: is the declared code what ships?

`--apk <file>` adds the level-1 check of docs/dependency-check.md ("Checking
the shipped app"): `external/source_analysis/apk-scan-cli.mjs` (fetched by
commit and hash-checked with the identity files) downloads every Maven
package the scanner found and compares it with the APK: which are in it,
whether each `lib/<abi>/*.so` is the same code as the published package's
(the loaded bytes, so the build's symbol stripping does not count), and what
in the APK no package declares. Build scripts pass the official APK they
already downloaded. Nothing of the APK or of any package runs. The `apk:`
block in the YAML carries the counts and the native libraries that differ or
that nobody declares.

It compares with the scanner's package list, which is what the lockfiles
say; where a project's lockfiles cover only part of the build (Green's
`verification-metadata.xml` gives the scanner 539 Maven packages, the
analyser's own Gradle resolution 1,200), more of the APK shows up as
undeclared than the wallet page reports. Blockstream Green 5.7.0 end to end,
3½ minutes: `libgreen_gdk_java.so` is declared by no package
(`gdk/fetch_android_binaries.sh` downloads it).

### Running it by hand

```bash
git clone --depth 1 --branch v2.6.3 https://github.com/KeeperCommunity/bitcoin-keeper /tmp/keeper
scripts/rb/ws-depcheck.sh --src /tmp/keeper --out /tmp/keeper-depcheck
```

Output of that run (2026-10-16, osv-scanner 2.7.0):

```
  lockfiles (5): android/Gemfile.lock Gemfile.lock ios/Gemfile.lock ios/Podfile.lock yarn.lock
  manifests without a lockfile (2): android/app/build.gradle android/build.gradle

  lockfile                                 packages vulnerable advisories
  android/Gemfile.lock                           90          7          9
  Gemfile.lock                                  117          9         19
  ios/Gemfile.lock                              101          1          1
  ios/Podfile.lock                                -          -          -  not scanned (unsupported lockfile)
  yarn.lock                                    1711         52        209
  advisories by severity: malicious 0, critical 3, high 131, moderate 91, low 13, unknown 0
  worst findings:
    critical   9.2  GHSA-w7jw-789q-3m8p    shell-quote@1.8.3 (npm, yarn.lock)
    critical   9.2  GHSA-xv26-6w52-cph6    websocket-driver@0.7.4 (npm, yarn.lock)
    critical   9.1  GHSA-v62p-rq8g-8h59    pbkdf2@3.0.8 (npm, yarn.lock)
  status: ok
```

Files in `--out`: `osv-scanner.json` (the full scanner output, every package
and advisory), `dependency-check.json` and `dependency-check.yaml` (the
summary), `lockfiles.txt`, `unlocked-manifests.txt`, `osv-scanner.log`.

### What it does not know

- A lockfile does not say what ships. `yarn.lock` pins the test and lint
  tooling next to the app's code, and a `Gemfile.lock` is usually fastlane.
  Read the per-lockfile rows with that in mind; the source analysis service
  (`external/source_analysis`) keeps the dev flag per package where the
  lockfile records it.
- osv-scanner reads no `Podfile.lock`, `Package.resolved` or
  `verification-metadata.xml`; those show as `scanned: false`. A gradle
  project without `gradle.lockfile` contributes no packages at all, which is
  exactly the `unlocked_manifests` case.
- An advisory is a snapshot of OSV.dev at scan time, and its severity is the
  CVSS score OSV reports (critical ≥ 9, high ≥ 7, moderate ≥ 4, low > 0;
  `MAL-` identifiers are malicious packages whatever the score).

### Environment

| variable | default | |
|---|---|---|
| `WS_DEPCHECK_CTR` | `docker` if on PATH, else `podman` | container CLI |
| `WS_DEPCHECK_IMAGE` | `ghcr.io/google/osv-scanner@sha256:4f3b…` (v2.7.0) | scanner image, keep it digest-pinned |
| `WS_DEPCHECK_TIMEOUT` | 600 | seconds for the scan |
| `WS_DEPCHECK_SCANNER` | unset | command used instead of the container (tests) |
| `WS_DEPCHECK_REV` | unset | commit the identity check is fetched at |
| `WS_DEPCHECK_IDENTITY` | 1 | 0 skips the identity check |
| `WS_DEPCHECK_IDENTITY_TIMEOUT` | 900 | seconds for the identity check |
| `WS_DEPCHECK_IDENTITY_CMD` | unset | command used instead of the identity check (tests) |

Tests: `test/unit/rb-depcheck.test.mjs` (inventory, YAML block, failure path,
against a fake scanner).

## ws-buildlock: the exact versions the build used

`ws-depcheck.sh` reads what the checkout declares, before the build.
`ws-buildlock.sh` runs after the build and writes `build-lock.json`: what the
build actually fetched. For a verified build that is the most relevant list to
check (Leo, 2026-10-26), and for a project without lockfiles it is the only one.

- **gradle:** every artifact in the module cache
  (`caches/modules-2/files-2.1/<group>/<artifact>/<version>/<sha1>/<file>`),
  with its sha256. The directory name is the file's sha1 without its leading
  zeros; the row has all 40 characters (from 0.5.1, issue 1063; older files
  have the short form).
- **npm** (0.4.0 and later, issue 1045): one row per JavaScript package,
  with name, version, what it was resolved from, its integrity hash, and
  `from`, the file of the checkout the row was read from:

  | Tool | Rows from |
  |---|---|
  | npm | `node_modules/.package-lock.json`, what npm installed |
  | Yarn 2 or newer | `node_modules/.yarn-state.yml`, what yarn installed; hashes from `yarn.lock` |
  | pnpm | `node_modules/.pnpm/lock.yaml`, without what `node_modules/.modules.yaml` lists as `skipped` |
  | Yarn 1 | `yarn.lock` as the build left it |
  | bun | `bun.lock` as the build left it |

  A package that comes from two sources under one name and version, such as a
  fork beside the registry's package, has one row per source (from 0.5.2,
  issue 1073; in older files only pnpm and bun packages have both). npm
  names no source for some packages, such as those shipped inside another one:
  they have a row with an empty `resolved`, unless the registry's package of
  that name and version is listed too. "The registry" here means only
  `registry.npmjs.org` and `registry.yarnpkg.com`: with a company registry or
  a mirror, such a package has two rows, one of them with an empty `resolved`.
  Yarn 1 and bun keep no record of what they installed, so their rows come
  from the lockfile. Such a list can name more than was installed: packages
  for other platforms and developer tools. The same goes for Yarn 2+ in
  Plug'n'Play mode and for pnpm when `node_modules` is gone: the rows then
  come from `yarn.lock` or `pnpm-lock.yaml`. A script that deletes
  `node_modules` before `ws-buildlock.sh` runs gets those rows only.
  Lockfiles inside `node_modules` are the packages' own and are skipped,
  and so are those inside `.pnpm-store`, pnpm's store when it lies in the
  checkout.
- **pub** (rows from 0.5.0, issue 992): one row per Dart package in every
  `pubspec.lock` of the checkout, as `pub get` left it: version, and its
  sha256 or, for a package from git, its commit. The packages that come with
  the Flutter SDK have neither and say `sdk`. Path packages are the
  repository's own code and get no row. A build also downloads packages that no
  `pubspec.lock` of the checkout names, such as those of the tools it runs
  (cargokit gets its own without a lockfile). They come from the folder
  `--pub-cache` names, with the sha256 pub keeps in `hosted-hashes/`, and
  their `from` starts with `pub-cache/`. A package from git that no
  `pubspec.lock` names is listed under its repository's name, with a warning.
- **cargo** (rows from 0.5.0, issue 992): one row per Rust package cargo
  downloaded, from the folders `--cargo-home` names: each `.crate` file
  (`registry/cache/`) with its sha256, and the git checkouts
  (`git/checkouts/`) with their commit. A checkout doesn't say which of its
  packages the build uses, so those names come from the `Cargo.lock` files:
  the checkout's own, and those inside the Dart packages in `--pub-cache`. A
  git checkout that no `Cargo.lock` names is listed under its repository's
  name, with a warning. A `.crate` whose sha256 is not the one `Cargo.lock`
  gives is reported with a warning. Without `--cargo-home` there are no rows.
- The lockfiles themselves are copied under `lockfiles/`: `pubspec.lock`,
  `Cargo.lock` and the files the npm rows come from. A `pubspec.lock` inside
  `--pub-cache` is a package's own and is skipped.
- **committed:** every compiled file the checkout carries in git (`.so`,
  `.a`, `.jar`, `.aar`, `.dll`, ...), with its sha256. No lockfile lists
  those, and leaving something out of a lockfile must not hide it (Leo,
  2026-10-26). Needs `--src` to be a git checkout.

The download folders have to belong to this build alone, or the list includes other
builds' artifacts. Most build scripts throw the container away with its cache,
so mount a fresh directory as `GRADLE_USER_HOME` and pass it in:

```bash
mkdir -p "${workspace}/gradle-home"
docker run ... -v "${workspace}/gradle-home:/gradle-home" -e GRADLE_USER_HOME=/gradle-home ...
# after the build, fetched and hash-checked like ws-depcheck.sh:
bash "${workspace}/ws-buildlock.sh" --out "${workspace}/build-lock" --gradle-home "${workspace}/gradle-home" --src "$SRC" \
  --app-id "$appId" --version "$version" --platform android || true
```

A Flutter build adds `--pub-cache` and `--cargo-home` (`PUB_CACHE`, by default
`~/.pub-cache`, and `CARGO_HOME`, by default `~/.cargo`). They can be large, so
rather than copying them out, run the script inside the build container after
the build and copy out its `--out` folder. It needs only bash, awk, git and
coreutils, and it reads files only.

`--app-id`, `--version` and `--platform` say which build the file belongs to:
pass them exactly as the verification will carry them (its `i`, `version` and
`platform` tags). A flag left out leaves its field `null` and prints a
warning: the dependency checker won't use such a file, and the form will
refuse it.

The commit comes from `--commit <sha>` when given, or else from the HEAD of
`--src`. A script that clones the source inside the container has no checkout
on the host, so it passes the commit it built (BitBanana's writes it to
`commit.txt`: `--commit "$(cat commit.txt)"`). It must be the full 40-hex
commit: a tag name or a short sha warns and leaves `commit` null. If it
differs from the HEAD of `--src`, the script warns and keeps `--commit`. The
commit is optional; the checker doesn't need it. An old `build-lock.json`
in `--out` is removed before anything else, so a run that fails can't leave
the previous build's file behind.

**Uploading it.** At the end of the run the script prints the file to upload
(it lands in the recording too):

```
=== Upload this file with the verification ===
  file:     /home/me/wsTest/build-lock/build-lock.json
  sha256:   <64 hex: the file's sha256>
  app:      app.michaelwuensch.bitbanana
  version:  1.1.1
  platform: android
  commit:   <40 hex: --commit, or git rev-parse HEAD of --src>
Keep the name build-lock.json when uploading it.
```

1. Take that exact file: the path printed, not an older copy from a download folder.
2. In the verification form, drop it in the box that starts "For larger files,
   drag & drop them here", together with the asciicast. Not in the scripts box.
3. The form knows the file by its content and saves it as `build-lock.json`,
   whatever it is called on your disk; the sha256 in the published event must
   be the one printed.

The form checks the file before it publishes and refuses it with one of these
messages:

- "This build-lock.json belongs to another build: it says <field> <value in
  the file>, this verification says <value in the form>." (the app, version
  or platform differs)
- "This build-lock.json doesn't say which build it belongs to. Run
  ws-buildlock.sh 0.3.0 or later with --app-id, --version and --platform, and
  upload the new file." (schema 1, or a field is `null`)
- "Only one build-lock.json can go with a verification. Remove the other
  one." (a second file)
- "The script of this verification runs ws-buildlock.sh, but no
  build-lock.json is attached. Drop the build-lock.json it printed in the box
  that starts "For larger files"." (an uploaded or reused script calls
  ws-buildlock.sh; not asked when the status is Failed to Build from Source,
  or for a draft)


Like ws-depcheck, it never changes the verdict and exits 0. With `--yaml` it
appends a `build_lock:` block (status `ok` or `empty`, the artifact count, the
lockfiles, the JavaScript, Dart and Rust package counts, and the sha256 of `build-lock.json`). The ABS publishes the file
with its verification when the script writes it to `build-lock/build-lock.json`
under the workspace, as above. Not covered: CocoaPods and SwiftPM builds, and
anything a build downloads outside Gradle, npm, pub or cargo.

### The file: `build-lock.json`, schema 2

One JSON object. The first eight fields say what wrote the file and which
build it belongs to; `lockfiles` and `artifacts` are the list itself.

```json
{
  "schema": 2,
  "tool": "ws-buildlock",
  "version": "0.5.3",
  "appId": "com.example.wallet",
  "appVersion": "1.2.3",
  "platform": "android",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "generatedAt": "2026-11-10T06:00:00Z",
  "lockfiles": ["app/yarn.lock"],
  "jsLockfiles": [{"path": "app/yarn.lock", "sameAsCommitted": true}],
  "artifacts": [
    {"ecosystem": "gradle", "name": "androidx.core:core", "version": "1.13.1", "file": "core-1.13.1.aar", "sha1": "<40 hex>", "sha256": "<64 hex>"},
    {"ecosystem": "npm", "name": "is-odd", "version": "3.0.1", "resolved": "https://registry.yarnpkg.com/is-odd/-/is-odd-3.0.1.tgz#<sha1>", "integrity": "sha512-<base64>", "from": "app/yarn.lock"},
    {"ecosystem": "pub", "name": "http", "version": "1.2.0", "source": "hosted", "resolved": "https://pub.dev", "sha256": "<64 hex>", "from": "pubspec.lock"},
    {"ecosystem": "cargo", "name": "libc", "version": "0.2.180", "resolved": "registry+https://github.com/rust-lang/crates.io-index", "sha256": "<64 hex>"},
    {"ecosystem": "committed", "name": "gradle/wrapper/gradle-wrapper.jar", "sha256": "<64 hex>"}
  ]
}
```

| Field | Value |
|---|---|
| `schema` | `2`. Schema 1 files have no `appId`, `appVersion`, `platform` or `commit`. |
| `tool` | always `ws-buildlock`; how a file is recognised whatever its name |
| `version` | the version of `ws-buildlock.sh` that wrote the file, not the app's |
| `appId` | the app ID, as in the verification event's `i` tag |
| `appVersion` | the version, as in the event's `version` tag, exactly as written there |
| `platform` | as in the event's `platform` tag (`android`) |
| `commit` | the full commit hash of the checkout that was built (`git rev-parse HEAD`), or `null` when `--src` is not a git checkout |
| `generatedAt` | when the file was written, UTC |
| `lockfiles` | paths, relative to the checkout, of the lockfiles copied under `lockfiles/` next to the file; one that starts with `pub-cache/` comes from `--pub-cache`. Only their names are in the file. |
| `jsLockfiles` | 0.4.0 and later: per `yarn.lock`, `pnpm-lock.yaml` and `bun.lock`, its `path` and `sameAsCommitted`: `true` when the build left it as the checkout commits it, `false` when the build changed it, `null` when git does not know it (not committed, or no git checkout) |
| `artifacts` | one entry per file: every file the Gradle cache holds (`ecosystem` `gradle`: `name` is `group:artifact`, then `version`, `file`, the file's `sha1` and `sha256`), then one per JavaScript package (`ecosystem` `npm`: `name`, `version`, `resolved` as the file says it (a URL, a yarn berry locator, a git reference, or empty when the file names none, as pnpm and bun do for the npm registry), `integrity` (yarn berry: its checksum) and `from`), one per Dart package (`ecosystem` `pub`: `name`, `version`, `source` (`hosted`, `git` or `sdk`), `resolved` (the registry, or `git+<url>#<commit>`), `sha256` (empty for git and sdk) and `from`: the `pubspec.lock`, or the package's folder under `pub-cache/` when none names it), one per Rust package (`ecosystem` `cargo`: `name`, `version`, `resolved` as `Cargo.lock` writes its source, and `sha256`, empty for git), then every compiled file committed in the checkout (`ecosystem` `committed`: its path as `name`, and `sha256`) |

`appId`, `appVersion` and `platform` are `null` when the script did not pass
them; `ws-buildlock.sh` warns then, and the file cannot be tied to a build,
so the checker does not use it.

**Publishing.** The file is uploaded with the verification as an ordinary
output file, named exactly `build-lock.json`, and the signed event carries
`["output-file", "build-lock.json", <sha256>]`. The file lives on
files.nostr.info under its sha256.

**What the dependency checker does with it** (`external/source_analysis/plugins/build-lock.mjs`):

- Only files from the verifiers listed in `BUILD_LOCK_VERIFIERS`
  (`external/source_analysis/config.mjs`) are used, because any key can
  publish a "reproducible" verification. A file from another key is reported
  as "from a verifier not on the list", is not downloaded, and its entries are
  not used. To add a verifier, add the hex pubkey they sign verifications with
  to that list, with a comment naming them.
- It fetches the file by the sha256 in the tag and reads nothing whose hash
  does not match. A copy that matched is kept next to its database. A file
  the server does not have, refuses, or that is over 64 MB is reported, and
  the rest of the check goes on. A network error or a server error fails the
  release's check, which runs again on the next pass.
- It compares `appId`, `appVersion` and `platform` with the event's `i`,
  `version` and `platform` tags. A mismatch is reported as "belongs to
  another build", and its entries are not used.
- A schema 1 file, or one with any of the three fields `null`, is reported as
  "not tied to a build", and its entries are not used either.
- An output file named like `build-lock*.json` but not exactly
  `build-lock.json` (for example `build-lock (1).json`) is reported as
  "misnamed" and not downloaded.
- The `gradle` entries become ordinary dependency rows for the
  known-vulnerability check, and the checker shows both differences with
  Gradle's own resolution: modules the build downloaded that the resolution
  does not list, and resolved modules the build never downloaded. `commit` is
  shown, not matched: the event has no commit.
- The `npm` entries do the same with the release's own JavaScript lockfiles
  (test 7, read before the build): packages the build lists that no lockfile
  row has at that version and from that source (the registry, or the same git
  commit or URL) become rows for the known-vulnerability check, and
  the page names both differences. When a list was read from `yarn.lock`,
  `bun.lock` or `pnpm-lock.yaml`, the page says it may name more than was
  installed, and when `jsLockfiles` says the build changed a lockfile
  (`sameAsCommitted: false`), the page names it. Files from before 0.4.0
  have no `npm` entries.
- The `pub` and `cargo` entries do the same with the release's own
  `pubspec.lock` and `Cargo.lock` files. Packages from git are listed and
  counted, but the known-vulnerability check can't look them up. The `sdk`
  entries are left out. Files from before 0.5.0 have neither kind.
- Each platform is checked on its own. The rows' lockfile names the
  verification's platform (`build-lock.json (android)`), so they count on that
  platform's page only, never on another product built from the same
  repository. The differences compare with the resolved rows that page counts,
  and each page shows only its own platform's files and notices.
- A module counts only when the build downloaded a file with code: a
  `.jar`, `.aar`, `.klib`, or a program such as protoc's `.exe`. A module
  the build downloaded only `.pom` or `.module` files of (parent POMs, BOMs,
  versions Gradle read but did not pick) becomes no row; the page says how
  many such descriptions were not counted, and names a few.
- A module only the build downloaded is marked "build tool" when Gradle's
  resolution found the app's own modules: it is then not in the app, and
  build tools still count. Without that, its scope stays unknown.

## lib: the shared library

The library build scripts share lives in `lib/`, one file per version:
`ws-rb-<name>-X.Y.Z.sh`. A build script pins the version, the commit it was
merged in and its sha256, using the loader in `lib/ws-rb-loader.snippet.sh`.
The loader fetches that file from GitLab by commit and rejects it unless the
hash matches. There is no other source, and nothing to publish: a version
can be used once it is merged.

- A merged version never changes. Put a change in a new version.
- `WS_LIB_FILE=/path` runs offline from a local copy; the hash check still
  applies.
- No matching file, or a different version inside it: the run stops with no
  verdict and no YAML, exit 2.

### 1.1.0: Gradle in the build container

1.1.0 is 1.0.0 plus three functions for Gradle builds. Sourcing the library
has no side effects (no traps, engine check, files, output or network), so a
build container sources it too, from a read-only mount:

```bash
run_args=(); ws_lib_mount run_args   # -v <library>:/ws-rb/ws-rb-core.sh:ro -e WS_LIB_SHA256=...
cmd='set -euo pipefail
echo "$WS_LIB_SHA256  /ws-rb/ws-rb-core.sh" | sha256sum -c --quiet - || exit 91
. /ws-rb/ws-rb-core.sh
ws_run_gradle /out/gradle.log clean assembleRelease'
ws_ctr run "${run_args[@]}" ... "$IMAGE" bash -c "$cmd" || rc=$?
```

The container needs bash. The hash is checked again inside, because the
host's cache folder is writable. On the host, after a failure:

| Container exit | Meaning | Verdict |
| --- | --- | --- |
| 91 | the mounted library failed its hash check | no verdict |
| 90 | `tee` could not write the Gradle log | no verdict |
| Gradle's code | `ws_gradle_failure_kind /path/gradle.log` decides | see below |

`ws_gradle_failure_kind` prints `infra: <line>` (network, disk, memory,
SDK install; checked first), `source` (a compiler or resource diagnostic:
Kotlin `e:`, javac `error:`, AAPT, resource linking, script compilation) or
`unknown`. Only `source` is ftbfs; the other two are no verdict. A bare
"Execution failed for task" is `unknown`. `ws_run_gradle` creates
`<log>.ok` when Gradle succeeds, so "Gradle passed but no APK" is still
the script's own check.

The loader keeps the verified file for the mount: it sets `WS_LIB_PATH`,
and a temporary copy (no cache folder) is removed on exit.
