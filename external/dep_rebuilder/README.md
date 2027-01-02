# dep-rebuilder

Rebuilds the dependency versions that WalletScrutiny wallets ship, **most shared
first**, and stores whether the rebuilt package matches the one the registry
serves. Every build runs in a sandbox. It has a database of its own and does
not touch `source_analysis`'s.

Today: **npm**, with a generic build for packages that build in their own
directory and [recipes](#recipes) for repositories that build many packages at
once, **cargo** (crates.io), where every crate is packed again with
`cargo package` from the commit it names ([Crates](#crates)), and **pip**
(PyPI), where the wheel that runs anywhere, else the source archive, is built
again from the tag of the version ([PyPI](#pypi)), and **Maven artifacts**
(the export's `gradle` rows), where the jar or aar is built again with the
repository's own Gradle or Maven build from the tag of the version
([Maven and Gradle](#maven-and-gradle)).

## Run it

Start it as an **unprivileged user with rootless podman** (on the build server:
its own user, not `build-server`). It refuses to run as root (`DEP_REBUILDER_ALLOW_ROOT=1`
overrides, for tests).

```
npm install
node index.mjs sync            # read the published dependency export, count wallets per package version, ask Google
node index.mjs list --top 20   # what comes next
node index.mjs run --top 50    # rebuild the next 50; Ctrl-C stops after the current package
node index.mjs serve           # unattended: the same, forever (what the service runs)
node index.mjs status
node index.mjs site --publish   # write rebuilds.json for the website and copy it (the service does this by itself)
```

`run --recipe babel` builds the next commits that recipe covers (`--top N`
commits, `--retry` also what failed with the recipe as it is). `try` is for
writing a recipe, see [Recipes](#recipes).

`run` options: `--scope app|any` (default `app`: only versions that end up in a wallet's app, not build
tooling; `@types/*` count as build tooling, they are type declarations the compiler reads and no app runs), `--min-wallets N`, `--retry` (rebuild failures again), `--match TEXT` (only package names that contain it, e.g. `--retry --match stablelib`; `list` takes it too), `--ecosystem npm|cargo|pip|gradle` (only that one; without it all, in one queue; `list` takes it too), `--package name@version` (explicit, repeatable; a crate is `--package cargo:name@version`, a PyPI version `--package pip:name@version`, a Maven artifact `--package gradle:group:artifact@version`). In lists and logs a crate is written `cargo:name@version`, a PyPI version `pip:name@version`, a Maven artifact `gradle:group:artifact@version`, an npm package `name@version`.

The export gives a pip row no scope (a requirements file does not say what ends up in the app, and nobody has sorted them yet), so with `--scope app` a pip version counts for every wallet that lists it and that the export does not call build or tests (`candidates.mjs` `inApp`).

Order: wallets shipping that exact version, descending, then name and version.
Versions Google's OSS Rebuild already attests are never rebuilt (`sync` lists
Google's bucket per package). A version already tried is skipped unless `--retry`.

Environment: `DEP_REBUILDER_EXPORT` (export URL or directory, default the live
`api/source-analysis`), `DEP_REBUILDER_DATA` (database, logs, scratch; default
`./data`), `DEP_REBUILDER_MEMORY`, `_CPUS`, `_PIDS`, `_DISK_GB` (default 8),
`_PHASE_MIN` (default 20), `DEP_REBUILDER_CLI` (`podman`),
`DEP_REBUILDER_RECIPE_RELAYS` and `DEP_REBUILDER_RECIPE_AUTHORS` (the list's
file), see [Recipes over Nostr](#recipes-over-nostr). For Maven artifacts
`DEP_REBUILDER_GRADLE_IMAGE`, `DEP_REBUILDER_GRADLE_MEMORY` (default 12g),
`_CPUS` (4), `_DISK_GB` (20) and `_PHASE_MIN` (45), and for the cache of
Maven Central's files `DEP_REBUILDER_MAVEN_CACHE` (its directory, default
`maven-cache` in the data directory) and `DEP_REBUILDER_MAVEN_CACHE_GB` (20).

## Run it as a service

`node index.mjs serve` is the unattended mode: it syncs the dependency lists
and Google's coverage when the last sync is more than 24 hours old (a failed
sync is retried after 30 minutes), rebuilds the next version, most shared
first, one at a time, and sleeps an hour when nothing is left. Each result is
saved as soon as it exists, so a restart loses only the build in progress. A
version whose build could not be attempted (registry or network down) is set
aside until the next sync or restart instead of being retried in a loop.
`SIGTERM` finishes the current package first; containers left by a killed
earlier run are removed at start. A build that did not reproduce while the
service was being stopped is not recorded (a shutdown kills the container, which
is not the package failing); it is built again after the start.

A failure in a step that needs the network (the repository could not be listed,
clone, install) may be the network's and not the package's, so it gets one more
try, a day later at the earliest. A second failure stands, and so does any
failure of the build or the comparison; `run --retry` rebuilds those by hand.

### Where it runs

On the build server, as its own unprivileged user `dep-rebuilder` (not
`build-server`, which holds the bot keys and tokens), with rootless podman.

### Deploy

```
npm run deploy:dep-rebuilder      # from the repository root; BUILD_SERVER_HOST overrides the host
```

The script runs the tests, copies `external/dep_rebuilder` and
`external/source_analysis` (whose comparison code is reused) to
`/opt/dep-rebuilder`, creates the unprivileged user `dep-rebuilder` (home
`/var/lib/dep-rebuilder`: database, logs, container storage; subuid/subgid
ranges; lingering, which rootless podman needs), runs `npm ci`, builds the
image for Gradle and Maven builds when it is missing
([Maven and Gradle](#maven-and-gradle)), installs and enables
`walletscrutiny-dep-rebuilder.service` (`Restart=always`, starts on boot) and
restarts it. `RESTART=0` leaves a running service alone.

```
journalctl -u walletscrutiny-dep-rebuilder -f
sudo -u dep-rebuilder env DEP_REBUILDER_DATA=/var/lib/dep-rebuilder/data node /opt/dep-rebuilder/external/dep_rebuilder/index.mjs status
```

Tuning: edit the `Environment=` lines of the unit (limits, export URL). The
unit has no `NoNewPrivileges`: rootless podman needs the setuid
`newuidmap`/`newgidmap`.

### Publishing the results

The results reach the website as one file, `rebuilds.json`: the versions whose
rebuild was compared with the published file, each with its verdict, a one-line
note, date, source commit, toolchain and the number of wallets that ship it; no
logs and no paths. A version whose build did not get that far is not in it (see
[Result](#result)). It is copied the way the
source analysis publishes its export. With
`DEP_REBUILDER_PUBLISH_TARGET` set, `serve` copies it (`site-export.mjs`, the
rsync and brotli code of `source_analysis/publish.mjs`) at most every 30
minutes while there are new results, again when it runs out of work, and once at
start. A failed copy is logged and retried; it never stops the rebuilding.

The **source analysis** fetches that file from
`https://walletscrutiny.com/api/dep-rebuilder/rebuilds.json`
(`SOURCE_ANALYSIS_REBUILD_FEED`) in its regular pass and turns each row for a
package version that some analysed release ships into a "by us" claim; the
Dependencies panel and its export need no change. So a result is on the wallet
pages after the next pass of the source analysis (every 6 hours), not at once.

| variable | value |
|---|---|
| `DEP_REBUILDER_PUBLISH_TARGET` | rsync destination, `dep-rebuilder@walletscrutiny.com:/` |
| `DEP_REBUILDER_PUBLISH_SSH` | the ssh command rsync uses, for the key and `known_hosts` |

Setting it up, once (the same recipe as the source analysis, own user, key and
directory):

```bash
# On the build server: the key (the service user runs untrusted package builds,
# in containers that cannot see this file, so the key is restricted on the web host)
sudo mkdir -p /etc/walletscrutiny-dep-rebuilder
sudo ssh-keygen -t ed25519 -N '' -C dep-rebuilder-publish -f /etc/walletscrutiny-dep-rebuilder/publish_ed25519
# the directory too: the service user writes known_hosts into it below
sudo chown dep-rebuilder: /etc/walletscrutiny-dep-rebuilder /etc/walletscrutiny-dep-rebuilder/publish_ed25519
sudo cat /etc/walletscrutiny-dep-rebuilder/publish_ed25519.pub     # goes into authorized_keys below
sudo -u dep-rebuilder sh -c 'ssh-keyscan -t ed25519 walletscrutiny.com > /etc/walletscrutiny-dep-rebuilder/known_hosts'   # then check the fingerprint

# On the web host: a user that can write one directory and nothing else
sudo adduser --disabled-password --gecos '' dep-rebuilder
sudo mkdir -p /srv/dep-rebuilder && sudo chown dep-rebuilder: /srv/dep-rebuilder
sudo -u dep-rebuilder mkdir -p -m 700 ~dep-rebuilder/.ssh
echo 'command="rrsync /srv/dep-rebuilder",restrict ssh-ed25519 AAAA... dep-rebuilder-publish' \
  | sudo -u dep-rebuilder tee ~dep-rebuilder/.ssh/authorized_keys

# Back on the build server, the test: lists the (empty) directory without asking anything
sudo -u dep-rebuilder rsync --list-only -e 'ssh -i /etc/walletscrutiny-dep-rebuilder/publish_ed25519 -o UserKnownHostsFile=/etc/walletscrutiny-dep-rebuilder/known_hosts -o StrictHostKeyChecking=yes' dep-rebuilder@walletscrutiny.com:/
```

nginx serves `/srv/dep-rebuilder/` under `/api/dep-rebuilder/` (the `prod`,
`beta` and `old` files in `external/configs/webserver_nginx/` have the section;
reload nginx after installing them). The directory must not be inside the
site's webroot, which `deploy:prod` empties.

## The sandbox

One throwaway container per phase (`npm-sandbox.sh`, `sandbox.mjs`; for crates
see [Crates](#crates), for PyPI versions [PyPI](#pypi)):

| Phase | Network | What runs |
|---|---|---|
| clone | yes | `git clone` and checkout; no repository code |
| install | yes | the lockfile's dependencies with `--ignore-scripts`: no package's lifecycle script runs while the network is open. Without a lockfile, `npm install --before=<publish time>`: the dependencies as the publisher got them. pnpm in the version `packageManager` names, else the one that writes the lockfile's version; lockfile version 9 is written by pnpm 9 and 10, so when pnpm 9 refuses it over its settings (`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`), pnpm 10 installs. Yarn 3 and newer in the version `packageManager` names, with `--immutable --mode=skip-build`; without that field, or for Yarn 2, Yarn 1 as before |
| build | **none** | the package's own `prepare` / `prepublishOnly` (when that fails, as tests or lint do offline: `build`), then `npm pack --offline` |
| after-build | **none** | when that is not the published package, or is but the package's `build` script has not run: in a workspace the root's `build` (or `prepare`), then `npm run build` (again with `--openssl-legacy-provider` when old hashing code needs it), then `clean-publish` when the package uses it, then `npm pack --offline` again, and once more the way pnpm and lerna pack when they publish |

`--ignore-scripts` alone does not keep a repository's code from running during
install. These ways are closed (`npm-sandbox.sh`, "no_repo_code"), each found by
running it against the sandbox:

| What the repository commits | What it made the package manager do | Closed by |
|---|---|---|
| `.yarnrc` / `.yarnrc.yml` with `yarn-path` | yarn hands over to that script | `YARN_IGNORE_PATH=1` |
| `.pnpmfile.cjs` | pnpm loads its hooks | `--ignore-pnpmfile` |
| `.npmrc` with `git=` | npm calls that program for git dependencies | `npm_config_git` in the environment, which outranks `.npmrc` |
| `.npmrc` with `onload-script=` | npm 6 and older load that module at start | `npm_config_onload_script=false` |
| a dependency on a git repository | npm clones it and runs its `prepare` script, with or without `--ignore-scripts` (npm 6 and 10 both) | the package is not installed and fails (`manifest-check.js`) |
| a directory named `package.json` | Node loads its `index.js` when the manifest is `require`d | the manifest is read as data |
| Yarn 3 and newer: `preinstall` / `install` / `postinstall` in the repository's own `package.json` or a workspace member's | yarn runs them on install, also with `enableScripts: false`, which only covers other packages | `--mode=skip-build` |
| Yarn 3 and newer: `.yarnrc.yml` with `plugins` | yarn loads those files at start | for the install, `.yarnrc.yml` holds only the settings `manifest-check.js` knows (linker, hoisting, package extensions, registry, catalogs); the repository's file is put back for the build step |
| Yarn 4: `.yarnrc.yml` with `enableConstraintsChecks` | yarn runs `yarn.config.cjs` after the install | same: the setting is not on the list |
| Yarn 3 and newer: a git repository in `yarn.lock` | yarn clones it and packs it, which runs its `prepack` and `postinstall`, also with `--mode=skip-build` (3.8.7, 4.0.2) | the package is not installed and fails (`manifest-check.js` reads every `resolution:` line) |
| Yarn 3 and newer: an `exec:` dependency, also inside a `patch:` | yarn runs the script it names when it fetches | same |

What the registry says is the publisher's word and is checked before it is used:
the npm version must be a plain version (it goes into `npm install -g npm@…`),
the package directory a plain path, a commit a full commit id. The same for the
Yarn version in the repository's `packageManager` (it goes into
`npm install -g @yarnpkg/cli-dist@…`).

`manifest-check.js` reads the manifests (the package's, the repository's, every
member's in a workspace: dependencies, peer and optional ones, overrides and
resolutions) and the lockfiles before the install. A dependency passes only in a
form known to be a registry version or a path in the repository; a git URL in
any spelling, `user/repo`, a remote tarball or a form the check does not know is
named in the log and the package fails.
The check of a Yarn 3 `yarn.lock` reads lines, and relies on one thing it does
not do itself: `yarn install --immutable` stops at a lockfile that is not written
the way Yarn writes it, before it fetches anything (run against 3.0.0, 3.8.7,
4.0.2 and 4.14.1).

This list is what was found, not a proof that there is no other way. One gap is
known: without a lockfile, a registry package that itself depends on a git
repository is only discovered by npm during the install. So the rule for the
host stays the container's: nothing in it is worth stealing, and it cannot write
outside its work directory.

On the host, what a build leaves behind is treated as hostile too: only a regular
file is read as the tarball (not a link, pipe or device), up to 256 MB and 1 GB
unpacked, and of the log only the first and last 100 kB are ever read or kept.
Files a build made unreadable are still counted against the disk limit and
removed.

All phases: unprivileged user, all capabilities dropped, `no-new-privileges`,
read-only root file system, only the work and output directories mounted,
memory, process, CPU, disk (polled) and time limits; the container is removed
by name on timeout. Source: the git tag the identity check matches, else the
commit the registry names. The package's directory in the repository is the one
the registry names; that field is optional, so when the package of that name is
not there (in a monorepo the root is another package) the clone step looks it
up by name among the repository's `package.json` files, and the version fails
when there is none or more than one. Toolchain: the publisher's Node major and
npm version.

What this does not give: a build that needs its dependencies' install scripts
(native add-ons compiled at install, binaries downloaded by a postinstall) or a
git dependency fails, and is recorded as failed, not retried with a network. The
container boundary is rootless podman's; for a hard boundary run the whole
utility inside a VM.

### Crates

A crate is not compiled when it is published: `cargo publish` packs the files
of the repository as they are, writes a normalised `Cargo.toml` (the original
stays in the crate as `Cargo.toml.orig`), a `Cargo.lock`, and
`.cargo_vcs_info.json` with the commit it packed. Rebuilding a crate is
running that step again, on that commit (`cargo-sandbox.sh`,
`rebuild-cargo.mjs`):

| Phase | Network | What runs |
|---|---|---|
| clone | yes | git only: the commit of the crate's `.cargo_vcs_info.json` (for a crate without one, the tag of the version), as a shallow repository, with its submodules. The repository is the one crates.io names. |
| package | yes | the cargo of the day the crate was published, downloaded from `static.rust-lang.org` and checked against the hash of that release's manifest; then `cargo package --no-verify --package NAME` (only this crate: at the root of a workspace cargo would pack the other members too) |

Both steps have the network, and no code of the repository runs in either:

- `--no-verify` compiles nothing, so no build script and no proc macro runs,
  and the image (the one the npm builds clone with) has no Rust compiler.
  Newer cargo asks the compiler for its version when it chooses the
  dependency versions of `Cargo.lock`; `RUSTC` is a script of ours that
  answers `-vV` with the cargo's own version and fails on anything else.
- cargo is started from an empty directory with `--manifest-path`. It looks
  for `.cargo/config.toml` and `rust-toolchain.toml` from the directory it is
  started in, not from the manifest, so the repository's own settings (which
  can name a compiler, a wrapper, a linker, a credential provider) are not
  read. The script's own files are in `/work/dr`, made by the clone step
  before anything is checked out, and the checkout is never linked under a
  name the script uses.
- Tested with a repository that sets all of these to a program that leaves a
  marker, with a build script and a proc macro, in the real sandbox, the
  second pack (below) included: first on seven releases, and on 2026-12-18
  on every release from 1.31 to 1.100 (70 of them, each with and without a
  workspace of `resolver = "3"`), since a repository that pins its release
  chooses the cargo. No marker in any of the 140 runs. In the control, where
  cargo starts inside the checkout, every cargo from 1.32 on reports the
  repository's settings as read, and on 1.84 to 1.100 with `resolver = "3"`
  the repository's program runs (cargo puts it in front of the version
  question); as the rebuilder starts cargo, neither.
- What the host reads of the clone step's log (the commit, the crate's
  directory, the release a toolchain file pins) is printed by our script.
  git's own words about submodules stay out of the log, and a directory is
  only printed when its path is plain letters, digits and `. _ - @ /`: a
  repository chooses its file names, line breaks included. Of a toolchain
  file only a release number is printed (`1.81`), never its text.

A published crate without `.cargo_vcs_info.json` was packed where cargo saw no
git repository, and cargo then also leaves out every file whose name starts
with a dot. Such a crate is packed a second time with `.git` moved away, and
the closer of the two is judged; the note then ends ", packed outside git as
the published crate was".

Which cargo the publisher ran is recorded nowhere. Rust releases every six
weeks, so the publish day (from the crates.io API) gives the stable release of
that day; when that cargo does not pack the published crate, the releases two
after, two before, one after, one before and four before are tried (the beta
and nightly of a day are the next two releases). What differs between them is
how `Cargo.toml` is written, and that changes every few releases only. The
result's `toolchain` names the cargo that was judged. Nothing older than 1.31
(December 2018) is used.

A repository that pins its Rust release says more than the publish day does:
with `rust-toolchain.toml` (or the older `rust-toolchain`) naming `1.81` or
`1.81.0`, the publisher packed with that cargo, however old it was by then.
The clone step looks for the file in the crate's directory and the ones above
it, the closest first, as rustup does; the cargo of that release is then tried
before the others. A channel name (`stable`) or a nightly names no release and
changes nothing. (zcash_primitives 0.22.1, published when 1.88 was current,
is byte-identical with the pinned 1.81 and with none of the six cargos tried
from 1.84 to 1.90.)

`reproduced` for a crate: every file is byte-identical, apart from

- line endings (as for npm packages; the note says so), and
- `Cargo.lock` and `.cargo_vcs_info.json`, which cargo writes itself and no
  build of a dependant reads: cargo ignores the `Cargo.lock` of a dependency
  (it matters to `cargo install --locked` of the crate itself only). When the
  repository commits no `Cargo.lock`, the one in the crate holds the newest
  dependency versions of the publish day and cannot be had again. The note
  names the file that differs.
- a `Cargo.toml` that holds the same data (below).

`Cargo.toml.orig`, `build.rs` and every source file must be identical.
`Cargo.toml` is written by cargo when it packs, and each cargo writes it its
own way: the comment at the top, the layout of an array, the quotes around a
table name. So when the two files differ, both are read as TOML (`smol-toml`,
which refuses a key that is set twice) and compared as data: every table,
key and value, an integer never equal to a float. Two differences in the data
are let through, because neither changes what a dependant builds:

- the order of the entries of a target list (`[[bin]]`, `[[example]]`,
  `[[test]]`, `[[bench]]`). The nightly cargo of April and May 2024 listed
  the targets it found in the order the publisher's disk returned the files
  (sorted since rust-lang/cargo#13989), so no other machine packs that order
  again. A target is known by its name; the same entries in another order
  are the same targets.
- `package.resolver`, on one side only or `"1"`, `"2"`, `"3"` against
  another of them: cargo takes the resolver of the top-level package and
  ignores the one of a dependency (Cargo reference, "Resolver versions").

Anything else is a difference: a dependency, its version or features, a
feature, the build script, the library path, the edition, one target more. A
file that is no TOML, is not UTF-8, starts with a byte order mark or is larger
than 1 MB is not compared this way. Nor is a file with a multi-line string
(three quotes in a row anywhere in it): the comparison is only as good as the
parser agrees with cargo's, and that is where `smol-toml` 1.9.1 does not (a
closing `""""` after a line-ending backslash loses the quote that belongs
to the value, so two files that name different build scripts read the same).
None of the manifests that needed this comparison so far has such a string.
For the same reason line endings in `Cargo.toml` only count as line endings
when the file also reads the same as data: inside a string they are part of
a value. Only the crate's own `Cargo.toml` is compared this way; a
manifest deeper in the crate is a file like any other. The note says what was
found: "Cargo.toml holds the same data, written as another cargo writes it",
or "… the same data apart from resolver (ignored when the crate is a
dependency)". Such a result does not end the search: the other cargos are
still tried, and one that writes the very file is the one judged.

Both crates must be what cargo unpacks: one gzip member with nothing
after it (cargo reads the first member only) and plain files, no links;
anything else is `failed`, not compared. A crate that differs gets the note "Rebuilt tarball differs: …" and
with it the verdict `unknown-command`, like an npm package of the generic
build: the commit and the cargo version are the publisher's word and our guess.
`unsupported` with "Not on crates.io" for a git or path dependency.

Measured 2026-12-17 on the crate versions wallets ship that Google's OSS
Rebuild does not attest (479; 350 of them tried here, the rest is the
service's): 305 reproduced (105 of them the same file byte for byte), 8 are
not on crates.io, 37 are not reproduced:

- 9 name no commit and the repository has no tag for the version,
- 6 name a commit the repository does not have,
- 5 cannot be packed (a git dependency that is gone, a path dependency
  without a version),
- 2 have no repository that can be read,
- 8 differ in `Cargo.toml` only (written by a cargo that is none of those
  tried, or from files that were not the commit's),
- 2 were published by a cargo older than 1.31 (no `Cargo.toml.orig`),
- 5 hold other files than the commit (files never committed, a submodule
  whose files the publisher had and the commit does not name, or the reverse).

Measured 2026-12-18, after the service's first day: of 422 crates tried, 23
differed in `Cargo.toml` and no other file that is compared. Packed again here
with the two rules above, 20 are reproduced: 3 byte-identical with the cargo
their repository pins, 9 differ in `resolver` only, 6 in the order of a
target list, 2 only in how the file is written. 3 stay as they were: 2
published by a cargo older than 1.31, 1 that also lacks two files. Of 47
crates that were reproduced before, taken across every kind of note, 46 come
out with the same note and cargo, and 1 is now byte-identical with its pinned
cargo. The 5 crates that differ in other files differ as before. The crates
that differed before this rule are packed once more by the service
(`CARGO_REJUDGE` in `db.mjs`); until then their result stays.

### PyPI

A PyPI version is several files: wheels, which pip installs as they are, and a
source archive, which pip builds on the machine that installs it. Which file
is rebuilt (`chooseFile`):

- the wheel that runs anywhere (`…-none-any.whl`: Python files only, nothing
  compiled), when the version has one;
- else the source archive (`.tar.gz`, or the `.zip` old releases have). When
  the version also has wheels compiled per platform, the note ends with "the
  compiled wheels of this version were not rebuilt": only the source archive
  was compared. Compiled wheels are not rebuilt at all: each needs the
  compiler setup of its platform, and macOS and Windows wheels cannot be built
  on this machine;
- a version with compiled wheels only and no source archive is `unsupported`.

A PyPI file does not name the commit it was built from. The repository is the
one PyPI names, the commit the tag of the version (`pipTag`: the usual tag
names, then a tag that is the version written another way, as `2026.07.22`
for `2026.7.22`, when exactly one tag is). The build is the project's own
build backend (PEP 517), which is what `python -m build` and pip run
(`pip-sandbox.sh`, `rebuild-pip.mjs`):

| Phase | Network | What runs |
|---|---|---|
| clone | yes | git only: the tag, as a shallow repository under its name (a project that takes its version from git asks which tag it is on), with its submodules. Then `pip-prepare.py`, with the image's `python3 -I`, reads the build files as text and as data: where the project is (the directory whose `pyproject.toml`, `setup.cfg` or `setup.py` names it) and which build tools it asks for (`build-system.requires`; without one, setuptools and wheel, as pip assumes). |
| tools | yes | uv (the official download, checked against a hash in the script) installs the Python of the release day and, into a fresh environment, the build tools the project asks for. No code of the repository runs. |
| build | **none** | the project's build backend makes the source archive and, for a wheel, the wheel: once from that archive, as `python -m build` does, and once from the checkout. The closer one is judged. This is where the repository's code runs. Nothing runs after this step. |

What keeps the repository's code out of the two steps with a network:

- A build requirement is passed on to the installer only when it is a plain
  package of the index with versions and markers. `name @ address`, a path, an
  option (`-e`, `--index-url`, `-r`) or a second line stops the clone step
  ("a build requirement of the project is not a plain package of the index").
- uv installs ready-made wheels only (`--only-binary :all:`), so no
  `setup.py` of a build tool runs either; it reads no settings file
  (`UV_NO_CONFIG`) and is started from an empty directory, with PyPI as its
  only index.
- Once the tools are installed, nothing of them is started in the tools step
  (uv asks the Python for its version before it installs them): a build tool
  can bring a `.pth` file, which Python runs at every start.
- Tested 2026-12-18 with a repository whose code writes a marker file saying
  the step and whether it could reach pypi.org: in a plain project the marker
  is written in the build step only, and says "no network". With settings
  files for uv and pip, Python files named like standard modules, git hooks,
  filters and a submodule whose address is a program: the same, and uv did not
  take the repository's index. Seven requirement lines of the kinds above all
  stop the clone step. In the control, with the requirement check taken out,
  `-e /work/src/evilpkg` runs the repository's code in the tools step with a
  network, and `--index-url` changes the index: the check is what stops them.

Which tools: nothing uploaded after the published file was
(`--exclude-newer`, the file's upload time), and the Python that was the
newest on that day (3.8 at the oldest). A wheel says which tool wrote it
(`Generator: bdist_wheel (0.37.1)` in its `WHEEL` file): that tool is
installed at that version; when it cannot be had together with what the
project asks for, the tools step runs once more without it. The setuptools of
before 2019 has no build backend: a project that names none is then built by
its `setup.py`. The result's `toolchain` names the Python and the build tools
that were installed.

`reproduced` when every file is identical (the archive around them is not
compared: a wheel carries the time it was packed), or when files differ only
in their line endings, as for npm packages and crates; a wheel's `RECORD` may
then differ in the rows of those files and in no other, and only when it is
rows every reader finds alike (one `path,hash,size` per line, nothing quoted,
none of the characters Python takes for a line end: pip reads the file as CSV
and deletes on uninstall what its rows name). Anything else is
"Rebuilt tarball differs: …" with the verdict `unknown-command`: the tag, the
Python and the tool versions are our guess. That includes a difference in
`METADATA` alone, which a setuptools other than the publisher's writes in
another order: the file also lists the package's dependencies, so it is not
let through unread.

Both files must be archives every installer reads the same way. A wheel is a
zip, which says everything twice (a header before each file and a directory
at the end), and pip reads the directory while other installers read from the
front. `zipFiles` takes an archive only when both say the same: every file
once, the entries one after the other from the first byte to the directory,
no comment, no zip64 record (Python reads one that sits before the end record
whatever the end record says), no link, no second name in an extra field. (A
jar may have one comment: see "Maven and Gradle".) A
source archive is one gzip member of plain files under one top directory, as
a crate, with headers that Python's `tarfile` (what pip unpacks it with) reads
as `tgzFiles` does (`python: true`): every number field a plain octal number
(Python ends the archive without a word at one it cannot read), no bytes in
the place of a prefix in a header that has none (Python adds them to the name
in every format), names in UTF-8, nothing behind a long name in its block.
Anything else is `failed`, not compared. Checked against Python's `tarfile`:
of 72,000 archives made by changing the headers of archives Python wrote, the
reader took 14,475; Python read the same files in 14,464 of them and refused
the other 11 outright. The zip reader, checked against Python's `zipfile` (what pip reads)
and Info-ZIP `unzip`: of 37,764 archives made by changing bytes of real wheels
or put together entry by entry in odd ways, the reader took 2,652, and both
read every one of them the same. Two rules came from a first such run: an entry that
asks for a newer format than 4.5 (Python refuses the archive) and one marked
as a volume label (`unzip` skips it).

A note names up to three files that differ. The names are the publisher's, and
the verdict is read from the note, so a name is written without `;` and
without characters outside ASCII (`noteName`, for npm packages and crates
too): a file called `x; all explained: docs` cannot make its difference one
that does not count.

Measured 2026-12-18 on the 312 PyPI versions of the export that Google does
not attest, four builds at a time, 3,295 seconds of building in sum (11 s a
version):

| File compared | Versions | Reproduced | Differs | Build or tools failed | No tag | No repository | Not compared |
|---|---|---|---|---|---|---|---|
| wheel that runs anywhere | 149 | 48 | 53 | 20 | 17 | 11 | 0 |
| source archive, version also has compiled wheels | 141 | 39 | 34 | 32 | 14 | 10 | 12 |
| source archive, version has no wheel | 22 | 11 | 5 | 0 | 2 | 4 | 0 |
| all | 312 | 98 | 92 | 52 | 33 | 25 | 12 |

(Not compared: 11 versions with compiled wheels only, and one source archive
the reader refuses for a long file name outside ASCII.) A second run gave the
same result for every version. As a control, 40 versions that Google attests,
which the service does not queue: 38 reproduced; of the other two, one differs
in `METADATA` alone and one builds a compiled module where the published wheel
has none.

What is behind most of "differs" and "build failed", and not done yet:

- `METADATA` alone differs (7 versions): the order of its fields, which
  depends on the setuptools version, and that is not in the wheel.
- Files made at release time that the repository does not have: C files
  Cython wrote into a source archive, locale and time zone data, a list of
  parts with a time in it.
- A version number with the day of the build in it (`.dev20261218`).
- A build that asks for more tools once it runs (PEP 517's
  `get_requires_for_build_*`): there is no network then. The log names them
  ("the backend also asks for").
- A project with an optional compiled module: the build here compiles it, the
  published wheel that runs anywhere was made without.
- One package under two spellings (`PyYAML`, `pyyaml`) is two rows.
- File modes are not compared, and the line ending rule is for every file,
  not only for the text Python reads.

### Maven and Gradle

The export's `gradle` rows are Maven artifacts, `group:artifact`, from
whatever repository the app's build fetched them. `findArtifact` takes the
first of Maven Central, Google's Maven repository and JitPack that has the
version's POM (the order `sourceRepos.mjs` reads them in), and the file its
packaging names: an `aar`, else a `jar` (`bundle` and plugin packagings are
jars). A version that is only a POM, or packaged as anything else, is
`unsupported`. The repository's `.sha1` is checked, but not JitPack's: it can
be of an earlier build of the same version.

A Maven artifact does not name the commit it was built from. The repository
is the one the POM names (for a JitPack name, `com.github.<user>:<repo>` or
`com.github.<user>.<repo>:<module>`, that repository; a JitPack version that is a commit is that commit), the commit the
tag of the version, found as for PyPI (`gradleTag`). The build is the
repository's own: Gradle when it has a wrapper or Gradle build files, Maven
when it has a `pom.xml` at the top and the published file says Maven made it
or there is no Gradle (`gradle-sandbox.sh`, `rebuild-gradle.mjs`):

| Phase | Network | What runs |
|---|---|---|
| clone | yes | git only: the tag, with its submodules. Then `gradle-prepare.py`, with the image's `python3 -I`, reads the build files as text: which build, where it starts (the directory of `gradlew`), the Gradle the wrapper names, the JDK, and the credential variables the build scripts read. |
| tools | yes | the Gradle distribution the wrapper names, from services.gradle.org, checked against the wrapper's checksum or else the one Gradle publishes next to it. The repository's `gradle-wrapper.jar` never runs. No code of the repository runs. Maven comes with the image. |
| build | **only Maven repositories, through a proxy** | `publishToMavenLocal` (Maven: `install`), without signing, tests or documentation tasks. This is where the repository's code runs. |

Unlike npm, cargo and pip, the build cannot be split into a download with a
network and a build without: Gradle runs the build scripts to know what to
download, and a plugin can fetch more while the build runs. So the build step
runs on an internal network of its own (`podman network create --internal
--disable-dns`), whose only other host is a proxy (`gradle-proxy.js`, in a
container that is also on the default network). The build container has no
resolver at all (`--dns none`) and finds the proxy by an `/etc/hosts` line:
podman's resolver answers names of the world on an internal network too,
which would be a way out by DNS queries. The proxy opens a tunnel to port 443 of the
hosts in `ALLOWED_HOSTS` and nothing else: Maven Central, Google's
repository (also the Android SDK), the Gradle plugin portal, JitPack,
Sonatype's and JetBrains' repositories, and the Kotlin/Native compiler
download. No plain HTTP, no other port, no address written as a number, and
the TLS handshake in the tunnel has to name the same host (its server name):
many sites share the front ends of `dl.google.com` and `jitpack.io`, and that
name is what picks one. Google's front end still serves another of its own
sites when only the HTTP `Host` header inside the encrypted request names it
(tested 2026-12-19: `www.google.com` through `dl.google.com`; Cloudflare's
refuses that for `jitpack.io`). The proxy cannot see that header without
reading the requests (below). Every
JVM gets the proxy as a system property, everything else as `https_proxy`; a
host it refuses is listed in the log and at the end of a failure's note ("the
proxy refused …"). What the repository's code can still do with that network
is download from those hosts, which every Gradle build does anyway, and send
data to them in a request (JitPack builds what is asked of it, so a request
there reaches a repository its owner can see), and through Google's front end
to Google's other sites, Cloud Storage among them. A build that downloaded the
very artifact it was to make (it is in the Gradle cache or Maven's local
repository, as when a sample app in the repository uses the released
version) is `failed`: what it made proves nothing.

So a Gradle "reproduced" is weaker than an npm, cargo or pip one, whose build
step has no network: a build script written to fetch the published file and
hide it (packed differently, then unpacked into the output) would pass. It
would have to be in the public source at the tag, where it can be found. A
proxy that reads the requests could refuse the artifact's own path. For Maven
Central ours reads them now (the cache, next), but refusing that path is not
built, and the other hosts are tunnels it cannot read.

**The cache of Maven Central.** Every build starts with empty Gradle and Maven
caches, so each one downloads all its dependencies again, and Maven Central
blocks an address that downloads too much: HTTP 429, "Your ip has exceeded
rate limits", for every build on the host, the wallet builds included
(<https://central.sonatype.org/faq/429-error/>; about 90 builds of the
AndroidX fork in three hours did it on 2026-12-19). So the proxy answers
Maven Central (`CACHED_HOSTS`: `repo1.maven.org`, `repo.maven.apache.org`)
itself, from files it keeps in `maven-cache` in the data directory, and asks
Maven Central only for what it does not have:

- For these two hosts the proxy is the TLS server. When it starts it makes a
  key and a certificate (`openssl`, in its container): valid for these names
  only, three days, not a certificate authority, the key never leaves the
  proxy. The build step adds the certificate to a copy of the JDK trust store
  and of the system's certificate list, and points every JVM
  (`javax.net.ssl.trustStore` in `JAVA_TOOL_OPTIONS`) and curl at the copies.
  The build files and the addresses in them stay as they are. Every other
  host is a tunnel as before, with the certificate of that host.
- A file Maven Central gave once is kept and answered from then on (a released
  file never changes there), "not found" for a day, `maven-metadata.xml` and
  snapshots (found or not) for an hour. Other answers are passed on and not
  kept, nor is an answer without a length (a directory listing), a download
  that ended early or could not be written to the last byte, a request with a
  query, or anything but GET and HEAD (refused). A warm cache answers exactly
  as the first answer looked: status and length, no dates. A HEAD for a file
  that is not kept yet fetches the file as well: Gradle asks that way about a
  file it already has from another repository, in every build again.
- What one build can do is limited, whatever its code is, because the cache
  is outside the disk limit of its steps: it adds at most 8 GB and 200,000
  entries (past that it is answered and nothing is kept), asks Maven Central
  at most 20,000 times (past that the proxy answers 503 and the failure's note
  says so; the builds measured ask 1,200 to 2,200 times with an empty cache),
  over at most 16 connections at a time, and has at most four downloads going
  that nobody reads.
- What is kept came from Maven Central over TLS, checked as any download, and
  is filed under the host and the path it was asked for. The cache directory
  is mounted in the proxy's container only. A build can ask for a file; it
  cannot write one, and what it asks for under another path is kept under that
  other path.
- The directory is held under its size before each build: the files not read
  for the longest go first. The log of a build ends with how many requests the
  cache answered and how many Maven Central did.
- When Maven Central answers 429 all the same (to the proxy, or to the lookup
  of an artifact or of its repository), the build stops there, no result is
  kept for it unless it came out reproduced, and Gradle and Maven builds wait:
  an hour, and twice as long each time it happens again within two days, up
  to a day (`maven-cache/central-blocked.json`; delete it to try at once).
  `serve` builds the other ecosystems meanwhile, `run` and `try` say why they
  do not build.

Not cached: Google's repository, the plugin portal, JitPack and the rest (none
of them has refused us), and the three requests the host makes for the
artifact to compare with. A build that sets a trust store of its own for its
JVMs would not trust the proxy and fail on Maven Central; none of the builds
tried so far does.

Which JDK: the one the published file names (`Build-Jdk-Spec`, `Build-Jdk`,
`Created-By`), else `jitpack.yml`, `.travis.yml`, `.java-version`,
`.sdkmanrc`, `.tool-versions`, a `java-version` in a GitHub workflow (release
workflows first), the oldest JDK of a workflow's matrix, and last a guess from
the Gradle version. Never older than the class files of the published file
need. The image (`config/dep-rebuilder-jdk.Containerfile`) has JDK 8, 11, 17,
21 and 25 side by side, and Gradle toolchains are pointed at them. Then up to
five tries:

- a build that fails and asks for another JDK ("requires Java 17") gets
  that one, one whose JDK is too new for its Gradle the next older one;
- when class files come out different, the next JDK the workflows name, or
  the neighbours of a guess (javac and kotlinc write other bytecode on another
  JDK; `bitcoinj-core` is identical with 11, not with 17);
- a build without `publishToMavenLocal` gets `install` (the old `maven`
  plugin), one whose publication fails gets `assemble`.

Every jar and aar the build made (in the local Maven repository, `build/libs`,
`build/outputs/aar`, `target`) is compared, and the closest one is judged: by
its files, not its name (JitPack and some builds name them differently).
Build scripts that read credentials to publish get a dummy value for each
(`== env NAME` in the log).

`reproduced` when every file is identical (the zip around them is not
compared: jars carry the time they were packed; a jar inside an aar,
`classes.jar`, `lint.jar`, `libs/*.jar`, is compared by its files too), or
when files differ only in build metadata that is not in the code: manifest
attributes about the build (`Created-By`, `Built-By`, `Build-Jdk`,
`Bnd-LastModified` and the like; every other attribute is compared), and
Maven's copy of the POM in `META-INF/maven/`. The note says which. Line
endings in text files count as for the other ecosystems, never in class
files. Anything else is "Rebuilt tarball differs: …" with the verdict
`unknown-command`.

A publisher may sign a jar, as Bouncy Castle does. `jarsigner` puts the
signature in `META-INF/` (`.SF` with `.RSA`, `.DSA` or `.EC`) and a hash of
each file in the manifest. Our build has neither. Both are set aside, and the
note says so, when the published jar has them, ours does not, each file but
the manifest and the signature files has a hash, and every hash is right. One
wrong, missing or unknown hash and nothing is set aside: the jar differs.
Every other file and the rest of the manifest are compared as ever. Whether
the signature is valid, and who signed, is not checked.

Bouncy Castle also packs its jars again with `pack200 --repack`, which leaves
`PACK200` as the archive's comment. `zipFiles` takes exactly this comment,
only in a jar or aar. The repack also changes the class files, and nothing
here does that step yet: until then Bouncy Castle has no recipe.

The image is built on the build server and not pulled. The deploy script
builds it, as the service user, when it is missing (a few minutes, once per
image tag); if that fails the deploy goes on and says so at its end. By hand,
as the service user, in `external/dep_rebuilder`:

```
podman build -t localhost/dep-rebuilder-jdk:1 -f config/dep-rebuilder-jdk.Containerfile config
```

While the image is missing, `run` and `serve` say so and leave Maven
artifacts out (nothing is saved as failed for it); restart the service once
it is built.

Measured 2026-12-18 on 20 releases from public repositories that wallets
ship (picked at random from the ~1950 such versions of the export, Maven
Central and JitPack), on the build server, 11 s to 10 minutes a build:
13 reproduced (7 byte-identical, 6 with every file identical, one of them
apart from build metadata). Of the others:

- differs: `kmp-tor` `runtime-core` in one Kotlin/Native file that lists its
  symbols in another order (upstream); `Java-WebSocket` 1.5.2, whose tag
  still says `1.5.2-SNAPSHOT` in the OSGi manifest; `kotlin-bip39`'s
  Kotlin metadata jar; `moneta-bp`, built with JDK 7, which the image lacks;
- build failed: a JetBrains Space repository that no longer exists; a build
  script fetched from raw.githubusercontent.com, which the proxy refuses;
  Error Prone crashing on JDK 11 where the project's CI used 14.

Not in the sample, and not expected to work without recipes: AndroidX, the
JetBrains Compose fork and Kotlin itself (built in vendor monorepos, ~2000 of
the export's versions), and Google's closed-source artifacts. JetBrains Compose
and JetBrains' AndroidX libraries (`org.jetbrains.compose`,
`org.jetbrains.androidx` and their subgroups, `GRADLE_NOT_YET` in `db.mjs`)
are left out of this queue: they come from the same repository, and the one
Compose version tried took 7.5 minutes to fail. What Android apps list of them
is built by recipes instead ([Recipes for Gradle](#recipes-for-gradle)); the
rest waits for one. `--package` still builds one the generic way.


## Recipes

The generic build packs one package in its own directory. Many of the most
shared packages are not built that way: Babel builds 150 packages with one
`make` at the repository's root. A **recipe** writes down, once per source
repository, what its release build runs. One build of one commit then gives
every package the repository publishes from it, and each is compared with the
registry's file on its own.

A recipe is one JSON document in `recipes/` (`recipes/babel.json` is the first; `recipes/babel-node25.json` is the same build for the releases made on a newer Node):

| field | |
|---|---|
| `schema` | `1` |
| `id` | a short name; results are filed under it |
| `ecosystem` | `npm`, or `gradle` ([Recipes for Gradle](#recipes-for-gradle), which has fields of its own) |
| `repo` | the repository, a plain `https` URL |
| `packages` | the names it builds, `*` (at most two in a name) for any part of a name: `["@babel/*"]` |
| `except` | optional: names of `packages` it does not build, written the same way |
| `versions` | optional `min` and `below` (`{"min": "7.22.5", "below": "7.28.5"}`): the releases this build is right for. Another range of the same repository is another recipe. |
| `ref` | optional: the tag of a version, `{version}` and `{name}` filled in (`v{version}`). Without it, the tag the identity check finds. |
| `image` | optional: an official Node image (`node:20-bookworm`). Without it, the major of the Node the publisher used. |
| `fetch` | commands that get the dependencies, run at the repository's root **with the network** |
| `build` | commands that build, run at the root **without a network** |
| `pack` | the command that packs one package, run in its directory without a network; writes the tarball to `$OUT`. Without it, `npm pack`. |
| `notes` | for readers: where the release process runs these commands, what does not reproduce and why |

A field that is not in this list is an error. The first recipe (by file name)
that covers a package version takes it.

What a recipe cannot do: say where a package is (the clone step finds it by
name, before any code of the repository runs), say what the result is (the
comparison is the host's, with the rules under [Result](#result)), or reach
the network while it builds or packs.

| Phase | Network | What runs |
|---|---|---|
| clone | yes | `git clone` and checkout of the commit the tag points at; no repository code |
| fetch | yes | the recipe's `fetch` commands |
| build | **none** | the recipe's `build` commands, then `pack` once per package |

The fetch step is where a recipe is trusted with more than the generic build:
the repository's own package manager, its plugins and its configuration run
with the network open (Babel's `yarn install` runs the Yarn release the
repository commits). That is the recipe author's statement that this repository
needs it, so who may add a recipe decides what runs there. The container is the
same as for every other phase.

A fetch step could also download the very package the build is supposed to
make. After the steps with a network, the host looks for the published
tarballs in the work directory and fails the build when one is there, or when
something there cannot be read. That finds the plain case only. The other half of the answer is that recipes are public: the feed names
the recipe of every result (`recipe`, the id and a hash of what it runs), and
anyone can read what it fetched.

Versions the recipe covers are grouped by the commit their tag points at, and
the build that settles the most wallets runs first. In `serve`, recipe builds
come before single versions. A version stays with its result until someone
reproduces it or the recipe changes: a changed recipe is filed under another
hash, so what failed with the old one is built again. A failed clone or fetch
gets one more try a day later, as in the generic build. Results of the generic
build (`failed`, `unsupported`) never keep a recipe from trying. The other way
round, a recipe's failure keeps the generic build away only while that recipe is
in use: once it is changed, removed or its author off the list, a version no
recipe takes again goes back to the generic build.

A recipe covers versions by name, and some of those it cannot build: its
repository has no tag for the version, or no package of that name at the tag
(`@babel/*` also matches packages that live in other repositories). Those get
no result from the recipe. They are remembered (table `recipe_skips`), so they
are not planned again, and stay with the generic build.

### Recipes for Gradle

A Maven artifact whose POM names the wrong repository, or whose repository
publishes it with a task of its own, has a recipe with `"ecosystem": "gradle"`.
JetBrains Compose is the case it was made for: every POM names
`compose-multiplatform`, while all but four artifacts are built in
`compose-multiplatform-core`, JetBrains' fork of the AndroidX repository, one
Gradle project and one publication each.

Such a recipe changes three things of the [Maven and Gradle](#maven-and-gradle)
build and nothing else: where the source is, where in the checkout the build
starts, and what the build step runs. The steps, the container, the proxy and
its list of hosts, the limits and the comparison are the same.

| field | |
|---|---|
| `packages`, `except` | `group:artifact`, `*` for any part: `["org.jetbrains.compose.ui:*"]`, without `["*-desktop"]` |
| `ref` | the tag of a version, `{version}` filled in (`v{version}`). There is no identity check that finds a tag by a Maven name: without `ref`, only the versions of `refs` are built. |
| `refs` | optional: versions released under another tag, `"<name or pattern>@<version>": "<tag>"`. JetBrains' lifecycle 2.10.0 is `"org.jetbrains.androidx.lifecycle:*@2.10.0": "v1.10.3"`, the Compose release it came with. |
| `dir` | optional: the directory of the repository the Gradle build starts in (`components`). Its wrapper names the Gradle. |
| `build` | commands run in that directory, in the build step. No `fetch`, `pack` or `image`. |

The commands run with `bash -eu -o pipefail`, without input. They are told the
artifact and the tag in `GROUP`, `ARTIFACT`, `VERSION` and `REF`. `gradle` in
them is the Gradle the tools step downloaded and checked, with the arguments
every build here gets (no daemon, the init script that turns off signing, tests
and documentation, the local Maven repository the result is read from, only the
JDKs of the image); the recipe adds its tasks and properties. `JAVA_HOME` is the
JDK the clone step chose, and a recipe that knows better sets it to another of
the image (`export JAVA_HOME=/opt/jdk21`). The row's toolchain names the Java
the last `gradle` call ran on.

| Phase | Network | What runs |
|---|---|---|
| clone | yes | `git clone` of the recipe's `repo` at the tag; no repository code |
| tools | yes | the Gradle the wrapper in `dir` names, downloaded and checked; no repository code |
| build | **the proxy only** | the recipe's `build` commands |

A recipe is trusted with no more than the repository it names: its commands run
where that repository's build scripts run anyway, in the same container and
behind the same proxy, and never in a step with an open network. What it does
add is the choice of the repository, which the generic build takes from the POM.
So the feed names the recipe of every result, as for npm.

One build makes one artifact, and it runs once: no second JDK and no
`assemble` when it fails or differs, because the recipe is the statement of how
the publisher built it. A build whose commands fail is a failed build, whatever
it left behind: nothing of it is compared. A build of the Compose fork compiles
what the artifact depends on, three to eight minutes each on the build server.
Versions are still taken in the order of the commits that settle the most
wallets. A failed clone or Gradle download gets one more try a day later.
`versions` and the range check read a version by its first three numbers
(`1.10.1`, `2.9.0-beta01`), or its two when it has no third (`1.87` is read as
`1.87.0`); a version written another way is not covered. `min` and `below`
themselves are written with three. Tags that no rule makes from the version
(Bouncy Castle's `r1rv87`) are listed in `refs`.

**JetBrains Compose** (`recipes/jetbrains-compose-*.json`): three recipes for
what Android apps list of Compose 1.9 to 1.12 (`components` from 1.10). `components` builds the resources
and tooling-preview libraries from `compose-multiplatform`; `core` builds the
`org.jetbrains.compose` groups from the fork at the tag of their version;
`libraries` builds lifecycle, navigation, savedstate and material3, whose
versions are their own, from the tag of the Compose release that came with them
(`refs`, read from the changelog of `compose-multiplatform`; a version it does
not name has no tag and is not built). The fork's build changed with every
minor release (the publication names, the JDK), which the recipes' `notes`
spell out, so a release after 1.12 waits until someone has tried it and raised
`below`. Left out: the desktop artifacts (`*-desktop`, Skiko), hot reload
(another repository), and Compose 1.8 and older with the libraries of their
time. 1.9, and the tag `v1.10.0-alpha01` that material3 adaptive 1.2.0-alpha06
came with, need two things of the sandbox. Gradle finds their Compose compiler
(a development build) only in a repository listed after
`maven.pkg.jetbrains.space`, a host that no longer exists: the proxy answers
"not found" for the hosts on its list of hosts that are gone (`GONE_HOSTS`,
this one), as a repository without the file would, so Gradle goes on to the
next one, as it does without a proxy. (A host it merely cannot reach, or
whose name does not resolve just then, still gets a 502, which ends the
build.) And that next one, `redirector.kotlinlang.org`, is on the list, with
the CloudFront name it redirects to.

### Recipes over Nostr

A recipe does not have to be a file here. Whoever is in
`config/recipe-authors.json` (a name and a public key in hex each) can publish
one as a signed event, and the rebuilder runs it without a merge request:

```
DEP_RECIPE_NSEC=nsec1... node index.mjs publish my-recipe.json
node index.mjs recipes          # what is in use, and where each came from
```

The event is a code snippet (kind 1337, NIP-C0) with the tags `t=ws-dep-recipe`
and `c=walletscrutiny`; its content is the recipe. The rebuilder asks the relays
(`DEP_REBUILDER_RECIPE_RELAYS`, default `wss://relay.nostr.info/`) for such
events of the listed keys at start and then hourly, and takes one when its
signature verifies, its author is listed and its content is a valid recipe. The
relay is not trusted: it cannot make an event, and withholding one changes
nothing once it was seen. The newest event per recipe is kept in the database
(table `recipe_events`), so a relay that is down, has lost the event or serves
an older one leaves the recipe as it is. This needs Node 22 or later (its
`WebSocket`); on an older Node only the files of `recipes/` are used.

- The newest event per recipe `id` is the recipe. To change one, publish it
  again under the same `id`. A recipe cannot be deleted, only replaced: a
  deleted one is one a relay could bring back. One dated more than ten minutes
  ahead is not taken.
- A file in `recipes/` wins over an event with the same `id`, and files come
  first when two recipes cover a package.
- The feed names the event of every result (`recipeEvent`), so a reader can
  fetch exactly what was run and by whose key.

**What the list grants.** A listed key can make the build server run commands
of its choosing in the sandbox, in the fetch step with the network open (a
Gradle recipe's: in the build step, behind the proxy). That
is the same as merging a recipe file, without the review. So the list is short,
it is changed only by a merge request, and removing a key stops its recipes at
the next start (results already recorded stay; `DELETE FROM rebuilds WHERE
recipe_event = ...` takes them back). The events seen from a key are kept, so
if it returns to the list, nothing older than those is taken from it. A key that leaks is a key to remove. An
empty or missing list runs no signed recipe.

### Writing a recipe

```
node index.mjs sync                                        # once: which versions wallets ship
node index.mjs try my-recipe.json --version 7.27.1         # every package the recipe covers that wallets ship at this version
node index.mjs try my-recipe.json --package @babel/core@7.27.1 --package @babel/parser@7.27.1
```

`try` saves nothing. It prints every package's result, the log, and the
directory with the rebuilt tarballs (`<n>.tgz`, numbered as the log's
`== pack <n> <directory>` lines), to compare with the registry's by hand; the
checkout is not kept. A Gradle recipe is tried one artifact at a time,
`--package gradle:org.jetbrains.compose.ui:ui@1.10.1`, and what its build made
is kept as `<n>.jar` or `<n>.aar` with a `list.txt` that says which is which. The
skill `.agents/skills/dependency-recipe` is the procedure for an agent.

## Result

`reproduced` when every file of the registry tarball is byte-identical to the
rebuilt one (tar metadata and gzip ignored, as OSS Rebuild does), or when the
files differ only in their line endings (the same content packed from a Windows
checkout; the note says "identical apart from line endings"), or when
`package.json` differs only in fields that never run where the package is
installed (`gitHead`, `devDependencies`, `publishConfig`, tool configs, or
`scripts` other than the install scripts; the note names the fields);
otherwise `failed` with the reason (differing files, and whether they differ
in line endings, docs or dev-only package.json fields only; or the step that
failed).

`failed` alone says that the build this utility ran did not give the published
file, not that the package cannot be reproduced: the publisher may have used
another command, tool version or a build of the whole repository. So the feed
carries each row's verdict too, and only the verdicts of a build that finished
and was compared (`FEED_VERDICTS`): `reproduced`, `almost`, `not-reproducible`
and `unknown-command`. The website shows each under its own name, and
`unknown-command` never as "not reproducible". The two `unknown` verdicts of a
build that got nowhere stay in the database, as the list of what needs a recipe.

What a result says about the package (`node index.mjs status` counts them,
`node index.mjs verdicts [--verdict V]` lists them, most wallets first):

| verdict | when |
|---|---|
| `reproduced` | as above |
| `almost` | it differs, but only in docs, or in dev-only `package.json` fields where an install script differs (with or without line endings) |
| `not-reproducible` | a recipe, the publisher's release build written down, finished and what it packed differs |
| `unknown-command` | the generic build finished and differs: the command was a guess, the publisher may build another way |
| `unknown-no-output` | a step failed (no source or tag, clone, install, build), so there was nothing to compare |
| `unknown-unsupported` | `unsupported` below: waits for a recipe |

So a version is called not reproducible only once someone wrote down how its
publisher builds it. Until then, a failure is something we don't know how to
build yet.

A `build` script is no lifecycle script: npm never runs it by itself, and many
publishers run it by hand or in CI before `npm publish` (`@noble/hashes`:
`tsc`). Others pack with `clean-publish`, which removes dev fields and files
from a copy of the package (`nanoid`, `postcss`, `browserslist`). When the
package as packed is not the published one, a further step runs `npm run
build`, then `clean-publish` when the package has it, and packs again. That
package is judged when it is closer to the published one (reproduced, else only
harmless-looking differences, else fewer differing files), and the note says
"after its pre-publish steps". A step that fails changes nothing. (Results
before 2026-12 say "after `npm run build`": then only a `build` script no
publish hook calls was run.)

**Packed as lerna or pnpm does.** Two publish tools do not pack as `npm pack`
does, and the same step packs once more their way:

- For a workspace member without a licence file: with the root's `LICENSE` (or
  `LICENCE`, any case, any extension) copied in, then `npm pack`. lerna does
  that when it publishes (`@svgr/*`, `@taquito/*`, `snake-case`). The note
  ends in ", with the root's licence file".
- In a repository with a `pnpm-lock.yaml`: with `pnpm pack`. pnpm writes the
  real versions in place of `workspace:*` and `catalog:` references, leaves out
  `packageManager` and the publish hooks, puts `scripts` last, and gives a
  member without a licence file the root's (`@tanstack/react-query`, `moment`,
  `pkg-types`). The note ends in ", packed with pnpm".

All of them are compared, and npm's is judged unless a later one is closer:
many publishers run `npm publish` in a pnpm repository (`@ecies/ciphers`), and
their package is npm's. Packing these ways cannot fail the step: when it gives
nothing, npm's package stands.

**No build, no "reproduced".** Many packages commit their built files
(`@adraffy/ens-normalize`: `dist/` is in git). Their source packs to the
published package without any script running, which shows that npm has what git
has, not that `dist/` comes from `src/`. So when the first package is the
published one and the package has a `build` script that did not run (no publish
hook calls it, or the hooks and the script failed in the build step), the
further step runs for it too, the script has to finish there, and what is packed
after it is judged, whatever it is:

| The build script | Result |
|---|---|
| makes the published package again | reproduced, "after its pre-publish steps" |
| makes something else | failed, "Rebuilt tarball differs after its pre-publish steps: … (the tagged source as it is packs to the published package)" |
| fails or does not finish | failed in the build step, "Not confirmed by a build: …" |

A package with no build script and no publish hook has nothing to run and is
reproduced as packed. The results of before this rule (reproduced by the
generic build, no "after …" in the note) are built once more, most shared
first; each stays as it is until its new result is in.

A version of `0.0.0-development` or similar in the repository is the
placeholder of semantic-release and its kind, which write the version into
`package.json` when they publish. Such a placeholder, and only that, is set to
the version being rebuilt before packing.

`unsupported` also when the npm registry does not have the version (a git, JSR or
`npm:` alias dependency, such as `string-width-cjs`): note "Not on the npm registry",
not tried again. Before, the 404 was thrown and the service asked again after every daily sync.

`unsupported` when the package is a member of a workspace (a directory below a
root with `workspaces`, `pnpm-workspace.yaml` or `lerna.json`) and what its own
directory gives is not the published package. Such packages are built by the
repository's root: Babel's `make prepublish-build` builds 150 packages at once,
writes each `LICENSE` and rewrites each `package.json`. The after-build step tries the
root's `build` script, which is enough for some, but the release build of a
monorepo is rarely just that; when it is not, the comparison is between the
published package and an unknown build, and says nothing about the package. A
recipe is the answer. These rows stay in the database (the log
line starts with `–`) and are not built again.
A member that needs no build still comes out `reproduced`.
The comparison and wording are `source_analysis/rebuildNpm.mjs`'s, which this
reuses. The results leave the machine only as `rebuilds.json` (above).

## Tests

`npm test`
