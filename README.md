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

## Rebuilding the build server from scratch

Everything `build.walletscrutiny.com` runs for WalletScrutiny, on a new machine, in order. It covers the six services of this repository: the [Automated Build Server](external/build_server/README.md), the [source analysis](external/source_analysis/README.md), the [dependency rebuilder](external/dep_rebuilder/README.md), the [database backup](external/db_backup/README.md), the [WS notifications](external/ws_notifications/README.md) and the [homepage check](external/web-monitoring/README.md).

| What | Where it comes back from |
| --- | --- |
| Code, systemd units | this repository: `npm run deploy:*` |
| Packages, Nix, users, groups, sudo rules, folders, publish keys | `npm run provision:build-server` |
| The four SQLite databases | the nightly snapshots on the web host: `restore.sh` (step 5) |
| Secrets | nowhere. The credentials are encrypted with a key that exists only on the old machine, so keep the originals somewhere safe (step 3) |
| Uptime Kuma's monitors, the Windows image, the Apple login, people's accounts, the GitLab runner | by hand (steps 7 to 11) |
| Caches, container images, the Nix store, build folders, logs | not needed, they fill again |

Anything else that runs on the machine and is not in this repository is not covered here and needs its own backup.

Every command below runs on your machine, in the repository, unless it says otherwise. Until DNS points to the new machine (step 12), put `BUILD_SERVER_HOST=<address>` in front of each `npm run`.

What you need at hand before you start:

- root on the new machine, `sudo` on the web host (step 4) and access to the DNS records of `walletscrutiny.com` (step 12);
- the six secrets of step 3;
- the Apple ID of the iOS verifications, its password and its trusted device, for the code Apple sends (step 7);
- the Discord channel of the alerts, to create a webhook in it (step 8);
- issue 984 and its downloads for the Windows image (step 9);
- the SSH public keys of the people who get an account (step 10);
- Maintainer rights on `walletscrutiny/walletscrutinyandroid`, to create a runner (step 11).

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

| Credential | What it is | If the original is lost |
| --- | --- | --- |
| `build-server-ws-bot-pk` | nsec of the `WalletScrutiny Bot` account, which signs every verification ABS publishes | cannot be replaced: a new key is a new account, and the old public key is written into the site and ABS (`wsBotPublicKey`) |
| `build-server-gh-packages-token` | classic GitHub token with no scope but `read:packages`, for the apps in `GITHUB_TOKEN_APP_IDS` ([Requirements](external/build_server/README.md#requirements)) | create a new token |
| `build-server-gh-public-token` | fine-grained GitHub token of a separate account, public repositories read-only, for every other build script, the app refresh and the source analysis | create a new token |
| `source-analysis-alert-nsec` | nsec of the WalletScrutiny Notification account, which signs the alerts | a new key works, once its account is a member of the Buzz relay and of the alert channel |
| `build-server-ios-builds-token` | fine-grained GitHub token for `WalletScrutiny/ios-builds`, "Actions: Read and write" ([iOS README](external/build_server/ios/README.md)) | create a new token |
| `build-server-ipatool-passphrase` | passphrase of ipatool's keychain | choose a new one and use it for the login in step 7 |

**4. Web host.** The provisioning made new keys, so the web host must accept them. On `walletscrutiny.com`, replace the line in `authorized_keys` of the accounts `source-analysis`, `db-backup` and `dep-rebuilder` with the three lines the provisioning printed (run step 2 again to see them). Then, on the build server, check that all three answer with a line ending in ` .`:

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

ABS downloads the store copies again by itself in its next cycle.

**8. Uptime Kuma and the homepage check.** Kuma starts empty. Open `http://<server>:3001/`, create the login, the two Push monitors and the Discord notification (it needs a webhook URL of the Discord channel) as in the [homepage check README](external/web-monitoring/README.md) ("Service, configuration" and "Discord alerts"). Then store the two push URLs and deploy the check:

```bash
npm run provision:build-server -- credentials
npm run deploy:web-monitoring
```

**9. Windows image.** The Windows builds need the golden image and the VM key in `/var/lib/walletscrutiny-windows` (the provisioning creates the folder and the group `windows-images`). Both are built by hand as described in issue 984. Until then no Windows wallet can be built. The image is a 180-day evaluation of Windows Server 2022, so it has to be rebuilt about twice a year in any case; `GOLDEN-INFO.txt` in its folder names the end date.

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

**12. DNS.** Point `build.walletscrutiny.com` to the new address. The Uptime Kuma links in the homepage check README name the address too.

**13. Check.**

```bash
ssh build.walletscrutiny.com 'systemctl --failed; systemctl list-timers "walletscrutiny-*"; systemctl is-active walletscrutiny-build-server walletscrutiny-dep-rebuilder'
ssh build.walletscrutiny.com 'systemctl start walletscrutiny-db-backup.service && /opt/db-backup/restore.sh --check'
```

The last line takes a backup on the new machine and checks that it can be restored. `restore.sh --check` installs nothing, so it is also the way to test the backups on the server in use.
