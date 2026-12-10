WalletScrutiny
===============

This is the repository backing [WalletScrutiny.com](https://walletscrutiny.com/).

Pull Requests are welcome.

## Nostr Events Specifications

We're using Nostr to decentralize the data of WalletScrutiny so this data can be used in other
applications. If you want to integrate this information into your own application, you can use
the following specifications: [Verifications](./docs/verifications.md).

## Installing Required Dependencies

1. Clone the repository: `git clone https://gitlab.com/walletscrutiny/walletScrutinyCom; cd walletScrutinyCom`
1. Install global dependencies: `apt update; apt install nodejs npm ruby-dev ruby-bundler -y`
1. Install more global dependencies: `npm i --global npm@latest`
1. Install npm stuff: `npm install; npm install` (twice because ... the error I
   got the first time is gone the second time)
1. Install bundler: `gem install bundler:2.1.4`
1. Install bundler stuff: `bundler install`

* Note: when executing `gem install bundler:2.1.4` on a Debian/Ubuntu based system, you could
encounter an error which sounds something like you need to execute it using `sudo`. This is 
not recommended. An alternative method is to configure RubyGems to install gems in your home 
directory and avoid using `sudo` for gem installations, follow these steps:

- Set the home path for gems in your `.bashrc` profile

```
$ nano ~/.bashrc
```

- Change the home and the path at the end of the file:

```
export GEM_HOME="$HOME/gems"
export PATH="$HOME/gems/bin:$PATH"
```

- Apply the changes with `$ source ~/.bashrc`

### For local development

```
npm run dev
```

This is for you if you want to make changes to WalletScrutiny.com application
(it's not needed to create a verification). It starts a server that you can
reach at localhost:4000 and when you change a source file, it automatically
compiles the project and you should see the changes when refreshing the browser.

A full Jekyll regeneration (every layout or include change) renders all ~4,400
wallet pages. `npm run dev:fast` adds `_config.fast.yml`, which renders only the
wallets starting with "z" and is several times faster; wallet lists
and counts are incomplete in that mode.

### For production deployment

```
npm run build
```

This runs the pre-Jekyll steps (wallet data, webpack, redirect map) in
parallel, then Jekyll, then `scripts/postprocess-site.mjs`, which minifies
html, js and css files (inline scripts and styles inside the pages are left as
written) and writes a `.br` next to every compressible file in one
pass over `_site/`. The result can be found in the `_site/` folder, and you
can upload the content of this folder to your web server. `npm run deploy:prod`
builds once and runs the unit and E2E tests against that build
(`PLAYWRIGHT_SKIP_BUILD=1`) before uploading it. `npm run deploy:beta` runs only
the unit tests before uploading, then the E2E tests against the same build, so
beta gets the new site first and the E2E results after.

The E2E tests do not talk to the live relays. `test/e2e/relay-fixture.mjs`
answers the page's relay WebSockets from `test/e2e/fixtures/relay-events.json`
(real signed events, so nostr-tools, signature checks and rendering all run
unchanged). `npm run test:e2e:live` runs the same suite against the real relays,
and `npm run record:e2e-relay` refreshes the fixture from them. Refresh it when
a test needs an event the fixture lacks, and add that event's id to `KEEP_IDS`
in `scripts/record-e2e-relay.mjs` if it is a large verification.

Old URLs (`redirect_from` in a page's front matter) are not stub pages but
one generated file, `redirects.map` (`scripts/generate-redirect-map.mjs`, run by
the build before Jekyll), that nginx loads as a `map` (see
`external/configs/webserver_nginx/redirects-maps.conf`). Reload nginx after
each deploy so new entries go live.


## Verifying the reproducibility of a wallet

Since the introduction of Nostr in WalletScrutiny, we added a new feature
so each user can verify the reproducibility of a wallet and share the result
with the community. A user can also register a new asset so that other users
can verify the reproducibility of the asset.

See more details at https://walletscrutiny.com/verifications/

## The WalletScrutiny Automated Build Server

The WABS is a service that runs on the build server and is responsible for launching automatic verifications when a new version of a wallet is released.

See more details at `external/build_server/README.md`.

## Backups

Two run on their own, on the build server. The other three run only when someone starts them, on that person's machine.

| Backup | What it holds | When it runs | Where the files end up |
| --- | --- | --- | --- |
| Database backup ([`external/db_backup`](external/db_backup/README.md)) | The SQLite databases of the build server's services (`verifications`, `assets`, `notifications`, `dep-rebuilder`) and the Buzz relay's database without the DMs | **Automatic**: every night at 03:30 UTC, `walletscrutiny-db-backup.timer` on the build server | Build server: `/var/lib/walletscrutiny-db-backup/<name>/`. Copied in the same run to the web host: `/srv/db-backup/<name>/`. Both keep 3 weeks |
| Source analysis, copy before each run | `assets.db` as it was before the run | **Automatic**: at the start of every source analysis run (every 6 hours) | Build server: `/var/lib/walletscrutiny-source-analysis/backup/`, newest 2. Same disk as the database: it protects against a bad run, not a lost server |
| `external/db_backup/pull.sh` | The snapshots of the database backup, from the web host | **By hand**: `./pull.sh db-backup@walletscrutiny.com` | Your machine: `~/walletscrutiny-db-backups/<name>/`. Nothing is deleted there, so it keeps more than 3 weeks |
| `external/db_backup/pull-nostr-host.sh` | The WalletScrutiny relay (`relay.nostr.info`): every event. The Blossom server (`files.nostr.info`): its index and the files an event points to | **By hand**: `./pull-nostr-host.sh` | Your machine: `~/walletscrutiny-nostr-host-backup/relay/` and `.../blossom/`. Nothing is deleted there |
| Nostr event backup (`scripts/nostr/backupNostrVerificationEvents.mjs`) | WalletScrutiny events read from the relays, one JSON file per event: verifications, asset registrations, drafts, comments, snippets and endorsements of the last 2 months, and all opinions | **By hand**: a step of `./refresh.sh`, or the script on its own | The checkout it runs in: `backup/nostr-verification-events/<kind>/` and `backup/nostr-opinion-events/30023/` (ignored by git). Files that exist are kept, so the folder grows with every run. Run by the `refresh-apps` CI job, the folder is thrown away with the job |

The two scripts that pull take another directory as an argument; their usage is in the [database backup README](external/db_backup/README.md).

What this means:

- The machine with the relay and the Blossom server has no automatic backup. What exists of it is what someone pulled with `pull-nostr-host.sh`, and for the events also the local event backups.
- The automatic copies of the databases are on two servers. A copy outside of them exists only where someone runs `pull.sh`.

Not in any backup: the Buzz relay's uploaded files, git repositories and settings, Uptime Kuma, the secrets (see [Rebuilding the build server from scratch](#rebuilding-the-build-server-from-scratch)), and the Blossom files no event points to (`pull-nostr-host.sh --all-blobs` takes those too).

Restoring: the [database backup README](external/db_backup/README.md), "Restoring" and "The relay and the Blossom server"; lost events go back to the relays with `scripts/nostr/republishBackupEvents.mjs`.

## Rebuilding the build server from scratch

Everything `build.walletscrutiny.com` runs for WalletScrutiny, on a new machine, in order. It covers the six services of this repository: the [Automated Build Server](external/build_server/README.md), the [source analysis](external/source_analysis/README.md), the [dependency rebuilder](external/dep_rebuilder/README.md), the [database backup](external/db_backup/README.md), the [WS notifications](external/ws_notifications/README.md) and the [homepage check](external/web-monitoring/README.md).

| What | Where it comes back from |
| --- | --- |
| Code, systemd units | this repository: `npm run deploy:*` |
| Packages, Nix, users, groups, sudo rules, folders, publish keys | `npm run provision:build-server` |
| The four SQLite databases | the nightly snapshots on the web host: `restore.sh` (step 5) |
| The Buzz relay's database, without the DMs | the same nightly snapshots: `restore.sh buzz` ([The Buzz relay](#the-buzz-relay)); its files, git repositories and settings are not backed up |
| Secrets | nowhere. The credentials are encrypted with a key that exists only on the old machine, so keep the originals somewhere safe (step 3) |
| Uptime Kuma's monitors, the Windows image, the Apple login, people's accounts, the GitLab runner | by hand (steps 7 to 11) |
| Caches, container images, the Nix store, build folders, logs | not needed, they fill again |

**What is not on the build server.** Losing the machine does not touch these, and no step below rebuilds them:

- the website with its nginx, the files the services publish under `/api/` and the nightly database snapshots: the web host, `walletscrutiny.com`;
- the Blossom server `files.nostr.info`, which holds the build scripts and build recordings the verifications point to (`BLOSSOM_SERVER_URL`), and the WalletScrutiny Nostr relay `relay.nostr.info`, which holds the verifications themselves (`mainRelayUrl`): both run on one other machine, the one `files.nostr.info` points to (`external/db_backup/pull-nostr-host.sh` copies both to your machine, see [Backups](#backups));
- the iOS builds: they run on GitHub's Macs, in `WalletScrutiny/ios-builds`;
- the code, the issues and the pipelines: GitLab.

**What is on it besides this repository.** The Buzz relay `buzz.walletscrutiny.com`, a different relay from the one above: the team's channels and the channel ABS posts its alerts to. Nothing in this repository installs it, only its database is backed up, and steps 1 to 13 do not bring it back: see [The Buzz relay](#the-buzz-relay) at the end. While it is down, ABS logs its alerts as failed and keeps building.

Every command below runs on your machine, in the repository, unless it says otherwise. Until DNS points to the new machine (step 12), put `BUILD_SERVER_HOST=<address>` in front of each `npm run`.

What you need before you start, and where each thing comes from:

| What | Where it comes from | Step |
| --- | --- | --- |
| A checkout of this repository on your machine, with Node.js, `ssh`, `rsync` and `tar` | GitLab. Every `npm run` below starts on your machine | all |
| `root` on the new machine | the hosting provider, when the machine is ordered: your SSH public key for `root` | 1 |
| The six secrets | see the table in step 3, one line per secret | 3 |
| `sudo` on the web host | whoever administers `walletscrutiny.com`. That person can also do step 4 for you, from the three lines the provisioning prints | 4 |
| The Apple ID of the iOS verifications, its password, and its trusted device for the code Apple sends | whoever created that Apple account. The password is typed once, for the login, and stored nowhere | 7 |
| A Discord webhook URL | made new in the Discord channel of the alerts: channel settings, Integrations, Webhooks. Your Discord account needs "Manage Webhooks" there | 8 |
| The two Uptime Kuma push URLs | made new by Kuma, one per Push monitor you create | 8 |
| The recipe and the downloads of the Windows image | issue 984 of this project on GitLab | 9 |
| The SSH public keys of the people who get an account | each person | 10 |
| Maintainer rights on `walletscrutiny/walletscrutinyandroid` | an owner of the `walletscrutiny` group on GitLab | 11 |
| Access to the DNS records of `walletscrutiny.com` | the account at the domain's registrar, whose name servers hold the records (`dig NS walletscrutiny.com` names them) | 12 |

**If the old machine still starts,** take from it, as root, what otherwise has to be made new or found:

```bash
# a secret as it is stored; repeat with each name of the table in step 3
systemd-creds decrypt --name=build-server-ws-bot-pk /etc/credstore.encrypted/build-server-ws-bot-pk -
# people's accounts with their home folders (the keys are in .ssh/authorized_keys there) and their groups
getent passwd | awk -F: '$3 >= 1000 && $3 < 60000 {print $1, $6}'
getent group docker kvm windows-images ios-testers
# the Windows image with its VM key, 12 GB
du -sh /var/lib/walletscrutiny-windows
```

Copying `/var/lib/walletscrutiny-windows` to the new machine, with owners and modes (`rsync -a`), should save step 9, and copying Uptime Kuma's data (`/var/lib/private/uptime-kuma`) should save the settings of step 8; neither copy has been tried.

No copy of the secrets is kept by anything in this repository. A machine that does not start any more gives none of them back, so put each of them in a password store while it runs.

**1. The machine.** Ubuntu 24.04, your SSH key for `root`, and `User root` for the host in `~/.ssh/config`, as for the deploys. The Windows builds need `/dev/kvm`. The current one has 12 cores, 62 GB of memory and 880 GB of disk.

**2. Provision.**

```bash
npm run provision:build-server
```

It installs the packages (Node.js 22, docker, podman, asciinema, sqlite3 and the rest), Nix, ipatool and Uptime Kuma, creates the users `build-server`, `abs-runner`, `abs-token` and `dep-rebuilder` with their groups, id ranges and lingering, writes the sudo rules, creates the folders and makes the two keys the results are copied to the web host with. It also installs the sshd and sysctl settings of `external/configs/build_server`; the `hosts` file there belongs to the current machine and is not copied. It only adds what is missing and restarts nothing, so it is safe to run again, also on the server in use. It ends with the list of what is left, including the lines for step 4.

**3. Secrets.**

```bash
npm run provision:build-server -- credentials
```

It asks for each credential a unit of this repository loads and that is not stored yet, and encrypts it for systemd (`/etc/credstore.encrypted`). Leave one empty to skip it and run the command again later; name credentials after `credentials` to replace them. It also asks for the two Uptime Kuma push URLs, which exist only after step 8: leave them empty the first time.

| Credential | What it is | Where to take it from | If it cannot be found |
| --- | --- | --- | --- |
| `build-server-ws-bot-pk` | nsec of the `WalletScrutiny Bot` Nostr account, which signs every verification ABS publishes | whoever created the account keeps the nsec. The right one belongs to the public key `168b7a2cd8bb9205c3f574de540606d6f4c46717c5164f47373fdcce2b9cd335` (`wsBotPublicKey` in `src/nostr-constants.mjs`) | it cannot be replaced: a new key is a new account, and the old public key is written into the site and ABS |
| `build-server-gh-packages-token` | classic GitHub token with no scope but `read:packages`, for the apps in `GITHUB_TOKEN_APP_IDS` ([Requirements](external/build_server/README.md#requirements)) | GitHub, any account: Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token; tick `read:packages` and nothing else | make a new one the same way |
| `build-server-gh-public-token` | fine-grained GitHub token for every other build script, the app refresh and the source analysis | GitHub, an account used for nothing else: Settings, Developer settings, Personal access tokens, Fine-grained tokens; Repository access "Public repositories (read-only)", no permission added | make a new one the same way |
| `source-analysis-alert-nsec` | nsec of the WalletScrutiny Notification account (Buzz shows it as `WalletScrutiny Alerts`). It posts ABS's alerts to the Reproducible-Builds channel of the Buzz relay and sends the source analysis alerts as private Nostr messages | whoever created the account keeps the nsec | a new key works: make a new Nostr key and have an admin of the Buzz relay add its account to the relay and to the Reproducible-Builds channel (`REGRESSION_ALERT_CHANNEL_ID` in ABS's `config/config.mjs`). ABS publishes the account's name by itself at start |
| `build-server-ios-builds-token` | fine-grained GitHub token that starts the iOS builds ([iOS README](external/build_server/ios/README.md)) | GitHub, an account with access to `WalletScrutiny/ios-builds`: Fine-grained tokens; Resource owner `WalletScrutiny`, "Only select repositories" with `ios-builds`, Repository permission "Actions: Read and write" and nothing else. If the organization asks for it, one of its owners approves the token | make a new one the same way |
| `build-server-ipatool-passphrase` | passphrase that encrypts ipatool's stored Apple session | your choice: any long random text, for example from `openssl rand -base64 24` | choose a new one and use it for the login in step 7 |

A GitHub token ends on the date chosen when it was made. After that date the builds that need it fail until a new token is stored with `npm run provision:build-server -- credentials <name>`, so write the dates down.

**4. Web host.** The provisioning made new keys, so the web host must accept them. On `walletscrutiny.com`, replace the line in `~/.ssh/authorized_keys` of the accounts `source-analysis`, `db-backup` and `dep-rebuilder` with the three lines the provisioning printed (run step 2 again to see them). The provisioning also printed the fingerprint of the web host's key it saved: it must be the one `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` shows on the web host. An account that does not exist there, as on a new web host, is created as its service's README says: [source analysis](external/source_analysis/README.md) ("Setting up from scratch", step 2), [database backup](external/db_backup/README.md) (step 2) and [dependency rebuilder](external/dep_rebuilder/README.md). Then, on the build server, check that all three answer with a line ending in ` .`:

```bash
sudo -u build-server rsync --list-only -e 'ssh -i /etc/walletscrutiny-source-analysis/publish_ed25519 -o UserKnownHostsFile=/etc/walletscrutiny-source-analysis/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes' source-analysis@walletscrutiny.com:/
sudo -u build-server rsync --list-only -e 'ssh -i /etc/walletscrutiny-source-analysis/publish_ed25519 -o UserKnownHostsFile=/etc/walletscrutiny-source-analysis/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes' db-backup@walletscrutiny.com:/
sudo -u dep-rebuilder rsync --list-only -e 'ssh -i /etc/walletscrutiny-dep-rebuilder/publish_ed25519 -o UserKnownHostsFile=/etc/walletscrutiny-dep-rebuilder/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes' dep-rebuilder@walletscrutiny.com:/
```

**5. Databases.** Before any service starts for the first time:

```bash
npm run deploy:db-backup
ssh build.walletscrutiny.com /opt/db-backup/restore.sh
```

`restore.sh` fetches the newest snapshot of each database from the web host, checks it and puts it in place with the right owner. It never replaces a database that exists. Without this step ABS builds again what it had given up on, the bot repeats the notifications of the day, and the source analysis needs hours to fill its database again. Details: [db_backup](external/db_backup/README.md), "Restoring".

**6. Deploys.**

```bash
npm run deploy:build-server
npm run deploy:source-analysis
npm run deploy:dep-rebuilder
npm run deploy:ws-notifications
```

Each refuses to run, or its service does not start, while a credential it loads is missing. The build server loads all six.

**7. Apple login for the iOS verifications.** With the same Apple ID as before, which already owns the watched apps. On the build server, with the passphrase from step 3; it asks for the code Apple sends to the account's trusted device ([store watch README](external/build_server/ios/store-watch/README.md)):

```bash
sudo -u build-server -H ipatool auth login --email <apple id> --password '<password>' --keychain-passphrase '<passphrase>'
```

ABS downloads the store copies again by itself in its next cycle. If that Apple account is lost, log in with a new one made for this and nothing else: ABS "buys" each free app on its first download. Whether another account's store copies match the verifications published so far has not been checked ([iOS README](external/build_server/ios/README.md)).

**8. Uptime Kuma and the homepage check.** Kuma starts empty. Open `http://<server>:3001/`, create the login (a new name and password of your choice), the two Push monitors, one for the page text and one for JavaScript errors, and the Discord notification (it needs a webhook URL of the Discord channel) as in the [homepage check README](external/web-monitoring/README.md) ("Service, configuration" and "Discord alerts"). The check pushes every 4 minutes, so give both monitors a heartbeat interval above that, for example 300 seconds. Each monitor's page shows its Push URL. Then store the two push URLs and deploy the check:

```bash
npm run provision:build-server -- credentials
npm run deploy:web-monitoring
```

**9. Windows image.** The Windows builds need the golden image and the VM key in `/var/lib/walletscrutiny-windows` (the provisioning creates the folder and the group `windows-images`). Both are built by hand as described in issue 984. Until then no Windows wallet can be built. The image is a 180-day evaluation of Windows Server 2022, so it has to be rebuilt about twice a year in any case; `golden-2022/GOLDEN-INFO.txt` in that folder names the end date and the SHA-256 of every download that went into the image.

**10. People.** Accounts and SSH keys of the admins and verifiers (`adduser`, `authorized_keys`), then their groups with `sudo usermod -aG <group> <user>`: `docker` for those who run builds by hand, `kvm` and `windows-images` for whoever maintains the Windows image, `ios-testers` for those who try iOS scripts.

**11. GitLab runner of the Android app.** The release pipeline of `walletscrutiny/walletscrutinyandroid` runs on a runner on this machine, under an account of its own with rootless podman and no `sudo` (today `bob-rb`). In that project, create a runner (Settings, CI/CD, Runners: protected, runs untagged jobs), delete the old one, and use its `glrt-` token as that account on the build server:

```bash
# gitlab-runner for linux-amd64 from https://gitlab.com/gitlab-org/gitlab-runner/-/releases into ~/bin, checked against release.sha256
systemctl --user enable --now podman.socket
~/bin/gitlab-runner register --non-interactive --config ~/gitlab-runner/config.toml \
  --url https://gitlab.com --token glrt-... --executor docker --docker-image alpine:3.24 \
  --docker-host "unix:///run/user/$(id -u)/podman/podman.sock" --docker-volumes /cache
```

Then the user unit `~/.config/systemd/user/gitlab-runner.service`, started with `systemctl --user enable --now gitlab-runner`; as root, `loginctl enable-linger <account>` keeps it running without a login:

```ini
[Unit]
Description=GitLab Runner (rootless podman)
After=podman.socket network-online.target
Requires=podman.socket

[Service]
ExecStart=%h/bin/gitlab-runner run --config %h/gitlab-runner/config.toml --working-directory %h/gitlab-runner
Restart=always
RestartSec=10
Environment=DOCKER_HOST=unix:///run/user/%U/podman/podman.sock

[Install]
WantedBy=default.target
```

**12. DNS.** Change the A record of `build.walletscrutiny.com` to the new address. `buzz.walletscrutiny.com` has the same address today and follows only once the Buzz relay runs on the new machine. The Uptime Kuma links in the homepage check README name the address too.

**13. Check.**

```bash
ssh build.walletscrutiny.com 'systemctl --failed; systemctl list-timers "walletscrutiny-*"; systemctl is-active walletscrutiny-build-server walletscrutiny-dep-rebuilder'
ssh build.walletscrutiny.com 'systemctl start walletscrutiny-db-backup.service && /opt/db-backup/restore.sh --check'
```

The last line takes a backup on the new machine and checks that it can be restored. `restore.sh --check` installs nothing, so it is also the way to test the backups on the server in use.

### The Buzz relay

`buzz.walletscrutiny.com` is the team's Buzz relay ([block/buzz](https://github.com/block/buzz), version 0.3.0 today). It shares the machine with the services above but is no part of this repository: its settings are in its own deploy folder on the server.

It runs as six Docker containers: the relay, a pairing relay, Postgres, Redis, an object store and Caddy for HTTPS. Upstream describes the installation in [`deploy/compose/README.md`](https://github.com/block/buzz/blob/relay-v0.3.0/deploy/compose/README.md): copy `.env.example` to `.env`, fill it in, then `BUZZ_COMPOSE_TLS=true ./run.sh start`. The pairing relay is not in upstream's Compose files of 0.3.0, so how it is set up here is written down only in the deploy folder.

Its Postgres database, which holds the messages, the channels and the members, is in the nightly backup of this repository: a dump goes to the web host with the SQLite snapshots, and `restore.sh buzz` loads it into the new relay's empty database ([db_backup](external/db_backup/README.md), "The Buzz relay's database" and "Restoring the Buzz relay's database"). The DMs are taken out before the dump is written, so they are not backed up and are gone after a restore. The dump holds every channel message in clear text, those of private channels too, and whoever is root on the web host can read it.

To bring the relay back on a new machine you also need copies of these, kept somewhere else, and nothing in this repository makes them (upstream's own list is `./run.sh backup-hint`):

- the deploy folder with its `.env`: the relay's private key (`BUZZ_RELAY_PRIVATE_KEY`), the git hook secret (`BUZZ_GIT_HOOK_HMAC_SECRET`) and the passwords of the database, Redis and the object store;
- the private key of the relay's owner account (`RELAY_OWNER_PUBKEY`), wherever its holder keeps it;
- the object store's bucket, which holds the uploaded files and git objects;
- the Docker volume `buzz-git-data`, which holds the git repositories.

The Caddy volumes hold only the HTTPS certificate, which Caddy requests again once `buzz.walletscrutiny.com` points to the new machine (step 12).

In order: install the relay from the deploy folder, start only its Postgres, run `/opt/db-backup/restore.sh buzz`, start the rest. With the database alone the channels, their messages and the members are back up to the night of the dump, DMs start empty, and uploaded files and git repositories are missing. This was tried on a test machine with relay 0.3.0 and the same `.env` as before; a restore next to a new `.env`, and restoring the bucket and the git volume, have not been tried.
