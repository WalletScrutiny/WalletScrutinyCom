#!/bin/bash
# Lets a user without a shell of the service account try an iOS build script,
# through a sudo rule that allows this file and nothing else (README.md,
# "Trying a script without the service account"). It runs as the service
# account, so it takes only checked arguments, and the build script comes on
# stdin: a file the caller can read, never one only the service account can.
#
#   try-script.sh list
#   try-script.sh download <bundle id>
#   try-script.sh verify <bundle id> <version> < build.sh
#   try-script.sh mac <app> <version> <Xcode build> < build.sh
#   try-script.sh clean
#
# verify prints the driver's output and leaves it, with COMPARISON_RESULTS.yaml,
# the script and the rebuilt app, in a new folder under /tmp that everyone can
# read; clean removes those folders. mac only builds the Mac part of a desktop
# release and leaves the files, the Mac's log and MAC_BUILD.json in such a
# folder; it compares nothing. One try runs at a time. Nothing is published and
# the database is not touched.
set -euo pipefail
umask 022

# Under sudo, nothing of the caller's environment is used: not their PATH (a
# `node` of theirs would run as the service account), not their HOME.
if [[ -n "${SUDO_USER:-}" ]]; then
  PATH=/usr/local/bin:/usr/bin:/bin
  HOME="$(getent passwd "$(id -un)" | cut -d: -f6)"
fi
export PATH HOME
HERE="$(dirname "$(realpath "$0")")"
STORE="$HOME/ios-store-copies"
PASSPHRASE_FILE="$HOME/.ipatool-passphrase"
# Far above what the workflow takes (README.md, "A wallet's build script").
MAX_SCRIPT_BYTES=1000000

# One try at a time: each holds a GitHub-hosted Mac, of which ABS's own builds
# need one too.
lock() {
  exec 9> "$HOME/.ios-try.lock"
  flock -n 9 || die "another try is running; try again when it has ended"
}

die() {
  echo "Error: $*" >&2
  exit 2
}

usage() {
  echo "Usage: $0 list" >&2
  echo "       $0 download <bundle id>" >&2
  echo "       $0 verify <bundle id> <version> < build.sh" >&2
  echo "       $0 mac <app> <version> <Xcode build> < build.sh" >&2
  echo "       $0 clean" >&2
  exit 2
}

# The same forms the store watch accepts, and nothing that leaves a folder.
check_bundle_id() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ && "$1" != *..* ]] || die "not a bundle id: $1"
}
check_version() {
  [[ "$1" =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ && "$1" != *..* ]] || die "not a version: $1"
}

list() {
  [[ -d "$STORE" ]] || { echo "No store copies yet."; return; }
  python3 - "$STORE" <<'EOF'
import json, pathlib, sys
rows = []
for record in sorted(pathlib.Path(sys.argv[1]).glob("*/*/record.json")):
    try:
        data = json.loads(record.read_text())
    except (OSError, ValueError):
        continue
    # The Xcode build comes from the app's Info.plist: no control characters.
    rows.append([record.parent.parent.name, record.parent.name] + ["".join(c for c in str(data.get(key) or "?") if c.isprintable()) for key in ("xcode_build", "executable_sha256")])
if not rows:
    print("No store copies yet.")
for row in rows:
    print("  ".join(row))
EOF
}

download() {
  check_bundle_id "$1"
  lock
  [[ -r "$PASSPHRASE_FILE" ]] || die "no ipatool passphrase in $PASSPHRASE_FILE (README.md, \"Trying a script without the service account\")"
  IPATOOL_KEYCHAIN_PASSPHRASE="$(head -n 1 "$PASSPHRASE_FILE")" \
    python3 "$HERE/store-watch/ios_store_watch.py" download "$1" --state "$STORE"
}

# Makes the output folder of a try, $out, and puts the build script from stdin in it.
take_script() {
  out="$(mktemp -d /tmp/ios-try.XXXXXX)"
  chmod 755 "$out"
  trap 'rm -rf "$out"' EXIT
  head -c $((MAX_SCRIPT_BYTES + 1)) > "$out/build.sh"
  local size
  size="$(stat -c %s "$out/build.sh")"
  (( size > 0 )) || die "the build script on stdin is empty"
  (( size <= MAX_SCRIPT_BYTES )) || die "the build script is longer than $MAX_SCRIPT_BYTES bytes"
  trap - EXIT
  echo "Output folder: $out"
}

verify() {
  check_bundle_id "$1"
  check_version "$2"
  local ipa="$STORE/$1/$2/$1-$2.ipa"
  [[ -f "$ipa" ]] || die "no store copy of $1 $2; \"$0 list\" shows the ones there are"
  [[ ! -t 0 ]] || die "the build script goes on stdin: $0 verify $1 $2 < build.sh"
  lock
  take_script

  local status
  set +e
  node "$HERE/verify.mjs" --app-id "$1" --version "$2" --recipe "$out/build.sh" --binary "$ipa" --out "$out" 2>&1 \
    | tee "$out/output.log"
  status=${PIPESTATUS[0]}
  set -e
  echo
  if [[ -f "$out/COMPARISON_RESULTS.yaml" ]]; then
    echo "=== $out/COMPARISON_RESULTS.yaml ==="
    cat "$out/COMPARISON_RESULTS.yaml"
  else
    echo "No result: the run stopped before a comparison (see above)."
  fi
  return "$status"
}

# The Mac part of a desktop release (README.md, "Building the Mac part of a
# desktop release").
mac() {
  # The lengths are the ones mac.mjs takes; here nothing is made yet.
  [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{0,59}$ && "$1" != *..* ]] || die "not an app name: $1"
  check_version "$2"
  (( ${#2} <= 40 )) || die "not a version: $2"
  [[ "$3" =~ ^[0-9A-Za-z]{3,12}$ ]] || die "not an Xcode build: $3"
  [[ ! -t 0 ]] || die "the build script goes on stdin: $0 mac $1 $2 $3 < build.sh"
  lock
  take_script

  local status
  set +e
  node "$HERE/mac.mjs" --name "$1" --version "$2" --xcode "$3" --recipe "$out/build.sh" --out "$out" 2>&1 \
    | tee "$out/output.log"
  status=${PIPESTATUS[0]}
  set -e
  return "$status"
}

# No find over /tmp: it looks at every entry there, and fails when one of
# another program disappears meanwhile, although the try folders were removed.
clean() {
  lock
  local dir
  for dir in /tmp/ios-try.*; do
    # Only real folders of this account: not a link, not another user's.
    [[ -d "$dir" && ! -L "$dir" && -O "$dir" ]] || continue
    rm -rf -- "$dir"
  done
}

case "${1:-}" in
  list) [[ $# -eq 1 ]] || usage; list ;;
  download) [[ $# -eq 2 ]] || usage; download "$2" ;;
  verify) [[ $# -eq 3 ]] || usage; verify "$2" "$3" ;;
  mac) [[ $# -eq 4 ]] || usage; mac "$2" "$3" "$4" ;;
  clean) [[ $# -eq 1 ]] || usage; clean ;;
  *) usage ;;
esac
