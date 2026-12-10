# WS Notifications

Publishes Nostr **kind=1** notes when new WalletScrutiny **verification** events (kind **30301**) are published on Nostr. Runs as a systemd oneshot service triggered hourly by a timer.

## What it does

1. Reads the `since` cursor from a local SQLite database (initialized to the start of the current UTC day on first run).
2. Fetches published verification events from Nostr relays (kind 30301, filtered to `client=WalletScrutiny.com` in code).
3. For each new event not yet recorded in the database, checks that the wallet page exists on walletscrutiny.com (HTTP HEAD), then publishes a kind=1 note with app, version, platform, status, and a link to the verification. Events whose wallet page is missing are skipped and logged as errors.
4. Records notified event IDs in SQLite and advances the `since` cursor to the latest `created_at` seen.

Draft verifications (kind 30801) are not notified.

## Requirements

- Node.js >= 22 (for the built-in `WebSocket`)
- Nostr private key for the WalletScrutiny Bot account (same credential as the build server: `build-server-ws-bot-pk`)
- Linux server with systemd

Besides this directory, the service uses one file from the repository at runtime: `src/nostr-client.mjs` (imported as `../../src/nostr-client.mjs`). The deploy keeps that layout in its own tree, independent of the build server's.

## Development

```bash
cd external/ws_notifications
npm install
npm ci --prefix ../..   # src/nostr-client.mjs resolves its packages from the repository root
node index.mjs --wsBotNostrPrivateKey <nsec>
node index.mjs --dry-run
```

Optional flags and environment variables:

| Variable / flag | Purpose |
|----------------|---------|
| `--debug` | Use debug verification kind 32304 instead of 30301 |
| `--dry-run` | Fetch and preview notifications without publishing, without updating `since`, and without recording notified events (Nostr private key not required) |
| `--wsBotNostrPrivateKey` | Dev-only Nostr private key (required except in `--dry-run`) |
| `WS_NOTIFICATIONS_DB_PATH` | SQLite path (default: `./notifications.db`) |
| `WS_NOTIFICATIONS_LOG_DIR` | Log file directory (default: `./logs`; production systemd uses `/var/log/ws-notifications`) |
| `WS_NOTIFICATIONS_FETCH_TIMEOUT_MS` | Max wait per Nostr fetch page (default: `120000`) |
| `WS_NOTIFICATIONS_PUBLISH_DELAY_MS` | Pause between kind=1 publishes in ms (default: `3000`; set `0` to disable) |
| `WS_NOTIFICATIONS_URL_CHECK_TIMEOUT_MS` | Timeout for HTTP HEAD wallet page checks (default: `15000`) |
| `WS_NOTIFICATIONS_INITIAL_SINCE` | Override initial `since` cursor (unix seconds) |
| `WEBAPP_BASE_URL` | Base URL for verification links (default: `https://walletscrutiny.com`) |

## Install on the server

Production install path: **`/opt/ws-notifications`**, on the build server host. The service runs as the existing **`build-server`** user and reuses the build server's encrypted Nostr bot credential (`/etc/credstore.encrypted/build-server-ws-bot-pk`).

### 1. Prerequisites (once)

- Node.js >= 22 on the server (`node --version`)
- `build-server` system user and the bot credential: both exist once the build server is installed. Otherwise follow the build server README for both.

### 2. Deploy (first install and every upgrade)

From your checkout:

```bash
npm run deploy:ws-notifications            # RUN_NOW=1 starts a run right after the deploy
```

`scripts/deploy-ws-notifications.sh` builds this tree locally, runs the tests in it, and copies it to the server:

```
/opt/ws-notifications/
  package.json, package-lock.json, node_modules/   (from external/ws_notifications)
  src/nostr-client.mjs
  external/ws_notifications/                       (WorkingDirectory of the unit)
```

On the server it then runs `npm ci` as `build-server`, checks that `better-sqlite3` opens a database, and installs and enables the units. It refuses to deploy while a run is in progress.

`node_modules` is always installed on the server: `better-sqlite3` is a native module and only loads under the Node.js version it was built for. **After a Node.js upgrade on the server, deploy again**; until then every run fails with `NODE_MODULE_VERSION`.

systemd creates automatically (via `StateDirectory` / `LogsDirectory`), and the deploy leaves alone:

| Path | Purpose |
|------|---------|
| `/var/lib/walletscrutiny-ws-notifications/notifications.db` | SQLite database |
| `/var/log/ws-notifications/` | Rotating log files |

### 3. Verify

Check that the timer is scheduled:

```bash
systemctl list-timers walletscrutiny-ws-notifications.timer
```

Run once manually:

```bash
sudo systemctl start walletscrutiny-ws-notifications.service
systemctl status walletscrutiny-ws-notifications.service
journalctl -u walletscrutiny-ws-notifications.service -n 50
```

Dry-run on the server (no publish, no DB writes; key optional):

```bash
cd /opt/ws-notifications/external/ws_notifications
sudo -u build-server WS_NOTIFICATIONS_DB_PATH=/var/lib/walletscrutiny-ws-notifications/notifications.db \
  WS_NOTIFICATIONS_LOG_DIR=/var/log/ws-notifications node index.mjs --dry-run
```

The timer launches a fresh oneshot each hour, so a deploy needs no restart.

## Database schema

**`meta`** — key/value store

| key | value |
|-----|-------|
| `since` | Unix timestamp of the last processed verification (`created_at`); Nostr fetches use `since + 1` |

**`notified_events`** — deduplication (verification event ids already notified)

| column | description |
|--------|-------------|
| `event_id` | Verification event id (primary key) |

## Notification format

```
New "Not Reproducible" verification for blockstreamgreen 3.4.0 (linux):

https://walletscrutiny.com/desktop/blockstreamgreen/#verificationId=<event-id>
```

## Tests

```bash
npm test
```
