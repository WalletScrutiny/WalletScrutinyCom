# Database backup

Nightly snapshots of the SQLite databases the WalletScrutiny services keep on the
build server and of the Buzz relay's Postgres database, copied to another server,
and a script to pull them to your own machine.

| Name | Written by | Database |
|------|-----------|----------|
| `verifications` | build server | `/var/lib/walletscrutiny-build-server/verifications.db` |
| `assets` | source analysis | `/var/lib/walletscrutiny-source-analysis/assets.db` |
| `notifications` | WS notifications | `/var/lib/walletscrutiny-ws-notifications/notifications.db` |
| `dep-rebuilder` | dependency rebuilder | `/var/lib/dep-rebuilder/data/dep-rebuilder.db` |
| `buzz` | Buzz relay (`buzz.walletscrutiny.com`) | the Postgres database in the relay's container, without the DMs |

Not included: Uptime Kuma, and everything of the Buzz relay but its database: the uploaded
files, the git repositories and its `.env` (repository README, "The Buzz relay").
`WS_BACKUP_DATABASES` takes more `name=path` pairs.

The WalletScrutiny relay and the Blossom server run on another machine and are not
part of the nightly run: `pull-nostr-host.sh` copies them to your machine, see
[The relay and the Blossom server](#the-relay-and-the-blossom-server).

How it works (`backup.sh`, run by `walletscrutiny-db-backup.timer` at 03:30 UTC):

1. `sqlite3 .backup` takes a consistent snapshot while the service keeps writing.
2. `PRAGMA integrity_check` on the snapshot. A snapshot that fails is not stored
   and the unit fails.
3. `zstd` into `/var/lib/walletscrutiny-db-backup/<name>/<name>-<UTC time>.db.zst`.
4. Retention: snapshots older than 21 days are deleted (`WS_BACKUP_KEEP_DAYS`).
   The newest snapshot of each database is always kept, even if it is older.
5. `rsync` of the directory to `WS_BACKUP_PUSH_TARGET`, if set. The remote copy
   holds the same 3 weeks: when a database prunes a snapshot here, that database's
   directory there is brought in line. It is not a mirror: nothing is deleted there
   for a database that pruned nothing in that run, so losing this directory (new
   server) does not empty the remote copy. `WS_BACKUP_PUSH_DELETE=no` makes it keep
   everything.

The rebuilder's database belongs to its own user `dep-rebuilder` (build code runs as
that user, so it does not run as `build-server`). The backup reads it as `build-server`
with the supplementary group `dep-rebuilder`, which `deploy:db-backup` adds through a
drop-in once that group exists; `db.mjs` of the rebuilder makes the data directory 770
and the database 660 on its next start (a WAL database is also written when read).
Before the rebuilder is deployed the database is skipped, not an error; deploy the
backup again after `deploy:dep-rebuilder` (until then the unit fails with "no
permission to read"). The same key and web-host account serve all four databases:
`dep-rebuilder` cannot read that key.

One database failing (missing file, failed check) does not stop the others; the
unit then ends with exit status 1, so `systemctl --failed` and the journal show it.

### The Buzz relay's database

The Buzz relay's database is not a file but a Postgres server in a Docker
container, so its snapshot is a dump, and the dump holds no DMs:

1. The script looks for the running container that uses the Docker volume labelled
   `com.buzz.volume=postgres` (upstream's Compose files label it so). `WS_BACKUP_BUZZ`
   in the `env` file names the container instead, or turns this part off with `off`.
2. It copies the relay's database into a scratch database, `ws_backup_scratch`, in
   the same Postgres (`pg_dump` into `pg_restore`). The live database is only read,
   and the relay keeps running.
3. `buzz-without-dms.sql` removes the DMs from the copy: the DM conversations, their
   messages, reactions, edits and deletions, and every row of another table that
   names one of them. If something of a DM is referenced in a way it cannot follow,
   it stops, nothing is stored and the unit fails.
4. `pg_dump` of the copy, packed by `zstd` into
   `/var/lib/walletscrutiny-db-backup/buzz/buzz-<UTC time>.pgdump.zst`. The copy is
   dropped, also when the unit is stopped in the middle.
5. `pg_restore --list` in the same container must be able to read the dump, or it
   is not stored and the unit fails.
6. Retention and the copy to the other server are the same as for the other snapshots.

The scratch copy needs room next to the live database. Before it starts, the script
compares the database's size with the free space of Postgres's data directory and
refuses, with the numbers in the error, unless twice the database plus 2 GB are free:
a full disk would stop the relay.

What a dump still says about DMs: the relay's audit log keeps one line per event
(who wrote an event in which DM conversation and when, never the text); the log is
a hash chain and is left whole. Encrypted Nostr messages (kind 1059) stay too; the
relay cannot read them.

The filter was checked with relay 0.3.0. It finds messages by the relay's own
structure (a message is a row of `events`, a DM is a channel of type `dm`) and
looks at every table, so a table a later version adds is covered. A later version
that keeps message text somewhere else would need the filter extended. When the
relay's database is newer than the checked one, the run logs a `WARNING` line with
this heading; check the filter against that version and raise
`BUZZ_FILTER_CHECKED` in `backup.sh`.

`WS_BACKUP_BUZZ_KEEP_DMS=yes` in the `env` file dumps the whole database, DMs
included, without the scratch copy.

On a machine that has no such volume this part is skipped, until a dump has been
taken there once: from then on a missing volume makes the unit fail. A volume whose
container is not running always does. The unit can talk to Docker because
`build-server` is in the group `docker`.

**The dump holds every channel message of the relay in clear text, those of
private channels too.** On the other server it can be read by root there and by
whoever has a pull key (below). Set `WS_BACKUP_BUZZ=off` if that server must not
hold it.

## Setting up

**1. Build server: packages and files.** Install the packages once:

```bash
sudo apt install sqlite3 zstd rsync
```

The script and units are deployed from your machine, here and for every later
change (`/opt/db-backup`, root-owned, plus the systemd units; the timer is
enabled; the snapshots and `/etc/walletscrutiny-db-backup/env` are not touched):

```bash
npm run deploy:db-backup          # RUN_NOW=1 takes snapshots right after the deploy
```

**2. Web host (walletscrutiny.com): a directory and a user for the copy.** The
build server already has a key and a pinned `known_hosts` for this host (source
analysis export), so this reuses both. The directory must **not** be
`/srv/source-analysis`: nginx serves that one publicly under `/api/source-analysis/`.
It must not be inside `/var/www/walletscrutiny.com` either (`deploy:prod` empties it).
No nginx location may point at it.

```bash
# On the web host
sudo adduser --disabled-password --gecos '' db-backup
sudo mkdir -p /srv/db-backup && sudo chmod 700 /srv/db-backup && sudo chown db-backup: /srv/db-backup
# sshd reads authorized_keys from the home in /etc/passwd, which is not always
# /home/db-backup (and `~db-backup` only matches it if the account exists)
HOME_DB=$(getent passwd db-backup | cut -d: -f6); echo "home: $HOME_DB"
sudo -u db-backup mkdir -p -m 700 "$HOME_DB/.ssh"
# the public key of the existing source-analysis publish key (on the build server:
# cat /etc/walletscrutiny-source-analysis/publish_ed25519.pub)
echo 'command="rrsync /srv/db-backup",restrict ssh-ed25519 AAAA... source-analysis-publish' \
  | sudo -u db-backup tee "$HOME_DB/.ssh/authorized_keys"
sudo chmod 600 "$HOME_DB/.ssh/authorized_keys"
```

The same key now has two restricted accounts: `source-analysis` (its public
export directory) and `db-backup` (this one). Another host works the same way
with its own key (`ssh-keygen`, `ssh-keyscan`, `rrsync`, as in the source
analysis README, "Setting up from scratch", step 2).

Then on the build server, `/etc/walletscrutiny-db-backup/env`:

```bash
WS_BACKUP_PUSH_TARGET=db-backup@walletscrutiny.com:/
WS_BACKUP_PUSH_SSH="ssh -i /etc/walletscrutiny-source-analysis/publish_ed25519 -o UserKnownHostsFile=/etc/walletscrutiny-source-analysis/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes"
```

The key file stays readable by `build-server` only; the unit can read it but not
change it (`ProtectSystem=strict`).

Check before the first run, like the source analysis does:

```bash
sudo -u build-server rsync -e "$(. /etc/walletscrutiny-db-backup/env; echo "$WS_BACKUP_PUSH_SSH")" --list-only db-backup@walletscrutiny.com:/
```

A line ending in ` .` means it works. `Permission denied (publickey)` means the web
host does not accept the key for `db-backup`: no `authorized_keys` yet, the
`AAAA...` placeholder still in it, or the key line broken across two lines. Without
`BatchMode=yes` ssh would fall back to asking for a password instead.

**3. Start and check.**

The deploy has already enabled the timer. After step 2 (the `env` file), run it
once by hand and look at the result:

```bash
sudo systemctl start --no-block walletscrutiny-db-backup.service      # or RUN_NOW=1 npm run deploy:db-backup
journalctl -fu walletscrutiny-db-backup.service
systemctl list-timers walletscrutiny-db-backup.timer
```

Without `--no-block` the command waits until the copy to the web host is done. The
run ends with `pushed to the remote copy`, or with an `ERROR:` line and exit status 1.

A restore loses at most the last day of writes. A snapshot taken during a long
write is still consistent (the last committed state).

## Pulling to your machine

`pull.sh` copies the snapshots from the web host to a local directory, the Buzz
relay's dumps included, and checks every new file with `zstd -t`. It never deletes locally, so your copy keeps
history beyond the server's retention. It exits with status 1 if the copy or a
check failed. Needs `rsync` and `zstd`.

A key only for this, read-only, on the `db-backup` account of the web host
(`authorized_keys` in the home of `db-backup`, one more line next to the build server's;
`rrsync -ro` limits it to reading `/srv/db-backup`). This keeps your machine off
the build server.

```
command="rrsync -ro /srv/db-backup",restrict ssh-ed25519 AAAA... db-backup-pull
```

Then on your machine, by hand or from a cron job/systemd user timer:

```bash
./pull.sh db-backup@walletscrutiny.com ~/walletscrutiny-db-backups ~/.ssh/db-backup-pull
```

## Restoring

`restore.sh` (deployed to `/opt/db-backup` with the rest) puts the newest snapshot
of each database back in place. Run it as root on the build server:

```bash
/opt/db-backup/restore.sh --check          # fetch, unpack and check; installs nothing
/opt/db-backup/restore.sh                  # all databases
/opt/db-backup/restore.sh assets           # one of them
/opt/db-backup/restore.sh buzz             # the Buzz relay's database (below)
/opt/db-backup/restore.sh --from ~/walletscrutiny-db-backups    # from a directory, not the web host
```

It takes the snapshots from the remote copy (`WS_BACKUP_PUSH_TARGET`, with the
same key the backup pushes with), runs `PRAGMA integrity_check` on each and
installs it with the owner and mode its service expects. If the newest snapshot
of a database is damaged (a copy that was cut off), it reports that, uses the
one before it and ends with exit status 1. A database that exists is never
replaced: to go back to a snapshot on a running server, stop the service, move
the database and its `-wal` and `-shm` files away, run `restore.sh <name>` and
start the service.

`--check` is safe on the server in use. Run it now and then: a backup that was
never restored is not known to work.

By hand, for a snapshot of your choice:

```bash
zstd -d verifications-20261120T033012Z.db.zst -o verifications.db
sqlite3 verifications.db 'PRAGMA integrity_check;'
```

Stop the service, move the file to its path, make `build-server` (`dep-rebuilder`
for that database, mode 660) the owner, start the service. A restored
`notifications.db` is at most a night old; the bot then repeats at most that
night's notifications.

### Restoring the Buzz relay's database

`restore.sh buzz` loads the newest dump that Postgres can read into the relay's
running Postgres container, in one transaction: either everything is restored or
the database stays empty. It only does so while that database has no tables. Run
without a name, `restore.sh` skips the relay while its Postgres does not run.

On a new machine, with the relay's deploy folder and its `.env` in place, start
only Postgres, restore, then start the rest:

```bash
cd <the relay's deploy folder>
docker compose up -d --wait postgres
/opt/db-backup/restore.sh buzz
./run.sh start
```

If the relay has already started once, it has created its tables. Empty the
database first:

```bash
docker compose stop relay
docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
/opt/db-backup/restore.sh buzz
./run.sh start
```

This brings back the channels with their messages, the members and the settings
up to the night of the dump. DMs are not in the dump: after a restore the relay is
as if they had never been opened, and people open them again and start empty.
Uploaded files and git repositories are not in the database: messages that point
to them come back, the files themselves do not.

`restore.sh --check` reads the newest dump with `pg_restore --list` in the running
container and installs nothing.

On a new server, restore the databases before the services first run (repository
README, "Rebuilding the build server from scratch"). The backup can be deployed
at any point: the snapshots on the web host stay until the new server has pruned
for the first time, 3 weeks later.

## The relay and the Blossom server

`pull-nostr-host.sh` copies the events of the WalletScrutiny relay
(`relay.nostr.info`, strfry) and the index and files of the Blossom server
(`files.nostr.info`) to your machine. Both run on one machine; nothing is
installed there and nothing runs there on a timer. Run it by hand or from a cron
job, with an SSH login that can read `/root/blossom-server/data` and run `strfry`
(root):

```bash
./pull-nostr-host.sh                         # files.nostr.info, into ~/walletscrutiny-nostr-host-backup
./pull-nostr-host.sh root@files.nostr.info ~/backups/nostr-host ~/.ssh/some-key
./pull-nostr-host.sh --no-blobs              # only the events and the index
./pull-nostr-host.sh --all-blobs             # the orphans too
./pull-nostr-host.sh --verify                # hash every file already here against its name
```

Needs `ssh`, `rsync`, `zstd` and `sha256sum` on your machine, `python3` and
`rsync` on the server. Both services keep running. The files are compressed for
the transfer and on your disk (`zstd`): two thirds of the bytes are APKs, and
those hold their code uncompressed, so they take a bit under half the room.

| Written below the local directory | What it is |
| --- | --- |
| `relay/events-<UTC time>.jsonl.zst` | every event of the relay, one per line (`strfry export`, one read transaction) |
| `blossom/sqlite-<UTC time>.db.zst` | the Blossom index: a snapshot through SQLite's backup API, `PRAGMA integrity_check` on the server, same hash after the transfer |
| `blossom/blobs/<sha256>[.ext].zst` | the files, named as on the server plus `.zst`; each is decompressed again and hashed against its name before it is stored |
| `blossom/blobs-<UTC time>.tsv` | every file on the server with size, upload time and what was decided |

Which files are copied:

- **named by an event**: the hash appears in an event of the export just taken, in
  a tag or in the text. If the repository has the local event backup
  (`backup/nostr-*-events`, written by `backupNostrVerificationEvents.mjs`), its
  events count too: it also holds events the relay has since replaced.
- **older than the relay** (`MIN_CREATED_AT` of `checkBlossomSpam.mjs`) or **not in
  the index**: these cannot be judged, so they are copied.
- the rest are **orphans** and are not copied; the `.tsv` lists them.

`scripts/verifications/checkBlossomSpam.mjs` judges the same way but narrower (only
the `x` and `output-file` tags of four kinds, read from the local event backup);
here any mention in any event of the relay keeps a file.

Each run adds one snapshot of the events and one of the index and fetches the
files that are not here yet; no backup is ever deleted locally, old snapshots
included. The files come 4 GB at a time (`WS_BATCH_BYTES`) into
`blossom/.incoming/` and are compressed from there, so a run needs room for the
compressed files plus twice one batch. A run that was cut off continues in the
next one, which also compresses the files an earlier version of the script stored
as they were.

Before it fetches files the script estimates that room and prints it next to the
free space of the local directory. If less is free, it stops there: no file is
fetched, the events and the index of that run stay. The estimate takes the stored
files at 0.55 of their size (`WS_COMPRESSION_FACTOR`, a number from 0 to 1). Measured
on the server's files it was about 0.5: APKs 0.44, casts and logs below 0.1, other
archives 1. For the 96 GB of 2026-12-11 that gives 53 GB stored and 59 GB at the
peak of the run. The run prints what the files really took at its end; if that is
far from the estimate, set the factor accordingly. A run that still runs out of
room (the files of one batch shrink less than estimated) stops before that batch
and continues in the next run.

The exit status is 1 if a step failed, a file does not match its
name (it is moved to `blossom/bad/` and fetched again next time), or the export
has less than half the events of the snapshot before it.

Restoring, from the local directory on your machine:

```bash
# relay: into an empty database, as the user the relay runs as, from a copy of the
# config with nofiles = 0 (see below)
zstd -dc relay/events-<UTC time>.jsonl.zst | ssh root@files.nostr.info '
  sed "s/nofiles = .*/nofiles = 0/" /etc/strfry/strfry.conf > /tmp/strfry-import.conf &&
  runuser -u strfry -- /usr/local/bin/strfry --config /tmp/strfry-import.conf import; rm -f /tmp/strfry-import.conf'

# Blossom: with blossom_server.service stopped, then start it. The files go over
# compressed and are unpacked on the server, which needs zstd for it (apt install zstd)
zstd -dc blossom/sqlite-<UTC time>.db.zst | ssh root@files.nostr.info 'cat > /root/blossom-server/data/sqlite.db'
rsync -rt blossom/blobs/ root@files.nostr.info:/root/blossom-server/data/blobs-packed/
ssh root@files.nostr.info 'cd /root/blossom-server/data && mkdir -p blobs &&
  find blobs-packed -type f -name "*.zst" -exec zstd -d -q -f --rm --output-dir-flat blobs {} + && rmdir blobs-packed'
```

The index still lists the orphans that were not copied; the server answers 404
for them.

Why the copy of the config: every `strfry` command first raises its open-files
limit to `relay.nofiles` of `strfry.conf` (1000000) and stops with `Unable to set
NOFILES limit` if it may not. The service may (`LimitNOFILE` in `strfry.service`);
a login as `strfry` may not (`limits.conf`: 20000). `nofiles = 0` means "do not
set". `pull-nostr-host.sh` exports the same way.

## Notes

- `source_analysis` also copies `assets.db` to `backup/` next to the database at
  the start of each run (plain file copy, same disk). It protects against a bad
  run, not a lost server; this backup does not replace or touch it.
- The unit runs as `build-server`, the owner of the databases, with
  `ProtectSystem=strict` and write access only to the data directories of the
  databases and its own state directory. It reaches the Buzz relay's Postgres
  through Docker (`docker exec`), which `build-server` may use as a member of the
  group `docker`.
