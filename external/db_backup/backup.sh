#!/usr/bin/env bash
# Nightly snapshot of the WalletScrutiny SQLite databases, then a copy to another server.
# Needs: sqlite3, zstd, rsync (only for the copy), docker (only for the Buzz relay). See README.md.
# buzz-without-dms.sql must lie next to this script.
#
# For every "name=path" in WS_BACKUP_DATABASES:
#   sqlite3 .backup (a consistent snapshot while the service keeps writing)
#   -> PRAGMA integrity_check -> zstd -> $WS_BACKUP_DIR/<name>/<name>-<UTC time>.db.zst
# and for the Postgres database of the Buzz relay, if the relay runs on this machine:
#   a copy of the database without the DMs, inside the relay's Postgres
#   -> pg_dump -> zstd -> $WS_BACKUP_DIR/buzz/buzz-<UTC time>.pgdump.zst
# then snapshots older than WS_BACKUP_KEEP_DAYS (21) are deleted and, if
# WS_BACKUP_PUSH_TARGET is set, the directory is copied there with rsync.
# One failing database does not stop the others; the exit status is 1 if anything failed.
set -uo pipefail
umask 077

BACKUP_DIR="${WS_BACKUP_DIR:-/var/lib/walletscrutiny-db-backup}"
DATABASES="${WS_BACKUP_DATABASES:-verifications=/var/lib/walletscrutiny-build-server/verifications.db assets=/var/lib/walletscrutiny-source-analysis/assets.db notifications=/var/lib/walletscrutiny-ws-notifications/notifications.db dep-rebuilder=/var/lib/dep-rebuilder/data/dep-rebuilder.db}"
KEEP_DAYS="${WS_BACKUP_KEEP_DAYS:-21}"      # snapshots older than this are deleted (the newest is always kept)
PUSH_TARGET="${WS_BACKUP_PUSH_TARGET:-}"     # e.g. backup@host:/  (an rrsync-restricted key)
PUSH_SSH="${WS_BACKUP_PUSH_SSH:-ssh}"
PUSH_TIMEOUT="${WS_BACKUP_PUSH_TIMEOUT:-1h}"   # the copy is aborted (and reported as failed) after this long
PUSH_DELETE="${WS_BACKUP_PUSH_DELETE:-yes}"  # "yes": the remote copy keeps the same window; "no": it keeps everything
BUZZ="${WS_BACKUP_BUZZ:-auto}"               # "auto": the container that uses the relay's Postgres volume; a container name; "off"
BUZZ_KEEP_DMS="${WS_BACKUP_BUZZ_KEEP_DMS:-no}"  # "no": the dump holds no DMs; "yes": the whole database
BUZZ_SUFFIX=".pgdump.zst"
BUZZ_SCRATCH="ws_backup_scratch"             # the temporary copy the DMs are removed from
BUZZ_FILTER="$(dirname "$0")/buzz-without-dms.sql"
BUZZ_FILTER_CHECKED=86                       # newest migration of the relay version the filter was checked with (0.3.0)

failed=0
pruned=()   # databases that deleted an old snapshot in this run
log() { printf '%s\n' "$*"; }
err() { printf 'ERROR: %s\n' "$*" >&2; failed=1; }

mkdir -p "$BACKUP_DIR/.tmp" || { err "cannot create $BACKUP_DIR"; exit 1; }
tmp_dir="$BACKUP_DIR/.tmp"
buzz_c=""; buzz_scratch_made=0
trap 'rm -f "$tmp_dir"/*.db "$tmp_dir"/*.part "$tmp_dir"/buzz.err; buzz_drop_scratch' EXIT
trap 'exit 1' TERM INT   # so that the cleanup above also runs when the unit is stopped

snapshot() { # name path
  local name="$1" src="$2" stamp raw out
  if [ ! -f "$src" ]; then
    # A database whose service has not run yet (the dependency rebuilder before its
    # first deploy) is skipped. One that was backed up before and is gone is an error,
    # and so is one this user may not look at: that is not "not there yet".
    if ls "$BACKUP_DIR/$name/$name"-*.db.zst >/dev/null 2>&1; then err "$name: $src does not exist"
    elif [[ "$(LC_ALL=C stat -- "$src" 2>&1)" == *"Permission denied"* ]]; then err "$name: no permission to read $src"
    else log "$name: $src does not exist yet, skipped"; fi
    return
  fi
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  raw="$tmp_dir/$name.db"
  out="$BACKUP_DIR/$name/$name-$stamp.db.zst"
  mkdir -p "$BACKUP_DIR/$name"
  rm -f "$raw"
  if ! sqlite3 "$src" ".timeout 60000" ".backup '$raw'"; then err "$name: sqlite3 .backup failed"; return; fi
  local check
  check="$(sqlite3 "$raw" 'PRAGMA integrity_check;' 2>&1)"
  if [ "$check" != "ok" ]; then err "$name: integrity_check of the snapshot said: $check"; return; fi
  if ! zstd -q -19 -T0 -f -o "$tmp_dir/$name.part" "$raw" || ! zstd -tq "$tmp_dir/$name.part"; then
    err "$name: compression failed"; return
  fi
  mv "$tmp_dir/$name.part" "$out" && rm -f "$raw"
  log "$name: $(basename "$out") $(stat -c %s "$out") bytes"
}

# The running container with the Buzz relay's Postgres, into $buzz_c.
# Status 2: no Buzz relay on this machine. Status 1: it cannot be reached, $buzz_why says why.
buzz_container() {
  local vols vol ids=""
  buzz_c=""; buzz_why=""
  if [ "$BUZZ" != auto ]; then
    if [ "$(docker inspect -f '{{.State.Running}}' "$BUZZ" 2>/dev/null)" != true ]; then
      buzz_why="container $BUZZ is not running"; return 1
    fi
    buzz_c="$BUZZ"; return 0
  fi
  command -v docker >/dev/null || return 2
  if ! vols="$(docker volume ls -q --filter label=com.buzz.volume=postgres 2>&1)"; then
    buzz_why="docker does not answer: $vols"; return 1
  fi
  [ -n "$vols" ] || return 2
  for vol in $vols; do ids+=" $(docker ps --format '{{.Names}}' --filter "volume=$vol" 2>/dev/null)"; done
  # shellcheck disable=SC2086
  set -- $ids
  if [ "$#" = 0 ]; then buzz_why="the relay's Postgres container is not running"; return 1; fi
  if [ "$#" -gt 1 ]; then buzz_why="more than one container has a Buzz Postgres volume: name one in WS_BACKUP_BUZZ"; return 1; fi
  buzz_c="$1"
}

# A shell line in the relay's Postgres container, as the database's superuser; $PGDB is the relay's database.
buzz_pg() { docker exec -i "$buzz_c" sh -c 'export PGUSER="${POSTGRES_USER:-postgres}"; PGDB="${POSTGRES_DB:-$PGUSER}"; '"$1"; }

buzz_drop_scratch() {
  [ "$buzz_scratch_made" = 1 ] || return 0
  buzz_pg "dropdb --if-exists --force $BUZZ_SCRATCH" >/dev/null 2>&1 && buzz_scratch_made=0
}

# Copies the relay's database to $BUZZ_SCRATCH in the same Postgres and removes the
# DMs from the copy (buzz-without-dms.sql). The live database is only read.
buzz_copy_without_dms() {
  local name=buzz size free codes report newest errors="$tmp_dir/buzz.err"
  [ -r "$BUZZ_FILTER" ] || { err "$name: $BUZZ_FILTER is missing"; return 1; }
  size="$(buzz_pg 'psql -At -d "$PGDB" -c "select pg_database_size(current_database())"' 2>/dev/null)"
  free="$(buzz_pg 'df -Pk "${PGDATA:-/var/lib/postgresql/data}" | awk "NR==2 {print \$4}"' 2>/dev/null)"
  if ! [[ "$size" =~ ^[0-9]+$ && "$free" =~ ^[0-9]+$ ]]; then
    err "$name: cannot read the database's size and the free disk space in container $buzz_c"; return 1
  fi
  # The copy and the write-ahead log it causes sit next to the live database.
  # A full disk would stop the relay, so the copy is not started without room for it.
  if [ $((free / 1024)) -lt $((size / 1048576 * 2 + 2048)) ]; then
    err "$name: not enough free disk for the copy without DMs: the database has $((size / 1048576)) MB, $((free / 1024)) MB are free, twice the database plus 2048 MB are needed"
    return 1
  fi
  buzz_scratch_made=1
  if ! buzz_pg "dropdb --if-exists --force $BUZZ_SCRATCH && createdb $BUZZ_SCRATCH" >/dev/null 2>"$errors"; then
    err "$name: cannot create the scratch database"; sed 's/^/    /' "$errors" >&2; return 1
  fi
  buzz_pg 'pg_dump -Fc -Z0 "$PGDB"' 2>"$errors" | buzz_pg "pg_restore -d $BUZZ_SCRATCH" 2>>"$errors"
  codes=("${PIPESTATUS[@]}")
  if [ "${codes[0]}" != 0 ] || [ "${codes[1]}" != 0 ]; then
    err "$name: copying the database inside container $buzz_c failed"; sed 's/^/    /' "$errors" >&2; return 1
  fi
  if ! report="$(buzz_pg "psql -q -At -v ON_ERROR_STOP=1 -d $BUZZ_SCRATCH -f -" < "$BUZZ_FILTER" 2>"$errors")" || [ -z "$report" ]; then
    err "$name: removing the DMs from the copy failed, nothing is stored"; sed 's/^/    /' "$errors" >&2; return 1
  fi
  log "$name: left out of the dump: $report"
  newest="$(buzz_pg 'psql -At -d "$PGDB" -c "select max(version) from _sqlx_migrations"' 2>/dev/null)"
  if [[ "$newest" =~ ^[0-9]+$ ]] && [ "$newest" -gt "$BUZZ_FILTER_CHECKED" ]; then
    log "$name: WARNING: the relay's database (migration $newest) is newer than the one the DM filter was checked with ($BUZZ_FILTER_CHECKED): README, \"The Buzz relay's database\""
  fi
}

snapshot_buzz() {
  local name=buzz status stamp out part="$tmp_dir/buzz.part" codes entries source='"$PGDB"'
  [ "$BUZZ" = off ] && return
  buzz_container; status=$?
  if [ "$status" = 2 ]; then
    # Like a missing SQLite database: fine on a machine that never had the relay,
    # an error once it has been backed up from here.
    if ls "$BACKUP_DIR/$name/$name"-*"$BUZZ_SUFFIX" >/dev/null 2>&1; then err "$name: no Buzz relay database on this machine any more"
    else log "$name: no Buzz relay on this machine, skipped"; fi
    return
  fi
  if [ "$status" != 0 ]; then err "$name: $buzz_why"; return; fi
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  out="$BACKUP_DIR/$name/$name-$stamp$BUZZ_SUFFIX"
  mkdir -p "$BACKUP_DIR/$name"
  if [ "$BUZZ_KEEP_DMS" != yes ]; then
    if ! buzz_copy_without_dms; then buzz_drop_scratch; return; fi
    source="$BUZZ_SCRATCH"
  fi
  # pg_dump gives a consistent state while the relay keeps writing. Custom format,
  # not compressed by pg_dump: zstd packs it like the other snapshots, and nothing
  # unpacked is written to the disk.
  buzz_pg "exec pg_dump -Fc -Z0 $source" | zstd -q -19 -T0 -f -o "$part"
  codes=("${PIPESTATUS[@]}")
  buzz_drop_scratch
  if [ "${codes[0]}" != 0 ]; then err "$name: pg_dump in container $buzz_c failed"; return; fi
  if [ "${codes[1]}" != 0 ] || ! zstd -tq "$part"; then err "$name: compression failed"; return; fi
  # The dump must be one Postgres can read: its table of contents lists the objects.
  entries="$(zstd -dcq "$part" | docker exec -i "$buzz_c" pg_restore --list 2>/dev/null | grep -c '^[0-9]' || true)"
  if [ "${entries:-0}" -lt 1 ]; then err "$name: pg_restore cannot read the dump"; return; fi
  mv "$part" "$out"
  log "$name: $(basename "$out") $(stat -c %s "$out") bytes, $entries objects"
  if [ "$buzz_scratch_made" = 1 ]; then err "$name: the scratch database $BUZZ_SCRATCH could not be dropped in container $buzz_c"; fi
}

prune() { # name [suffix]: delete snapshots older than KEEP_DAYS, but never the newest one
  local name="$1" suffix="${2:-.db.zst}" f base stamp cutoff first=1
  cutoff="$(date -u -d "$KEEP_DAYS days ago" +%Y%m%dT%H%M%SZ)" || { err "$name: cannot compute the retention cutoff"; return; }
  while IFS= read -r f; do        # newest first
    if [ "$first" = 1 ]; then first=0; continue; fi
    base="$(basename "$f")"
    stamp="${base#"$name"-}"; stamp="${stamp%"$suffix"}"
    [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || continue
    [[ "$stamp" < "$cutoff" ]] && rm -f "$f" && { log "$name: pruned $base"; pruned+=("$name"); }
  done < <(ls -1 "$BACKUP_DIR/$name"/"$name"-*"$suffix" 2>/dev/null | sort -r)
}

for entry in $DATABASES; do
  name="${entry%%=*}"; path="${entry#*=}"
  snapshot "$name" "$path"
  prune "$name"
done

snapshot_buzz
prune buzz "$BUZZ_SUFFIX"

if [ -n "$PUSH_TARGET" ]; then
  # ssh uses the first value it sees for an option, so these only fill in what the env file left out
  args=(-a --partial "--chmod=D700,F600" --exclude '/.tmp/' -e "$PUSH_SSH -o ConnectTimeout=30 -o ServerAliveInterval=30 -o ServerAliveCountMax=4")
  if [ "$PUSH_DELETE" != "no" ]; then
    # Not a mirror: the remote copy deletes only in the directory of a database that pruned
    # a snapshot here in this run. What is missing here is then older than the pruned one,
    # so past the window. A mirror would empty the remote copy the night after this
    # directory was lost (new server), which is the case the copy is for.
    for name in "${pruned[@]}"; do args+=(--filter "risk /$name/*"); done
    args+=(--filter 'protect *' --delete)
  fi
  log "pushing to $PUSH_TARGET (gives up after $PUSH_TIMEOUT)"
  if timeout "$PUSH_TIMEOUT" rsync "${args[@]}" "$BACKUP_DIR/" "$PUSH_TARGET"; then
    log "pushed to the remote copy"
  else
    err "rsync to the remote copy failed"
  fi
fi

exit "$failed"
