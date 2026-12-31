# Scripts for Reproducible Verifications

If you plan on creating a script to reproduce a Bitcoin wallet and attach it to a verification inside WalletScrutiny, you need to follow these rules. That way, our Automated Build Server will be able to run the script automatically when a new binary of the wallet is registered by users using [our Android app](https://zapstore.dev/apps/naddr1qvzqqqr7pvpzpytvkhls05a4rnhh76mt0a28nvgqrdqpcr5z2k8wrg39qnra2p7fqqtxxmmd9emkzmrvv468xcmjw46xjmne9eshquqr8p5tv).

Users will also be able to download the script and run it on their own computer to perform the verification themselves.

If you plan on creating a script to reproduce a Bitcoin wallet, we recommend that you go to the [WalletScrutiny Discord](https://discord.gg/yCNdcSJw9k) and tell us about it so we can advise you with the process.

# Rules

1. Scripts must use `podman`, `docker`, or `nix` (with flakes enabled) to run the build process, so it is self-contained, repeatable, and reproducible. Thus, having podman, docker, or nix installed must be the only requirement. "sudo" is not allowed. The one exception is a program for macOS that only a Mac can build: see "Building the Mac part of a desktop release" in `external/build_server/ios/README.md`. Everything else in that release is still built in the container.
2. The script name must end with `build.sh`.
3. Build scripts must never need a smartphone connected to the computer.
4. At the end of the script execution, a file called `COMPARISON_RESULTS.yaml` must be generated with the result of the verification. See the `Results File` section below for details.
5. Build scripts for `hardware` or `desktop` wallet types must be able to handle multiple combinations of architectures and types for the same application. See the `Wallet files` section below for details on how to define the combinations.
6. The call parameters for the script must be the following:

* For `android`, `desktop` or `hardware` wallets when a binary file is provided by the user:
  - `--binary`: path to the binary file of the app to test (or directory containing the binary files)

* For `desktop` or `hardware` wallets, when a new version of the app is released (no binary file is provided by the user):
  - `--version`: version of the app (without the v prefix)
  - `--arch`: architecture we want to compile (x86_64-linux-gnu, arm64-apple-darwin, ...)
  - `--type`: type of the app (bitcoin, multi, ...)

7. Several combinations of architectures and types for the same application will be launched in parallel. The script must use different names for resources specific to each combination to avoid conflicts.
8. If the script needs to download assets from GitHub, like dependencies or other files, it can use the GitHub token that the Automated Build Server provides. An environment variable called `GITHUB_TOKEN` will be available to the script.
9. Ensure the script does not surpass 48,235 bytes so it fits in the content field of the file attachment event once base64 encoded.

# Shared library

Steps every script needs live once in the WalletScrutiny repository, in
`scripts/rb/lib/ws-rb-core-X.Y.Z.sh`. The top of that file lists its functions.
A script that uses it follows these rules:

1. Copy the loader block from `scripts/rb/lib/ws-rb-loader.snippet.sh` right after the
   script prints its own hash. Fill in the version, the last commit on master that
   changed that version's file, and the file's sha256:
   `git log -1 --format=%H -- scripts/rb/lib/ws-rb-core-X.Y.Z.sh` and
   `sha256sum scripts/rb/lib/ws-rb-core-X.Y.Z.sh`.
2. The library is fetched from GitLab only, by that commit, and its hash is checked.
   There is no other source. The loader keeps the fetched file in `~/.cache/ws-rb-lib/`
   (or `$XDG_CACHE_HOME/ws-rb-lib/`) and checks its hash again on every run.
   `WS_LIB_FILE=/path` runs from a local copy; the hash check still applies.
3. The loader first removes a `COMPARISON_RESULTS.yaml` left by an earlier run. If the
   library cannot be fetched, or its hash or version is wrong, the script stops with
   exit code 2 and writes no `COMPARISON_RESULTS.yaml`.
4. A merged version never changes. A fix is a new version file.
5. The 48,235-byte limit applies to the script and to each library file separately. The
   loader block (2 to 3 KB) counts toward the script, the library file does not.
6. When Gradle fails, `ws_gradle_failure_kind` reads the Gradle log and decides. Only a
   compiler or resource error gives `ftbfs`. Network, disk, memory, SDK-install and
   unknown failures give no verdict: the script calls `ws_no_verdict`, which exits
   with code 1 and writes no `COMPARISON_RESULTS.yaml`. `ws_run_gradle` is for builds
   that call `gradle` itself, not the project's `./gradlew`.
7. Scripts move to the library one at a time, at their next update. Scripts over the
   size limit go first.
8. A report about a run names both hashes: the script's and the library's, each with its
   version. The recording must show both too. The script prints its own hash, and the
   loader prints the library's in the line `Library: ws-rb-core X.Y.Z sha256: ...`.

The loader runs on the host and needs `curl` and `sha256sum` there.

# Results File

The results file should be named `COMPARISON_RESULTS.yaml` and be in the same directory as the script. It should be in YAML format and contain the following information:

```yaml
script_version: v0.8.0
verdict: reproducible
notes: |
  Uses the upstream build.sh script for reproducible builds.
  Expected differences (do not affect reproducibility verdict):
  - META-INF/*: Google Play signing files
  - stamp-cert-sha256: Certificate stamp from Google Play
```

- `script_version`: the version of the script
- `verdict`: the verdict of the verification
- `notes`: (optional) any note that could be useful to understand the verdict, or a description of the differences that were expected to be reproducible, but did not affect the reproducibility verdict
- `hashes`: (optional, for runs with `--version`) list of the SHA-256 hashes of the official binaries the build was compared against. With `--binary` the build server already knows the hash and ignores this field. Without it, a verification of a new release is published without a binary hash.

```yaml
verdict: reproducible
hashes:
  - 0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0
```

- `library`: (optional, for scripts that use the shared library) the version and the SHA-256 hash of the library file the script loaded. The build server ignores this field for now, and `ws_write_yaml` in `ws-rb-core` 1.0.0 and 1.1.0 does not write it yet.

```yaml
script_version: v0.8.0
verdict: reproducible
library:
  version: ws-rb-core-X.Y.Z
  sha256: 0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0
```

The build server publishes `notes` as plain text under the collapsed "Other information" section of the verification, one line per line of `notes`. Paths inside its build directory are shown relative to it, since nobody else can open them.

Possible values for `verdict`:
  - `reproducible`: Reproducible
  - `not_reproducible`: Not Reproducible
  - `ftbfs`: Failed to Build from Source

# Wallet files

In WalletScrutiny, wallet files contain the information about each wallet. You can find them in our [GitLab repository](https://gitlab.com/walletscrutiny/walletScrutinyCom), inside the directory corresponding to the wallet category (`_android`, `_iphone`, `_desktop`, `_hardware`, etc).

If you want your build script to be automatically run by the Automated Build Server when a binary appears on Nostr, you need to add the `builds` parameter to the wallet file. For `hardware` and `desktop` wallet types, you need to add the combinations of architectures and types that your script is able to test.

```yaml
builds:
  - arch: win64
    types:
      setup
      - "*.msi"
      portable
      - "*.portable.exe"
      standalone
      - "*.exe"
  - arch: x86_64-linux-gnu
    types:
      tarball:
      - "*-x86_64.tar.gz"
      deb:
      - "*_amd64.deb"
```

If the Automated Build Server is trying to reproduce a new version of the app, it will pass the `--version` parameter to the build script, and it will iterate through all the combinations of architectures and types defined in the `builds` array, passing the appropriate `--arch` and `--type` parameters to the build script.

If it's reproducing a binary file, it will pass the `--version` and `--binary` parameters to the build script. `binary` will be the path to the binary file provided by the user. If there are more than one binary, the directory containing the binary files will be passed. It will also pass the `--arch` and `--type` parameters corresponding to the binary file to the build script. For that to work correctly, you have to correctly add the file patterns to the `builds` array.
