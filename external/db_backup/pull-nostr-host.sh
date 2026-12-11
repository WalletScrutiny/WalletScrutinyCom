#!/usr/bin/env bash
# Run on your own machine: copy the WalletScrutiny relay's events and the Blossom
# server's index and files from the machine both run on (files.nostr.info).
#
#   ./pull-nostr-host.sh [options] [user@host [local-dir [ssh-key]]]
#
#   --all-blobs   copy every Blossom file, the orphans too
#   --no-blobs    only the relay's events and the Blossom index
#   --verify      only hash every Blossom file already here against its name
#                 (reads and decompresses all of them)
#
# host defaults to $BLOSSOM_SSH_HOST or files.nostr.info (as checkBlossomSpam.mjs),
# local-dir to ~/walletscrutiny-nostr-host-backup. The login must be able to read
# the Blossom data and to run strfry (root on that machine).
#
# What it writes below local-dir:
#   relay/events-<UTC time>.jsonl.zst     every event of the relay (strfry export)
#   blossom/sqlite-<UTC time>.db.zst      the Blossom index, a consistent snapshot
#   blossom/blobs/<sha256>[.ext].zst      the files, each compressed with zstd
#   blossom/blobs-<UTC time>.tsv          every file on the server and what was decided
#
# A Blossom file is copied if its hash appears in an event of the export just
# taken (or in the repository's local event backup, backup/nostr-*-events, if
# there is one), or if it is older than the relay and so cannot be judged
# (MIN_CREATED_AT of checkBlossomSpam.mjs). The rest are orphans and are skipped.
# Before it fetches files it estimates the room they need (they compress to about
# WS_COMPRESSION_FACTOR of their size, 0.55 if not set) and stops if less is free.
# No backup is ever deleted here. Exit status 1 if a step or a check failed.
# Needs ssh, rsync, zstd and sha256sum here; python3 and rsync on the server.
# See README.md, "The relay and the Blossom server".
set -euo pipefail
umask 077
export LC_ALL=C

# Blobs uploaded before the relay existed cannot be judged: relays have lost
# events from that time. Same value as MIN_CREATED_AT in
# scripts/verifications/checkBlossomSpam.mjs.
RELAY_SINCE=1775900133

# where things are on the server (external/configs/strfry, external/configs/blossom-server)
BLOSSOM_DATA="${WS_BLOSSOM_DATA:-/root/blossom-server/data}"
STRFRY_BIN="${WS_STRFRY_BIN:-/usr/local/bin/strfry}"
STRFRY_CONF="${WS_STRFRY_CONF:-/etc/strfry/strfry.conf}"
STRFRY_USER="${WS_STRFRY_USER:-strfry}"
# The files are fetched this many bytes at a time and compressed in between, so
# the uncompressed files of one batch are all the extra room a run needs.
BATCH_BYTES="${WS_BATCH_BYTES:-4294967296}"
# What the stored files take of their size on the server, estimated: the room a
# run needs is worked out from it before any file is fetched. Measured on the
# server's files, 2026-12-11: APKs (two thirds of the bytes) are stored at 0.44,
# casts and logs below 0.1, other archives do not shrink; together about 0.5.
# The default is a bit above that, so the estimate errs towards too much room.
COMPRESSION_FACTOR="${WS_COMPRESSION_FACTOR:-0.55}"

all_blobs=0; no_blobs=0; verify_only=0
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --all-blobs) all_blobs=1 ;;
    --no-blobs) no_blobs=1 ;;
    --verify) verify_only=1 ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 1 ;;
    *) args+=("$1") ;;
  esac
  shift
done
remote="${args[0]:-${BLOSSOM_SSH_HOST:-files.nostr.info}}"
dest="${args[1]:-$HOME/walletscrutiny-nostr-host-backup}"
key="${args[2]:-}"
ssh_cmd=(ssh -o BatchMode=yes)
[ -n "$key" ] && ssh_cmd+=(-i "$key" -o IdentitiesOnly=yes)

fail() { echo "ERROR: $*" >&2; exit 1; }
if ! awk -v f="$COMPRESSION_FACTOR" 'BEGIN { exit !(f ~ /^([0-9]+\.?[0-9]*|\.[0-9]+)$/ && f + 0 <= 1) }'; then
  fail "WS_COMPRESSION_FACTOR must be a number from 0 to 1 (0.55: stored files take 55 % of their size), not '$COMPRESSION_FACTOR'"
fi
for tool in ssh rsync zstd awk; do
  command -v "$tool" >/dev/null || fail "$tool is not installed here"
done
# sha256 of what it reads
if command -v sha256sum >/dev/null; then sha256() { sha256sum | cut -d' ' -f1; }
elif command -v shasum >/dev/null; then sha256() { shasum -a 256 | cut -d' ' -f1; }
else fail "neither sha256sum nor shasum is installed here"; fi

human() { awk -v b="$1" 'BEGIN { split("B KB MB GB TB", u, " "); i = 1; while (b >= 1024 && i < 5) { b /= 1024; i++ } printf (i == 1 ? "%d %s" : "%.1f %s"), b, u[i] }'; }

blobs_dir="$dest/blossom/blobs"
incoming="$dest/blossom/.incoming"
blob_name='^[0-9a-f]{64}(\.[A-Za-z0-9]+)*$'

# the blobs in a directory, one name per line
blobs_in() { (cd "$1" && find . -maxdepth 1 -type f | sed 's|^\./||' | grep -E "$blob_name" | sort) || true; }

# A file that does not match its name is moved out of the way, so that the next
# run fetches it again and reports again.
bad_blob() {
  mkdir -p "$dest/blossom/bad"
  mv -f "$1" "$dest/blossom/bad/"
  echo "BAD  $(basename "$1"): content does not match its name, moved to $dest/blossom/bad/" >&2
}

# Store what rsync delivered: each file in .incoming/ becomes blobs/<name>.zst
# and is removed. Before that the compressed file is read back and hashed against
# the name, so what is stored is known to decompress to the file the name stands for.
pack_incoming() {
  local name bad=0
  packed_count=0; packed_raw=0; packed_stored=0
  while IFS= read -r name; do
    zstd -q -f -9 -T0 "$incoming/$name" -o "$tmp/pack.zst" \
      || fail "could not compress $name (disk full?); it stays in $incoming and is stored by the next run"
    if [ "$(zstd -dc "$tmp/pack.zst" | sha256)" != "${name%%.*}" ]; then
      rm -f "$tmp/pack.zst"
      bad_blob "$incoming/$name"
      bad=1
      continue
    fi
    packed_raw=$((packed_raw + $(wc -c < "$incoming/$name")))
    packed_stored=$((packed_stored + $(wc -c < "$tmp/pack.zst")))
    mv -f "$tmp/pack.zst" "$blobs_dir/$name.zst"
    rm -f "$incoming/$name"
    packed_count=$((packed_count + 1))
  done < <(blobs_in "$incoming")
  return "$bad"
}

if [ "$verify_only" = 1 ]; then
  [ -d "$blobs_dir" ] || fail "no Blossom files in $blobs_dir"
  echo "Hashing the Blossom files in $blobs_dir ..."
  status=0; count=0
  while IFS= read -r name; do
    count=$((count + 1))
    case "$name" in
      *.zst) got="$(zstd -dc "$blobs_dir/$name" 2>/dev/null | sha256)" || true ;;
      # stored as it was by the first version of this script; the next run compresses it
      *) got="$(sha256 < "$blobs_dir/$name")" ;;
    esac
    if [ "$got" != "${name%%.*}" ]; then
      bad_blob "$blobs_dir/$name"
      status=1
    fi
  done < <(blobs_in "$blobs_dir")
  echo "  $count file(s) hashed"
  [ "$status" = 0 ] && echo "all match"
  exit "$status"
fi

mkdir -p "$dest/relay" "$dest/blossom/blobs"
tmp="$(mktemp -d "$dest/.tmp.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
status=0

# The server side of the Blossom steps: python3 reads this from stdin.
cat > "$tmp/remote.py" <<'PY'
import hashlib, os, pwd, re, shutil, sqlite3, subprocess, sys, tempfile

cmd, data, strfry, strfry_conf, strfry_user = sys.argv[1:6]
db = os.path.join(data, "sqlite.db")
blobs = os.path.join(data, "blobs")

def die(message):
    sys.stderr.write("ERROR: on the server: " + message + "\n")
    sys.exit(1)

def connect():
    return sqlite3.connect("file:" + db + "?mode=ro", uri=True)

if cmd == "check":
    if not os.path.isfile(db) or not os.access(db, os.R_OK):
        die("cannot read " + db + " (log in as a user that can, root)")
    if not os.path.isdir(blobs) or not os.access(blobs, os.R_OK | os.X_OK):
        die("cannot read " + blobs)
    if not shutil.which("rsync"):
        die("rsync is not installed (apt install rsync)")
    if not os.access(strfry, os.X_OK):
        die("no strfry at " + strfry)
    if not os.access(strfry_conf, os.R_OK):
        die("cannot read " + strfry_conf)
    print("ok")

elif cmd == "export":
    # Every strfry command first raises its open-files limit to relay.nofiles of
    # the config (1000000) and gives up if it may not; a login may not (limits.conf:
    # 20000), only the service may. The export needs no such limit, so it runs from
    # a copy of the config with nofiles = 0 ("do not set"). strfry reads its
    # database as the user the relay runs as; root steps down to it.
    with open(strfry_conf) as handle:
        config = re.sub(r"(?m)^(\s*nofiles\s*=).*$", r"\1 0", handle.read())
    fd, copy = tempfile.mkstemp(prefix="strfry-export-", suffix=".conf")
    try:
        os.write(fd, config.encode())
        os.close(fd)
        os.chmod(copy, 0o644)
        argv = [strfry, "--config", copy, "export"]
        if os.geteuid() == 0:
            try:
                pwd.getpwnam(strfry_user)
                argv = ["runuser", "-u", strfry_user, "--"] + argv
            except KeyError:
                pass
        status = subprocess.call(argv)
    finally:
        os.remove(copy)
    sys.exit(status)

elif cmd == "snapshot":
    # sqlite's backup API: a consistent copy while the server keeps writing
    fd, snap = tempfile.mkstemp(prefix="blossom-snapshot-", suffix=".db", dir="/var/tmp")
    os.close(fd)
    try:
        src, dst = connect(), sqlite3.connect(snap)
        src.backup(dst)
        src.close()
        result = dst.execute("PRAGMA integrity_check").fetchall()
        dst.close()
        if result != [("ok",)]:
            die("the snapshot of " + db + " fails the integrity check: " + repr(result[:3]))
        digest = hashlib.sha256()
        with open(snap, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
                sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
        sys.stderr.write("sha256=" + digest.hexdigest() + "\n")
    finally:
        for path in (snap, snap + "-wal", snap + "-shm", snap + "-journal"):
            if os.path.exists(path):
                os.remove(path)

elif cmd == "list":
    # name <tab> size <tab> upload time (from the index, "-" if it has no row)
    con = connect()
    uploaded = dict(con.execute("SELECT sha256, uploaded FROM blobs"))
    con.close()
    seen, other = set(), 0
    for name in sorted(os.listdir(blobs)):
        path = os.path.join(blobs, name)
        if not os.path.isfile(path):
            continue
        if not re.match(r"^[0-9a-f]{64}(\.[A-Za-z0-9]+)*$", name):
            other += 1
            continue
        sha = name.split(".", 1)[0]
        seen.add(sha)
        print("%s\t%d\t%s" % (name, os.path.getsize(path), uploaded.get(sha, "-")))
    missing = len(set(uploaded) - seen)
    sys.stderr.write("note other=%d missing=%d\n" % (other, missing))

else:
    die("unknown step " + cmd)
PY

remote_py() { "${ssh_cmd[@]}" "$remote" "python3 - $1 '$BLOSSOM_DATA' '$STRFRY_BIN' '$STRFRY_CONF' '$STRFRY_USER'" < "$tmp/remote.py"; }

echo "[1/4] Checking $remote ..."
remote_py check > "$tmp/check" || fail "cannot use $remote (ssh access, python3, paths: see above)"
[ "$(cat "$tmp/check")" = ok ] || fail "unexpected answer from $remote: $(head -c 200 "$tmp/check")"

# --- the relay: every event, as strfry writes them (one JSON object per line) ---
echo "[2/4] Relay: exporting the events ..."
events="$dest/relay/events-$stamp.jsonl.zst"
if ! remote_py export 2> "$tmp/export.err" | zstd -q -T0 -o "$tmp/events.zst"; then
  cat "$tmp/export.err" >&2
  fail "the export of the relay's events failed; nothing of this run was stored"
fi
zstd -dc "$tmp/events.zst" | awk '
  /^\{"/ && /\}$/ { good++; next }
  { bad++ }
  END { printf "%d %d\n", good, bad }' > "$tmp/event-count"
read -r event_count event_bad < "$tmp/event-count"
if [ "$event_count" -eq 0 ] || [ "$event_bad" -ne 0 ]; then
  cat "$tmp/export.err" >&2
  fail "the export is not what strfry writes ($event_count events, $event_bad other lines); not stored"
fi
previous="$(find "$dest/relay" -maxdepth 1 -name 'events-*.jsonl.zst' | sort | tail -n 1)"
mv "$tmp/events.zst" "$events"
echo "  $event_count events, $(human "$(wc -c < "$events")") -> $events"
if [ -n "$previous" ]; then
  previous_count="$(zstd -dc "$previous" | wc -l)"
  if [ "$event_count" -lt $((previous_count / 2)) ]; then
    echo "WARNING: the snapshot before this one ($previous) had $previous_count events, this one has $event_count" >&2
    status=1
  fi
fi

# --- Blossom: the index ---
echo "[3/4] Blossom: snapshot of the index ..."
index="$dest/blossom/sqlite-$stamp.db.zst"
remote_py snapshot > "$tmp/sqlite.db" 2> "$tmp/snapshot.err" || { cat "$tmp/snapshot.err" >&2; fail "the snapshot of the Blossom index failed"; }
want="$(sed -n 's/^sha256=//p' "$tmp/snapshot.err")"
if [ -z "$want" ] || [ "$(sha256 < "$tmp/sqlite.db")" != "$want" ]; then
  cat "$tmp/snapshot.err" >&2
  fail "the Blossom index arrived damaged (its hash differs from the one the server took); not stored"
fi
zstd -q -T0 --rm "$tmp/sqlite.db" -o "$tmp/sqlite.db.zst"
mv "$tmp/sqlite.db.zst" "$index"
echo "  integrity check ok on the server, same hash here, $(human "$(wc -c < "$index")") -> $index"

if [ "$no_blobs" = 1 ]; then
  echo "[4/4] Blossom files: skipped (--no-blobs)"
  exit "$status"
fi

# --- Blossom: the files ---
# The list is taken after the export, so every file an exported event can point
# to is in it. A file uploaded since then is judged in the next run, when its
# event is in the export.
echo "[4/4] Blossom: the files ..."
remote_py list > "$tmp/blobs.tsv" 2> "$tmp/list.err" || { cat "$tmp/list.err" >&2; fail "could not list the Blossom files"; }
grep -v '^note ' "$tmp/list.err" >&2 || true
if grep -qvE "^[0-9a-f]{64}(\.[A-Za-z0-9]+)*$(printf '\t')[0-9]+$(printf '\t')([0-9]+|-)\$" "$tmp/blobs.tsv"; then
  fail "the list of Blossom files from $remote has a line that is not a blob; nothing copied"
fi
other="$(sed -n 's/^note other=\([0-9]*\) .*/\1/p' "$tmp/list.err")"
missing="$(sed -n 's/^note .*missing=\([0-9]*\)$/\1/p' "$tmp/list.err")"
[ "${other:-0}" = 0 ] || echo "  note: $other file(s) in the blobs directory are not named like a blob; not copied"
[ "${missing:-0}" = 0 ] || echo "  note: $missing blob(s) of the index have no file on the server"

# which of the server's hashes does an event mention (in a tag or in the text)
cut -f1 "$tmp/blobs.tsv" | cut -d. -f1 | sort -u > "$tmp/hashes"
: > "$tmp/referenced"
if [ -s "$tmp/hashes" ]; then
  # grep: finding nothing is an answer, any other failure is not
  mentioned() { grep -oFf "$tmp/hashes" || [ "$?" -eq 1 ]; }
  zstd -dc "$events" | mentioned >> "$tmp/referenced" || fail "could not search the events for the Blossom hashes; nothing copied"
  # the repository's event backup also holds events the relay has since replaced
  repo_backup="$(cd "$(dirname "$0")/../.." && pwd)/backup"
  for dir in "$repo_backup"/nostr-*-events; do
    [ -d "$dir" ] || continue
    before="$(sort -u "$tmp/referenced" | wc -l)"
    find "$dir" -type f -name '*.json' -exec cat {} + | mentioned >> "$tmp/referenced" || fail "could not search $dir for the Blossom hashes; nothing copied"
    echo "  $(($(sort -u "$tmp/referenced" | wc -l) - before)) more file(s) are named only by events in $dir"
  done
fi
sort -u "$tmp/referenced" -o "$tmp/referenced"

report="$dest/blossom/blobs-$stamp.tsv"
awk -F'\t' -v OFS='\t' -v since="$RELAY_SINCE" -v all="$all_blobs" -v refs="$tmp/referenced" '
  BEGIN { while ((getline line < refs) > 0) referenced[line] = 1 }
  {
    hash = $1; sub(/\..*/, "", hash)
    if (hash in referenced) verdict = "referenced"
    else if ($3 == "-") verdict = "not-in-index"
    else if ($3 + 0 < since) verdict = "older-than-relay"
    else verdict = (all == 1 ? "orphan-copied" : "orphan-skipped")
    print $1, $2, $3, verdict
  }' "$tmp/blobs.tsv" > "$tmp/report.tsv"
mv "$tmp/report.tsv" "$report"

summary() {
  awk -F'\t' -v verdict="$1" '$4 == verdict { count++; bytes += $2 } END { printf "%d %d\n", count, bytes }' "$report"
}
line() {
  local count bytes
  read -r count bytes <<< "$(summary "$1")"
  [ "$count" -gt 0 ] && printf '  %6d  %10s  %s\n' "$count" "$(human "$bytes")" "$2"
  return 0
}
line referenced "named by an event: copied"
line older-than-relay "older than the relay, cannot be judged: copied"
line not-in-index "not in the Blossom index, cannot be judged: copied"
line orphan-copied "orphans: copied (--all-blobs)"
line orphan-skipped "orphans: not copied"
echo "  the list: $report"

if [ -s "$tmp/hashes" ] && [ ! -s "$tmp/referenced" ]; then
  echo "WARNING: no event names any of the Blossom files; check the export and the list above" >&2
  status=1
fi

awk -F'\t' '$4 != "orphan-skipped" { print $1 }' "$report" > "$tmp/wanted"
if [ ! -s "$tmp/wanted" ]; then
  echo "  nothing to copy"
  exit "$status"
fi

# Left by an earlier run: files that arrived but were not stored yet (the run was
# cut off), and files the first version of this script stored as they were.
mkdir -p "$incoming"
find "$incoming" -maxdepth 1 -type f -name '.*' -exec rm -f {} +   # rsync's unfinished temporary files
if [ -d "$blobs_dir/.partial" ] && [ ! -e "$incoming/.partial" ]; then
  mv "$blobs_dir/.partial" "$incoming/.partial"
fi
while IFS= read -r name; do
  case "$name" in *.zst) ;; *) mv "$blobs_dir/$name" "$incoming/$name" ;; esac
done < <(blobs_in "$blobs_dir")
pack_incoming || status=1
[ "$packed_count" -eq 0 ] || echo "  $packed_count file(s) of an earlier run compressed: $(human "$packed_raw") stored as $(human "$packed_stored")"

# What is not here yet, in batches of BATCH_BYTES. Blobs never change, so a
# file that is stored is never fetched again.
awk -F'\t' -v OFS='\t' '$4 != "orphan-skipped" { print $1, $2 }' "$report" |
  while IFS=$'\t' read -r name size; do
    [ -f "$blobs_dir/$name.zst" ] || printf '%s\t%s\n' "$name" "$size"
  done |
  awk -F'\t' -v OFS='\t' -v limit="$BATCH_BYTES" '
    BEGIN { batch = 1 }
    { if (bytes > 0 && bytes + $2 > limit) { batch++; bytes = 0 }
      bytes += $2; print batch, $1, $2 }' > "$tmp/fetch.tsv"
free_here() { echo $(($(df -Pk "$dest" | awk 'NR == 2 { print $4 }') * 1024)); }
if [ -s "$tmp/fetch.tsv" ]; then
  batches="$(tail -n 1 "$tmp/fetch.tsv" | cut -f1)"
  # What the run needs: the stored files, estimated, and at its peak the room the
  # check before each batch asks for (twice the batch) on top of what is stored by then.
  read -r need stored peak <<< "$(awk -F'\t' -v factor="$COMPRESSION_FACTOR" '
    { bytes[$1] += $3; total += $3; last = $1 }
    END {
      for (batch = 1; batch <= last; batch++) {
        if (stored + 2 * bytes[batch] > peak) peak = stored + 2 * bytes[batch]
        stored += factor * bytes[batch]
      }
      printf "%.0f %.0f %.0f\n", total, stored, peak
    }' "$tmp/fetch.tsv")"
  free="$(free_here)"
  percent="$(awk -v f="$COMPRESSION_FACTOR" 'BEGIN { printf "%.0f", f * 100 }')"
  echo "  to fetch: $(wc -l < "$tmp/fetch.tsv" | tr -d ' ') file(s), $(human "$need") before compression, in $batches batch(es)"
  echo "  disk needed: about $(human "$stored") for the stored files (estimated at $percent % of their size, WS_COMPRESSION_FACTOR=$COMPRESSION_FACTOR), $(human "$peak") at the peak of the run; free in $dest: $(human "$free")"
  if [ "$peak" -ge "$free" ]; then
    fail "not enough room in $dest: the run needs about $(human "$peak"), $(human "$free") are free. No Blossom file was fetched; the relay's events and the index are stored. Free some room or name another directory. If you know the files compress better than estimated, set WS_COMPRESSION_FACTOR lower"
  fi
  run_raw=0; run_stored=0
  batch=1
  while [ "$batch" -le "$batches" ]; do
    awk -F'\t' -v batch="$batch" '$1 == batch { print $2 }' "$tmp/fetch.tsv" > "$tmp/batch"
    batch_bytes="$(awk -F'\t' -v batch="$batch" '$1 == batch { bytes += $3 } END { printf "%d\n", bytes }' "$tmp/fetch.tsv")"
    # the files of the batch as they are, plus, at worst, as much again compressed
    free="$(free_here)"
    if [ $((batch_bytes * 2)) -ge "$free" ]; then
      echo "ERROR: not enough room in $dest for the next files: $(human "$batch_bytes") to fetch, twice that needed while they are compressed, $(human "$free") free. What is stored stays; run again to continue" >&2
      status=1
      break
    fi
    # -z: most of the bytes are APKs, and those hold their code uncompressed, so they
    # travel at about half their size (measured on files of the server, 2026-12-11).
    # A transfer that was cut off continues from .partial/ in the next run.
    fetched=1
    rsync -az --partial-dir=.partial --files-from="$tmp/batch" \
      -e "${ssh_cmd[*]}" "$remote:$BLOSSOM_DATA/blobs/" "$incoming/" || fetched=0
    pack_incoming || status=1
    echo "  batch $batch/$batches: $packed_count file(s), $(human "$packed_raw") stored as $(human "$packed_stored")"
    run_raw=$((run_raw + packed_raw)); run_stored=$((run_stored + packed_stored))
    if [ "$fetched" = 0 ]; then
      echo "ERROR: rsync of the Blossom files from $remote failed; run again to continue" >&2
      status=1
      break
    fi
    batch=$((batch + 1))
  done
  if [ "$run_raw" -gt 0 ]; then
    echo "  this run: $(human "$run_raw") stored as $(human "$run_stored"), $(awk -v s="$run_stored" -v r="$run_raw" 'BEGIN { printf "%.0f", s * 100 / r }') % of their size (estimated: $percent %)"
  fi
else
  echo "  every file is here already"
fi

# every wanted file must be here now
lacking=0
while IFS= read -r name; do
  [ -f "$blobs_dir/$name.zst" ] || lacking=$((lacking + 1))
done < "$tmp/wanted"
if [ "$lacking" -gt 0 ]; then
  echo "ERROR: $lacking file(s) that should have been copied are not here" >&2
  status=1
fi
[ "$status" = 0 ] && echo "done: $dest"
exit "$status"
