#!/usr/bin/env bash
# ws-buildlock: the exact dependency versions a reproducible build used.
#
# ws-depcheck.sh reads the lockfiles the checkout declares, before the build.
# This step runs after the build and records what the build actually fetched:
# for a verified build that is the most relevant list to check (Leo,
# 2026-10-26), and for a project without lockfiles the only one there is.
#
#   gradle  every artifact in the Gradle module cache the build filled
#           (caches/modules-2/files-2.1/<group>/<artifact>/<version>/<sha1>/<file>),
#           with its sha256
#   npm     one row per JavaScript package (issue 1045), from the list the
#           package manager keeps of what it installed where there is one:
#           npm's node_modules/.package-lock.json, Yarn 2+'s
#           node_modules/.yarn-state.yml (hashes from yarn.lock), pnpm's
#           node_modules/.pnpm/lock.yaml less what .modules.yaml skipped.
#           Yarn 1 and bun keep no such list, so their rows come from
#           yarn.lock and bun.lock as the build left them, and may name more
#           than was installed. Each row says which file it came from.
#   pub     one row per Dart package (issue 992) from pubspec.lock as `pub get`
#           left it: its sha256, or the commit of a package from git. The ones
#           that come with the Flutter SDK have neither and say "sdk". The
#           download folder adds what no pubspec.lock of the checkout names,
#           such as the packages of the tools the build runs (cargokit)
#   cargo   one row per Rust package cargo downloaded (issue 992): the .crate
#           files with their sha256, and the git checkouts with their commit.
#           Cargo.lock files, the checkout's and those inside downloaded Dart
#           packages, name the packages from git, and a .crate that has
#           another hash than they say is reported
#   committed  every compiled file checked into the checkout (.so, .a, .jar,
#           .aar, .dll, ...), with its sha256: no lockfile lists those, and
#           leaving something out of the lockfile must not hide it (Leo,
#           2026-10-26)
#
# The caches must belong to this build alone: a cache shared with other builds
# lists their artifacts too. Mount a fresh directory as the container's
# GRADLE_USER_HOME, or run this script inside the container (see
# scripts/rb/README.md).
#
# The file says which build it belongs to (schema 2): the app, version and
# platform from the flags, and the commit from --commit (or else --src). The dependency checker
# and the verification form use a file only when all three flags were given.
#
# It reads files only and never changes the verdict; it exits 0 unless invoked wrongly.
#
# Usage: ws-buildlock.sh --out <dir> [--gradle-home <dir>]... [--src <checkout>]
#                        [--pub-cache <dir>]... [--cargo-home <dir>]...
#                        [--app-id <id>] [--version <version>] [--platform <platform>] [--commit <sha>]
#                        [--yaml <COMPARISON_RESULTS.yaml>]
#   --out          where build-lock.json and the copied lockfiles are written; an
#                  old build-lock.json there is removed first
#   --gradle-home  a GRADLE_USER_HOME the build used (repeatable)
#   --pub-cache    a PUB_CACHE the build used (repeatable), for the Dart packages
#                  no pubspec.lock names and the Cargo.lock files inside packages
#   --cargo-home   a CARGO_HOME the build used (repeatable); without it there are
#                  no cargo rows
#   --src          the checkout after the build, for the JavaScript, pub and cargo
#                  lockfiles and the committed binaries (needs its .git)
#   --app-id       the app ID, as in the verification's `i` tag
#   --version      the version, as in the verification's `version` tag
#   --platform     the platform, as in the verification's `platform` tag (android)
#   --commit       the full 40-hex commit the build was made from, for builds that
#                  clone inside the container; without it, the HEAD of --src
#   --yaml         COMPARISON_RESULTS.yaml to append a `build_lock:` block to (optional)
set -u

export WS_BUILDLOCK_VERSION="0.5.3"

OUT="" SRC="" YAML="" APP_ID="" APP_VERSION="" PLATFORM="" COMMIT_FLAG=""
GRADLE_HOMES=() PUB_CACHES=() CARGO_HOMES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 ;;
    --src) SRC="${2:-}"; shift 2 ;;
    --yaml) YAML="${2:-}"; shift 2 ;;
    --app-id) APP_ID="${2:-}"; shift 2 ;;
    --version) APP_VERSION="${2:-}"; shift 2 ;;
    --platform) PLATFORM="${2:-}"; shift 2 ;;
    --commit) COMMIT_FLAG="${2:-}"; shift 2 ;;
    --gradle-home) GRADLE_HOMES+=("${2:-}"); shift 2 ;;
    --pub-cache) PUB_CACHES+=("${2:-}"); shift 2 ;;
    --cargo-home) CARGO_HOMES+=("${2:-}"); shift 2 ;;
    *) echo "ws-buildlock: unknown argument $1" >&2; exit 2 ;;
  esac
done
if [ -z "$OUT" ] || { [ $((${#GRADLE_HOMES[@]} + ${#PUB_CACHES[@]} + ${#CARGO_HOMES[@]})) -eq 0 ] && [ -z "$SRC" ]; }; then
  echo "Usage: ws-buildlock.sh --out <dir> [--gradle-home <dir>]... [--pub-cache <dir>]... [--cargo-home <dir>]... [--src <checkout>] [--app-id <id>] [--version <version>] [--platform <platform>] [--commit <sha>] [--yaml <file>]" >&2
  exit 2
fi
# A previous run's file must not survive this one: uploaded by mistake, it
# would describe another build.
rm -f "$OUT/build-lock.json"
mkdir -p "$OUT/lockfiles" || exit 2

json_str() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
# a string, or null when empty
json_opt() { if [ -n "$1" ]; then json_str "$1"; else printf 'null'; fi; }

MISSING=()
[ -n "$APP_ID" ] || MISSING+=(--app-id)
[ -n "$APP_VERSION" ] || MISSING+=(--version)
[ -n "$PLATFORM" ] || MISSING+=(--platform)
SRC_COMMIT=""
if [ -n "$SRC" ]; then
  SRC_COMMIT=$(git -C "$SRC" rev-parse HEAD 2>/dev/null) || SRC_COMMIT=""
fi
# --commit names the build when the checkout it came from is gone (a clone
# inside the container); a tag or a short sha would not tie the file to it.
COMMIT="$SRC_COMMIT"
if [ -n "$COMMIT_FLAG" ]; then
  if [[ "$COMMIT_FLAG" =~ ^[0-9a-fA-F]{40}$ ]]; then
    COMMIT=$(printf '%s' "$COMMIT_FLAG" | tr 'A-F' 'a-f')
    if [ -n "$SRC_COMMIT" ] && [ "$SRC_COMMIT" != "$COMMIT" ]; then
      echo "[WARN] ws-buildlock: --commit $COMMIT differs from the HEAD of --src ($SRC_COMMIT); the file names --commit"
    fi
  else
    COMMIT=""
    echo "[WARN] ws-buildlock: --commit $COMMIT_FLAG is not a full 40-hex commit; the file names no commit"
  fi
fi

ENTRIES="$OUT/.entries"
: > "$ENTRIES"
gradle_count=0
for home in "${GRADLE_HOMES[@]}"; do
  cache="$home/caches/modules-2/files-2.1"
  [ -d "$cache" ] || { echo "[WARN] ws-buildlock: no Gradle module cache in $home"; continue; }
  # <group>/<artifact>/<version>/<sha1>/<file>, relative to the cache
  while IFS= read -r rel; do
    IFS=/ read -r group artifact version sha1 file <<< "$rel"
    # Gradle names the folder without the hash's leading zeros (issue 1063)
    printf -v sha1 '%40s' "$sha1"; sha1=${sha1// /0}
    sha256=$(sha256sum "$cache/$rel" | cut -d' ' -f1)
    printf '{"ecosystem":"gradle","name":%s,"version":%s,"file":%s,"sha1":%s,"sha256":"%s"}\n' \
      "$(json_str "$group:$artifact")" "$(json_str "$version")" "$(json_str "$file")" "$(json_str "$sha1")" "$sha256" >> "$ENTRIES"
    gradle_count=$((gradle_count + 1))
  done < <(cd "$cache" && find . -mindepth 5 -maxdepth 5 -type f | sed 's|^\./||' | LC_ALL=C sort)
done

# The awk programs below write one JSON line per JavaScript package: name,
# version, what the file says it was resolved from (a URL, a yarn berry
# locator, a git reference, or empty) and its integrity hash (yarn berry: its
# checksum). Plain POSIX awk, so they run in any build image. The files are
# all generated by their tool, one entry per line or block. FROM is the
# row's source file; a name and version are listed once per file and source: a
# fork can claim the name and version of the registry package beside it
# (issue 1073; VerusCoin/bitcoin-ops and bitcoin-ops, both 1.4.1).
AWK_ROW='
function clean(s) { gsub(/["\\]/, "", s); return s }
# NAME and REST of "name@rest"; a scoped name starts with @
function split_spec(spec,   i) {
  if (substr(spec, 1, 1) == "@") { i = index(substr(spec, 2), "@"); if (i) i++ } else i = index(spec, "@")
  if (!i) { NAME = spec; REST = ""; return }
  NAME = substr(spec, 1, i - 1); REST = substr(spec, i + 1)
}
# where a package came from, to tell two sources apart: the npm registry has two
# addresses, and Yarn 1 adds "#<sha1>" to its URLs
function origin(resolved) {
  if (sub(/^https?:\/\/registry\.(npmjs\.org|yarnpkg\.com)\//, "npm:", resolved)) { sub(/#.*$/, "", resolved); gsub(/%2[fF]/, "/", resolved) }
  return resolved
}
function row(name, version, resolved, integrity,   k) {
  k = name "@" version "@" origin(resolved)
  if (name == "" || version == "" || (k in seen)) return
  seen[k] = 1
  printf "{\"ecosystem\":\"npm\",\"name\":\"%s\",\"version\":\"%s\",\"resolved\":\"%s\",\"integrity\":\"%s\",\"from\":\"%s\"}\n", \
    clean(name), clean(version), clean(resolved), clean(integrity), clean(FROM)
}
# the value of a `"key": "value",`, `key: value` or (Yarn 1) `key "value"` line
function value(line) { sub(/^[ \t]*"?[A-Za-z]+"?:?[ \t]+/, "", line); sub(/,$/, "", line); gsub(/^"|"$/, "", line); return line }
'
# npm: node_modules/.package-lock.json, the "packages" map. npm writes it with
# the indentation and line ends of package.json: the first indented line gives
# the unit, and every line is read as if indented by two spaces. A file that
# names packages and gives no entry (all on one line) ends in the warning.
# A key is the install path; a "name" field means an alias. Links are workspaces.
# npm leaves "resolved" out for copies shipped inside another package, and at
# times for registry packages too: such an entry waits for the end, and gets a
# row only when no entry from the registry has its name and version.
AWK_NPM='
function flush() {
  if (path ~ /(^|\/)node_modules\//) entries++
  if (path ~ /(^|\/)node_modules\// && !link) {
    n = name; if (n == "") { n = path; sub(/^.*node_modules\//, "", n) }
    if (resolved == "") { waiting++; wname[waiting] = n; wversion[waiting] = version; wintegrity[waiting] = integrity }
    else { row(n, version, resolved, integrity); if (origin(resolved) ~ /^npm:/) registry[n "@" version] = 1 }
  }
  path = ""; name = ""; version = ""; resolved = ""; integrity = ""; link = 0
}
/"([^"]*\/)?node_modules\// { named = 1 }
{ sub(/\r$/, "") }
match($0, /^[ \t]+/) { if (!unit) unit = RLENGTH; $0 = substr("        ", 1, 2 * RLENGTH / unit) substr($0, RLENGTH + 1) }
/^  "packages": \{/ { inpk = 1; next }
inpk && /^  \}/ { flush(); inpk = 0; next }
inpk && /^    "[^"]*": \{/ { flush(); path = $0; sub(/^    "/, "", path); sub(/": \{.*$/, "", path); next }
inpk && /^    \}/ { flush(); next }
inpk && /^      "version": / { version = value($0) }
inpk && /^      "resolved": / { resolved = value($0) }
inpk && /^      "integrity": / { integrity = value($0) }
inpk && /^      "name": / { name = value($0) }
inpk && /^      "link": true/ { link = 1 }
END {
  for (i = 1; i <= waiting; i++) if (!((wname[i] "@" wversion[i]) in registry)) row(wname[i], wversion[i], "", wintegrity[i])
  if (named && !entries) exit 1
}
'
# yarn.lock, Yarn 1 or berry: an entry starts with an unindented "spec, spec:"
# line. Berry names the package in resolution:, which also tells workspaces apart.
AWK_YARN='
function flush(   spec) {
  if (head != "") {
    if (resolution != "") { split_spec(resolution); if (REST !~ /^(workspace|link|portal):/) row(NAME, version, resolution, integrity) }
    else if (head != "__metadata") { spec = head; sub(/,.*/, "", spec); gsub(/"/, "", spec); split_spec(spec); row(NAME, version, resolved, integrity) }
  }
  head = ""; version = ""; resolved = ""; resolution = ""; integrity = ""
}
/^[^# \t].*:[ \t]*$/ { flush(); head = $0; sub(/:[ \t]*$/, "", head); next }
/^  version:? / { version = value($0) }
/^  resolved / { resolved = value($0) }
/^  resolution: / { resolution = value($0) }
/^  (integrity|checksum):? / { integrity = value($0) }
END { flush() }
'
# Yarn 2+ with node_modules: yarn.lock first (locator -> version, checksum),
# then node_modules/.yarn-state.yml, one unindented "locator": key per package installed.
AWK_YARN_STATE='
function flush() { if (loc != "") { ver[loc] = version; sum[loc] = integrity }; loc = ""; version = ""; integrity = "" }
FILENAME == ARGV[1] && /^[^# \t].*:[ \t]*$/ { flush(); next }
FILENAME == ARGV[1] && /^  version: / { version = value($0); next }
FILENAME == ARGV[1] && /^  resolution: / { loc = value($0); next }
FILENAME == ARGV[1] && /^  checksum: / { integrity = value($0); next }
FILENAME == ARGV[1] { next }
!started { flush(); started = 1 }
/^[^# \t_].*:[ \t]*$/ {
  l = $0; sub(/:[ \t]*$/, "", l); gsub(/"/, "", l)
  # a package with peer dependencies is installed as name@virtual:<hash>#<its locator in yarn.lock>
  sub(/@virtual:[^#]*#/, "@", l)
  split_spec(l)
  if (REST ~ /^(workspace|link|portal):/) next
  v = (l in ver) ? ver[l] : REST; sub(/^npm:/, "", v)
  row(NAME, v, l, sum[l])
}
'
# pnpm: .modules.yaml first (its "skipped" list, JSON or YAML), then a lockfile
# (node_modules/.pnpm/lock.yaml, or pnpm-lock.yaml): "packages:" keys are
# name@version (pnpm 7 and older: /name/version), with a resolution:
# {integrity: ..., tarball: ...} line. A package from git or a tarball URL has
# the URL in its key and its real name and version on name: and version: lines.
AWK_PNPM='
function flush() {
  if (key != "" && !(key in skipped)) {
    if (tarball != "") res = tarball; else if (repo != "") res = "git+" repo "#" commit; else res = ""
    split_spec(key); if (pname != "") NAME = pname; if (pver != "") REST = pver
    row(NAME, REST, res, integrity)
  }
  key = ""; integrity = ""; tarball = ""; repo = ""; commit = ""; pname = ""; pver = ""
}
function field(line, k,   v) {
  if (!match(line, k ": [^,}]*")) return ""
  v = substr(line, RSTART + length(k) + 2, RLENGTH - length(k) - 2); gsub("^[ \"" Q "]+|[ \"" Q "]+$", "", v); return v
}
FILENAME == ARGV[1] && /^[ \t]*"?skipped"?:/ { inskip = 1; s = $0; sub(/^[^:]*:/, "", s) }
FILENAME == ARGV[1] && !/^[ \t]*"?skipped"?:/ { if (inskip && $0 ~ /^[^ \t-]/) inskip = 0; s = $0 }
FILENAME == ARGV[1] && inskip {
  if ($0 ~ /\]/) inskip = 0
  sub(/^[ \t]*-[ \t]+/, "", s); gsub("[][\", \t" Q "]", "", s)
  if (s != "") skipped[s] = 1
}
FILENAME == ARGV[1] { next }
/^packages:/ { inp = 1; next }
/^[^ ]/ { flush(); inp = 0; next }
inp && /^  [^ ].*:[ \t]*$/ {
  flush(); key = $0; sub(/^  /, "", key); sub(/:[ \t]*$/, "", key); gsub(Q, "", key); sub(/^\//, "", key)
  # pnpm 7 and older: name/version, peers after an underscore (/@babel/core/7.20.0_react@18.2.0)
  if (match(key, /^(@[^\/@]+\/)?[^\/@]+\//) && substr(key, RLENGTH + 1) ~ /^[0-9]/) {
    v = substr(key, RLENGTH + 1); sub(/_.*$/, "", v); key = substr(key, 1, RLENGTH - 1) "@" v
  }
  sub(/\(.*$/, "", key); next
}
inp && /^    resolution: / { integrity = field($0, "integrity"); tarball = field($0, "tarball"); repo = field($0, "repo"); commit = field($0, "commit") }
inp && /^    name: / { pname = value($0); gsub(Q, "", pname) }
inp && /^    version: / { pver = value($0); gsub(Q, "", pver) }
END { flush() }
'
# bun.lock: JSON with trailing commas, one package per line under "packages":
# "key": ["name@version", <registry or meta>, ..., "sha512-..."].
AWK_BUN='
/^  "packages": \{/ { inp = 1; next }
inp && /^  \}/ { inp = 0; next }
inp && /^    "[^"]*": \[/ {
  l = $0; sub(/^    "[^"]*": \[[ ]*"/, "", l); spec = l; sub(/".*$/, "", spec)
  integrity = ""; rest = l
  while (match(rest, /"sha(1|256|384|512)-[A-Za-z0-9+\/=]*"/)) { integrity = substr(rest, RSTART + 1, RLENGTH - 2); rest = substr(rest, RSTART + RLENGTH) }
  split_spec(spec)
  if (REST ~ /^(workspace|link):/) next
  row(NAME, REST, (REST ~ /:/ ? REST : ""), integrity)
}
'
# pubspec.lock: two-space YAML that pub writes, one block per package. Path
# packages are the repository's own code. Same reading as the checker's
# parsePubspecLock (external/source_analysis/plugins/pinning.mjs).
AWK_PUB='
function yaml(line) { sub(/^[^:]*:[ \t]*/, "", line); sub(/[ \t\r]+$/, "", line); gsub("^[\"" Q "]|[\"" Q "]$", "", line); return line }
function flush() {
  if (name != "" && version != "" && source != "" && source != "path") {
    if (source == "git") resolved = "git+" url (ref == "" ? "" : "#" ref)
    else if (source == "hosted") resolved = (url == "" ? "https://pub.dev" : url)
    else resolved = ""
    printf "{\"ecosystem\":\"pub\",\"name\":\"%s\",\"version\":\"%s\",\"source\":\"%s\",\"resolved\":\"%s\",\"sha256\":\"%s\",\"from\":\"%s\"}\n", \
      clean(name), clean(version), clean(source), clean(resolved), clean(sha256), clean(FROM)
  }
  name = ""; version = ""; source = ""; url = ""; ref = ""; sha256 = ""; indesc = 0
}
/^packages:[ \t\r]*$/ { inp = 1; next }
/^[^ \t#]/ { flush(); inp = 0; next }
!inp { next }
/^  [^ #]/ { flush(); name = $0; sub(/^  /, "", name); sub(/:[ \t\r]*$/, "", name); next }
/^    description:/ { indesc = 1; next }
/^    [^ ]/ { indesc = 0 }
/^    source: / { source = yaml($0) }
/^    version: / { version = yaml($0) }
indesc && /^      sha256: / { sha256 = yaml($0) }
indesc && /^      url: / { url = yaml($0) }
indesc && /^      resolved-ref: / { ref = yaml($0) }
END { flush() }
'
# Two files: the pub rows so far, then what pub downloaded: "hosted, server,
# <name>-<version>, sha256" and "git, <repo>-<commit>" lines. Prints rows for the
# packages the first file does not name. A Dart package name has no dash.
# Lines that start with W are warnings.
AWK_PUB_CACHE='
function server(url) { sub(/^https?:\/\//, "", url); sub(/\/$/, "", url); return (url == "pub.dartlang.org" ? "pub.dev" : url) }
function out(name, version, source, resolved, sha256, from) {
  printf "{\"ecosystem\":\"pub\",\"name\":\"%s\",\"version\":\"%s\",\"source\":\"%s\",\"resolved\":\"%s\",\"sha256\":\"%s\",\"from\":\"%s\"}\n", \
    clean(name), clean(version), source, clean(resolved), sha256, clean(from)
}
FILENAME == ARGV[1] {
  split($0, v, "\"")
  if (v[16] == "hosted") named[server(v[20]) "/" v[8] "-" v[12]] = 1
  if (v[16] == "git") { sub(/^.*#/, "", v[20]); named[v[20]] = 1 }
  next
}
$1 == "hosted" {
  i = index($3, "-")
  if (!i || ((server($2) "/" $3) in named)) next
  named[server($2) "/" $3] = 1
  out(substr($3, 1, i - 1), substr($3, i + 1), "hosted", "https://" $2, $4, "pub-cache/hosted/" $2 "/" $3)
}
$1 == "git" {
  commit = substr($2, length($2) - 39); repo = substr($2, 1, length($2) - 41)
  if (commit in named) next
  named[commit] = 1
  out(repo, commit, "git", "git+" repo "#" commit, "", "pub-cache/git/" $2)
  print "W\tno pubspec.lock names the packages of the Dart git checkout " $2 "; listed under the repository name"
}
'
# Cargo.lock: name, version, source and checksum of each package, separated by
# tabs. A package without a source is the workspace's own.
AWK_CARGO_LOCK='
function toml(line) { sub(/^[a-z]+ = "/, "", line); sub(/"[ \t\r]*$/, "", line); return line }
function flush() {
  if (name != "" && source != "") print name "\t" version "\t" source "\t" checksum
  name = ""; version = ""; source = ""; checksum = ""
}
/^\[/ { flush(); inp = ($0 ~ /^\[\[package\]\]/); next }
inp && /^name = / { name = toml($0) }
inp && /^version = / { version = toml($0) }
inp && /^source = / { source = toml($0) }
inp && /^checksum = / { checksum = toml($0) }
END { flush() }
'
# Two files: what the Cargo.lock files say (AWK_CARGO_LOCK), then what cargo
# downloaded: "crate, sha256, registry folder, file name" and "git, commit,
# checkout folder" lines. A crate name has no dot, so the version starts at the first
# -N.N.N (md-5-0.10.6, wasi-0.11.1+wasi-snapshot-preview1). A checkout does
# not know its URL or which of its packages the build uses: Cargo.lock does.
# Lines that start with W are warnings.
AWK_CARGO='
function out(name, version, resolved, sha256,   k) {
  k = name "\t" version "\t" resolved "\t" sha256
  if (k in seen) return
  seen[k] = 1
  printf "{\"ecosystem\":\"cargo\",\"name\":\"%s\",\"version\":\"%s\",\"resolved\":\"%s\",\"sha256\":\"%s\"}\n", \
    clean(name), clean(version), clean(resolved), clean(sha256)
}
FILENAME == ARGV[1] {
  if ($4 != "") { listed[$1 "-" $2] = $4; sums[$1 "-" $2 "\t" $4] = 1 }
  if ($3 ~ /^git\+/) { n++; gname[n] = $1; gversion[n] = $2; gsource[n] = $3; gcommit[n] = $3; sub(/^.*#/, "", gcommit[n]) }
  next
}
$1 == "crate" {
  f = $4; sub(/\.crate$/, "", f)
  if (!match(f, /-[0-9]+\.[0-9]+\.[0-9]+/)) { print "W\tno version in the file name " $4 "; not listed"; next }
  # crates.io, by its current index and by the one cargo used before 1.70
  if ($3 ~ /^index\.crates\.io-/ || $3 == "github.com-1ecc6299db9ec823") reg = "registry+https://github.com/rust-lang/crates.io-index"
  else { reg = $3; sub(/-[0-9a-f]+$/, "", reg); reg = "registry+" reg }
  out(substr(f, 1, RSTART - 1), substr(f, RSTART + 1), reg, $2)
  if ((f in listed) && !((f "\t" $2) in sums)) print "W\t" $4 " has sha256 " $2 ", Cargo.lock says " listed[f]
}
$1 == "git" {
  found = 0
  for (i = 1; i <= n; i++) if (index(gcommit[i], $2) == 1) { out(gname[i], gversion[i], gsource[i], ""); found = 1 }
  if (!found) { repo = $3; sub(/-[0-9a-f]+$/, "", repo); out(repo, $2, "git+" repo "#" $2, ""); print "W\tno Cargo.lock names the packages of the git checkout " $3 " (" $2 "); listed under the repository name" }
}
'
# rows of one file into $ENTRIES; $1 = the program, then its input files, $FROM_REL set
npm_rows() {
  local prog="$1"; shift
  LC_ALL=C awk -v FROM="$FROM_REL" -v Q="'" "$AWK_ROW$prog" "$@" >> "$ENTRIES" 2>/dev/null \
    || echo "[WARN] ws-buildlock: could not read $FROM_REL"
}
# is a lockfile after the build the one the checkout commits: true, false, or
# null when git does not know it (not committed, or not a git checkout)
same_as_committed() {
  git -C "$SRC" ls-files --error-unmatch -- "$1" >/dev/null 2>&1 || { printf 'null'; return; }
  if git -C "$SRC" diff --quiet HEAD -- "$1" 2>/dev/null; then printf 'true'; else printf 'false'; fi
}
keep_lock() {
  mkdir -p "$OUT/lockfiles/$(dirname "$1")"
  cp "$SRC/$1" "$OUT/lockfiles/$1"
  LOCKS+=("$1")
}
# what a Cargo.lock lists, for the cargo rows
CARGO_LISTED="$OUT/.cargo-listed"
: > "$CARGO_LISTED"
cargo_listed() { LC_ALL=C awk "$AWK_CARGO_LOCK" "$1" >> "$CARGO_LISTED" || echo "[WARN] ws-buildlock: could not read $1"; }

# A download folder that lies in the checkout holds the packages' own lockfiles.
INSIDE=()
if [ -n "$SRC" ]; then
  src_real=$(cd "$SRC" 2>/dev/null && pwd -P)
  for dir in "${PUB_CACHES[@]}" "${CARGO_HOMES[@]}"; do
    dir_real=$(cd "$dir" 2>/dev/null && pwd -P) || continue
    case "$dir_real" in "$src_real"/*) INSIDE+=("${dir_real#"$src_real"/}") ;; esac
  done
fi

# Lockfiles the build itself wrote or kept, copied under their checkout path.
# Nothing inside node_modules but the package managers' own lists of what
# they installed: packages ship lockfiles of their own. Nothing inside
# .pnpm-store either: pnpm puts its store into the checkout when that is a
# mount of its own, and keeps the packages it fetched from git there, with
# their lockfiles.
LOCKS=()
JS_STATE=()
if [ -n "$SRC" ]; then
  while IFS= read -r rel; do
    for dir in "${INSIDE[@]}"; do case "$rel" in "$dir"/*) continue 2 ;; esac; done
    dir=$(dirname "$rel"); [ "$dir" = . ] && dir="" || dir="$dir/"
    case "$rel" in
      node_modules|*/node_modules)
        if [ -f "$SRC/$rel/.package-lock.json" ]; then
          keep_lock "$rel/.package-lock.json"; FROM_REL="$rel/.package-lock.json"
          npm_rows "$AWK_NPM" "$SRC/$rel/.package-lock.json"
        fi
        if [ -f "$SRC/$rel/.yarn-state.yml" ]; then
          keep_lock "$rel/.yarn-state.yml"; FROM_REL="$rel/.yarn-state.yml"
          yl="$SRC/${dir}yarn.lock"; [ -f "$yl" ] || yl=/dev/null
          npm_rows "$AWK_YARN_STATE" "$yl" "$SRC/$rel/.yarn-state.yml"
        fi
        if [ -f "$SRC/$rel/.pnpm/lock.yaml" ]; then
          keep_lock "$rel/.pnpm/lock.yaml"; FROM_REL="$rel/.pnpm/lock.yaml"
          mods="$SRC/$rel/.modules.yaml"; [ -f "$mods" ] || mods=/dev/null
          npm_rows "$AWK_PNPM" "$mods" "$SRC/$rel/.pnpm/lock.yaml"
        fi
        ;;
      *yarn.lock|*pnpm-lock.yaml|*bun.lock)
        keep_lock "$rel"
        JS_STATE+=("$(printf '{"path":%s,"sameAsCommitted":%s}' "$(json_str "$rel")" "$(same_as_committed "$rel")")")
        FROM_REL="$rel"
        case "$rel" in
          # Yarn 2+ that installed into node_modules has its list there
          *yarn.lock) [ -f "$SRC/${dir}node_modules/.yarn-state.yml" ] || npm_rows "$AWK_YARN" "$SRC/$rel" ;;
          # pnpm without its install record (node_modules gone): the lockfile
          *pnpm-lock.yaml) [ -f "$SRC/${dir}node_modules/.pnpm/lock.yaml" ] || npm_rows "$AWK_PNPM" /dev/null "$SRC/$rel" ;;
          *bun.lock) npm_rows "$AWK_BUN" "$SRC/$rel" ;;
        esac
        ;;
      *pubspec.lock) keep_lock "$rel"; FROM_REL="$rel"; npm_rows "$AWK_PUB" "$SRC/$rel" ;;
      *Cargo.lock) keep_lock "$rel"; cargo_listed "$SRC/$rel" ;;
    esac
  done < <(cd "$SRC" && find . \( -name .git -o -name build -o -name Pods -o -name .pnpm-store -o -name .pub-cache \) -prune \
             -o -type d -name node_modules -prune -print \
             -o -type f \( -name pubspec.lock -o -name Cargo.lock -o -name yarn.lock -o -name pnpm-lock.yaml -o -name bun.lock \) -print \
           | sed 's|^\./||' | LC_ALL=C sort)
fi
npm_count=$(grep -c '^{"ecosystem":"npm"' "$ENTRIES")

# What pub downloaded: hosted/<server>/<name>-<version>/, with the archive's sha256 in
# hosted-hashes/, and git/<repo>-<commit>/, not git/cache (bare clones). Packages with
# Rust code bring its Cargo.lock along. Their pubspec.lock files are the packages'
# own (examples, tools) and say nothing about this build.
PUB_GOT="$OUT/.pub-got"
: > "$PUB_GOT"
for cache in "${PUB_CACHES[@]}"; do
  [ -d "$cache/hosted" ] || [ -d "$cache/git" ] || { echo "[WARN] ws-buildlock: no Dart packages in $cache"; continue; }
  while IFS= read -r rel; do
    mkdir -p "$OUT/lockfiles/pub-cache/$(dirname "$rel")"
    cp "$cache/$rel" "$OUT/lockfiles/pub-cache/$rel"
    LOCKS+=("pub-cache/$rel")
    cargo_listed "$cache/$rel"
  done < <(cd "$cache" && find . \( -path ./git/cache -o -path './hosted/*/.cache' -o -path ./_temp -o -name .git \) -prune \
             -o -type f -name Cargo.lock -print | sed 's|^\./||' | LC_ALL=C sort)
  while IFS= read -r rel; do
    case "$rel" in
      hosted/*/.cache) ;;
      hosted/*/*)
        sha256=""
        IFS= read -r sha256 2>/dev/null < "$cache/hosted-hashes/${rel#hosted/}.sha256" || true # no newline at its end
        [[ "$sha256" =~ ^[0-9a-f]{64}$ ]] || sha256=""
        dir="${rel#hosted/}"
        printf 'hosted\t%s\t%s\t%s\n' "${dir%%/*}" "${dir#*/}" "$sha256" >> "$PUB_GOT" ;;
      git/*/*) ;;
      git/*) if [[ "$rel" =~ -[0-9a-f]{40}$ ]]; then printf 'git\t%s\n' "${rel#git/}" >> "$PUB_GOT"; fi ;;
    esac
  done < <(cd "$cache" && find . -mindepth 2 -maxdepth 3 -type d \( -path './hosted/*' -o -path './git/*' \) | sed 's|^\./||' | LC_ALL=C sort)
done
PUB_LISTED="$OUT/.pub-listed" PUB_ROWS="$OUT/.pub-rows"
grep '^{"ecosystem":"pub"' "$ENTRIES" > "$PUB_LISTED"
LC_ALL=C awk -F '\t' "$AWK_ROW$AWK_PUB_CACHE" "$PUB_LISTED" "$PUB_GOT" > "$PUB_ROWS" || echo "[WARN] ws-buildlock: could not list the downloaded Dart packages"
sed -n 's/^W\t/[WARN] ws-buildlock: /p' "$PUB_ROWS"
grep '^{' "$PUB_ROWS" >> "$ENTRIES"
helper_count=$(grep -c '^{' "$PUB_ROWS")
rm -f "$PUB_LISTED" "$PUB_GOT" "$PUB_ROWS"
pub_count=$(grep -c '^{"ecosystem":"pub"' "$ENTRIES")
sdk_count=$(grep -c '^{"ecosystem":"pub".*"source":"sdk"' "$ENTRIES")

# The full commit of a cargo git checkout, whose folder is named after its
# first characters. Read from its files: git refuses a folder another user owns.
checkout_commit() {
  local short head ref commit
  short=$(basename "$1")
  IFS= read -r head 2>/dev/null < "$1/.git/HEAD" || head=""
  commit="$head"
  if [ "${head#ref: }" != "$head" ]; then
    ref="${head#ref: }"
    IFS= read -r commit 2>/dev/null < "$1/.git/$ref" \
      || commit=$(awk -v r="$ref" '$2 == r { print $1; exit }' "$1/.git/packed-refs" 2>/dev/null)
  fi
  if [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && [ "${commit#"$short"}" != "$commit" ]; then printf '%s' "$commit"; else printf '%s' "$short"; fi
}

# What cargo downloaded: registry/cache/<registry>-<hash>/<name>-<version>.crate
# and git/checkouts/<repo>-<hash>/<first characters of the commit>/
CARGO_GOT="$OUT/.cargo-got"
: > "$CARGO_GOT"
for home in "${CARGO_HOMES[@]}"; do
  [ -d "$home/registry/cache" ] || [ -d "$home/git/checkouts" ] || { echo "[WARN] ws-buildlock: no Rust packages in $home"; continue; }
  if [ -d "$home/registry/cache" ]; then
    (cd "$home/registry/cache" && find . -mindepth 2 -maxdepth 2 -type f -name '*.crate' -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) \
      | sed 's|^\([0-9a-f]*\)  \./\([^/]*\)/\(.*\)$|crate\t\1\t\2\t\3|' >> "$CARGO_GOT"
  fi
  if [ -d "$home/git/checkouts" ]; then
    while IFS= read -r rel; do
      commit=$(checkout_commit "$home/git/checkouts/$rel")
      [ ${#commit} -eq 40 ] || echo "[WARN] ws-buildlock: could not read the full commit of the git checkout $rel"
      printf 'git\t%s\t%s\n' "$commit" "${rel%%/*}" >> "$CARGO_GOT"
    done < <(cd "$home/git/checkouts" && find . -mindepth 2 -maxdepth 2 -type d | sed 's|^\./||' | LC_ALL=C sort)
  fi
done
CARGO_ROWS="$OUT/.cargo-rows"
LC_ALL=C awk -F '\t' "$AWK_ROW$AWK_CARGO" "$CARGO_LISTED" "$CARGO_GOT" > "$CARGO_ROWS" || echo "[WARN] ws-buildlock: could not list the Rust packages"
sed -n 's/^W\t/[WARN] ws-buildlock: /p' "$CARGO_ROWS"
grep '^{' "$CARGO_ROWS" >> "$ENTRIES"
rm -f "$CARGO_LISTED" "$CARGO_GOT" "$CARGO_ROWS"
cargo_count=$(grep -c '^{"ecosystem":"cargo"' "$ENTRIES")

# Compiled files the repository itself carries (git's index, so build output
# is not mistaken for them). Same extensions as the source analyser's
# committed-binaries check; the gradle wrapper jar is the one expected entry.
committed_count=0
if [ -n "$SRC" ] && git -C "$SRC" rev-parse --git-dir >/dev/null 2>&1; then
  while IFS= read -r rel; do
    [ -f "$SRC/$rel" ] || continue
    sha256=$(sha256sum "$SRC/$rel" | cut -d' ' -f1)
    printf '{"ecosystem":"committed","name":%s,"sha256":"%s"}\n' "$(json_str "$rel")" "$sha256" >> "$ENTRIES"
    committed_count=$((committed_count + 1))
  done < <(git -C "$SRC" ls-files -z | tr '\0' '\n' \
             | grep -iE '\.(a|so|dylib|dll|lib|o|obj|aar|jar|apk|aab|ipa|wasm|exe|node|pyd|dex|class|jnilib)$|\.so\.[0-9]' \
             | LC_ALL=C sort)
elif [ -n "$SRC" ]; then
  echo "[WARN] ws-buildlock: $SRC is not a git checkout; committed binaries not listed"
fi

{
  printf '{"schema":2,"tool":"ws-buildlock","version":"%s",\n' "$WS_BUILDLOCK_VERSION"
  printf '"appId":%s,"appVersion":%s,"platform":%s,"commit":%s,\n' \
    "$(json_opt "$APP_ID")" "$(json_opt "$APP_VERSION")" "$(json_opt "$PLATFORM")" "$(json_opt "$COMMIT")"
  printf '"generatedAt":"%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '"lockfiles":['
  sep=""
  for l in "${LOCKS[@]}"; do printf '%s%s' "$sep" "$(json_str "$l")"; sep=","; done
  printf '],\n"jsLockfiles":['
  sep=""
  for j in "${JS_STATE[@]}"; do printf '%s%s' "$sep" "$j"; sep=","; done
  printf '],\n"artifacts":[\n'
  sed '$!s/$/,/' "$ENTRIES"
  printf ']}\n'
} > "$OUT/build-lock.json"
rm -f "$ENTRIES"

echo "=== ws-buildlock ${WS_BUILDLOCK_VERSION} ==="
echo "Gradle artifacts the build fetched: ${gradle_count}"
echo "JavaScript packages: ${npm_count}"
echo "Dart packages: ${pub_count} (${sdk_count} come with the Flutter SDK, ${helper_count} are downloads no pubspec.lock names)"
echo "Rust packages the build fetched: ${cargo_count}"
echo "Binaries committed in the checkout: ${committed_count}"
for l in "${LOCKS[@]}"; do echo "Lockfile after the build: $l"; done
if [ "$gradle_count" -eq 0 ] && [ "$npm_count" -eq 0 ] && [ "$pub_count" -eq 0 ] && [ "$cargo_count" -eq 0 ] && [ ${#LOCKS[@]} -eq 0 ]; then
  echo "[WARN] ws-buildlock: nothing recorded; the build's exact dependency versions are unknown"
fi
if [ ${#MISSING[@]} -gt 0 ]; then
  echo "[WARN] ws-buildlock: no ${MISSING[*]} given; the dependency checker will not use this build-lock.json, and the verification form will refuse it"
fi
LOCK_SHA256=$(sha256sum "$OUT/build-lock.json" | cut -d' ' -f1)
echo "=== Upload this file with the verification ==="
echo "  file:     $(cd "$OUT" && pwd)/build-lock.json"
echo "  sha256:   $LOCK_SHA256"
echo "  app:      ${APP_ID:-(none)}"
echo "  version:  ${APP_VERSION:-(none)}"
echo "  platform: ${PLATFORM:-(none)}"
echo "  commit:   ${COMMIT:-(none)}"
echo "Keep the name build-lock.json when uploading it."

if [ -n "$YAML" ]; then
  {
    echo "build_lock:"
    echo "  tool_version: ${WS_BUILDLOCK_VERSION}"
    echo "  status: $([ "$gradle_count" -gt 0 ] || [ "$npm_count" -gt 0 ] || [ "$pub_count" -gt 0 ] || [ "$cargo_count" -gt 0 ] || [ ${#LOCKS[@]} -gt 0 ] && echo ok || echo empty)"
    echo "  gradle_artifacts: ${gradle_count}"
    echo "  committed_binaries: ${committed_count}"
    echo "  npm_packages: ${npm_count}"
    echo "  pub_packages: ${pub_count}"
    echo "  cargo_packages: ${cargo_count}"
    echo "  lockfiles: [$(IFS=,; echo "${LOCKS[*]:-}")]"
    echo "  sha256: ${LOCK_SHA256}"
  } >> "$YAML"
fi
exit 0
