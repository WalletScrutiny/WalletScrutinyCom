#!/usr/bin/env bash
# Put the newest snapshot of each database back in place, on a server that
# does not have the databases yet (a rebuilt build server). Run as root, before
# the services first start. See README.md, "Restoring".
#
#   restore.sh [--check] [--from DIR] [name...]
#
#   --check      fetch, unpack and check the snapshots, install nothing; safe
#                on the server in use, to see that the backups can be restored
#   --from DIR   take the snapshots from DIR (laid out like the backup
#                directory, <name>/<name>-<UTC time>.db.zst) and not from the
#                remote copy, e.g. what pull.sh brought to your machine
#   name...      only these databases (default: all of WS_BACKUP_DATABASES)
#
# The remote copy and the databases are the ones backup.sh uses
# (/etc/walletscrutiny-db-backup/env). A database that exists is never
# replaced: move it away first if the snapshot should take its place.
# Needs: sqlite3, zstd, rsync (only for the remote copy).
set -uo pipefail
umask 077

check_only=0
from=""
only=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) check_only=1 ;;
    --from) from="${2:?--from needs a directory}"; shift ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 1 ;;
    *) only+=("$1") ;;
  esac
  shift
done

ENV_FILE="${WS_BACKUP_ENV_FILE:-/etc/walletscrutiny-db-backup/env}"
if [ -f "$ENV_FILE" ] && [ ! -r "$ENV_FILE" ]; then
  echo "cannot read $ENV_FILE: run this as root" >&2; exit 1
fi
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi

# Same list as backup.sh
DATABASES="${WS_BACKUP_DATABASES:-verifications=/var/lib/walletscrutiny-build-server/verifications.db assets=/var/lib/walletscrutiny-source-analysis/assets.db notifications=/var/lib/walletscrutiny-ws-notifications/notifications.db dep-rebuilder=/var/lib/dep-rebuilder/data/dep-rebuilder.db}"
PUSH_TARGET="${WS_BACKUP_PUSH_TARGET:-}"
PUSH_SSH="${WS_BACKUP_PUSH_SSH:-ssh}"

failed=0
log() { printf '%s\n' "$*"; }
err() { printf 'ERROR: %s\n' "$*" >&2; failed=1; }

if [ "$check_only" = 0 ] && [ "$(id -u)" != 0 ]; then
  echo "run this as root: the databases belong to the services' users" >&2; exit 1
fi
for tool in sqlite3 zstd; do
  command -v "$tool" >/dev/null || { echo "Missing $tool: apt install sqlite3 zstd rsync" >&2; exit 1; }
done
if [ -n "$from" ]; then
  [ -d "$from" ] || { echo "$from is not a directory" >&2; exit 1; }
else
  [ -n "$PUSH_TARGET" ] || { echo "WS_BACKUP_PUSH_TARGET is not set in $ENV_FILE; name a directory with --from" >&2; exit 1; }
  command -v rsync >/dev/null || { echo "Missing rsync: apt install rsync" >&2; exit 1; }
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
rsync_ssh="$PUSH_SSH -o ConnectTimeout=30 -o ServerAliveInterval=30 -o ServerAliveCountMax=4"

# The rebuilder writes its database as its own user and the backup reads it
# through the group (README); every other database belongs to build-server.
owner_of() { if [ "$1" = dep-rebuilder ]; then echo dep-rebuilder; else echo build-server; fi; }

# Names of a database's snapshots, newest first (they sort by their UTC time)
list_snapshots() { # name
  local name="$1"
  if [ -n "$from" ]; then
    ls -1 "$from/$name" 2>/dev/null
  else
    rsync --list-only -e "$rsync_ssh" "$PUSH_TARGET$name/" 2>"$work/rsync.err" | awk '{print $NF}'
  fi | grep -E "^$name-[0-9]{8}T[0-9]{6}Z\.db\.zst$" | sort -r
}

snapshot_path() { # name file -> where the file is, fetched if remote
  local name="$1" file="$2"
  if [ -n "$from" ]; then printf '%s\n' "$from/$name/$file"; return; fi
  rsync -a -e "$rsync_ssh" "$PUSH_TARGET$name/$file" "$work/$file" 2>"$work/rsync.err" || return 1
  printf '%s\n' "$work/$file"
}

restore() { # name path
  local name="$1" dest="$2" file snapshot raw="$work/$1.db" check owner dir good=""
  if [ "$check_only" = 0 ] && [ -e "$dest" ]; then
    err "$name: $dest exists and is left alone (move it away to restore over it)"; return
  fi
  # The newest snapshot that unpacks and passes the check. An interrupted copy
  # can leave a cut-off file under the newest name, so an older one is tried
  # then; the bad one is still reported and the exit status is 1.
  while IFS= read -r file; do
    if ! snapshot="$(snapshot_path "$name" "$file")"; then
      err "$name: could not fetch $file"; sed 's/^/    /' "$work/rsync.err" >&2; continue
    fi
    if ! zstd -q -d -f -o "$raw" "$snapshot" 2>/dev/null; then err "$name: $file does not unpack"; continue; fi
    check="$(sqlite3 "$raw" 'PRAGMA integrity_check;' 2>&1)"
    if [ "$check" != "ok" ]; then err "$name: integrity_check of $file said: $check"; continue; fi
    good="$file"
    break
  done < <(list_snapshots "$name" | head -5)
  if [ -z "$good" ]; then
    [ -s "$work/rsync.err" ] && sed 's/^/    /' "$work/rsync.err" >&2
    err "$name: no usable snapshot found"; rm -f "$raw"; return
  fi
  if [ "$check_only" = 1 ]; then
    log "$name: $good is good ($(stat -c %s "$raw") bytes unpacked)"
    rm -f "$raw"
    return
  fi
  owner="$(owner_of "$name")"
  if ! id "$owner" >/dev/null 2>&1; then
    err "$name: user $owner does not exist yet (npm run provision:build-server creates it)"; return
  fi
  dir="$(dirname "$dest")"
  # systemd sets the final mode of a StateDirectory when the service starts
  if [ "$owner" = dep-rebuilder ]; then
    install -d -o "$owner" -g "$owner" -m 770 "$dir" && install -o "$owner" -g "$owner" -m 660 "$raw" "$dest"
  else
    { [ -d "$dir" ] || install -d -o "$owner" -g "$owner" -m 755 "$dir"; } && install -o "$owner" -g "$owner" -m 644 "$raw" "$dest"
  fi || { err "$name: could not write $dest"; return; }
  rm -f "$raw"
  log "$name: restored $dest from $good"
}

known=" "
for entry in $DATABASES; do known+="${entry%%=*} "; done
for name in "${only[@]}"; do
  [[ "$known" == *" $name "* ]] || err "no database is called $name (known:$known)"
done

for entry in $DATABASES; do
  name="${entry%%=*}"; path="${entry#*=}"
  if [ "${#only[@]}" -gt 0 ] && [[ " ${only[*]} " != *" $name "* ]]; then continue; fi
  restore "$name" "$path"
done

exit "$failed"
