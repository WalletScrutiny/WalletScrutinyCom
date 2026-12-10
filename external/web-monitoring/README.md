# WalletScrutiny homepage / Nostr check

Uptime-Kuma installation plus a Playwright script that opens the WalletScrutiny homepage and runs **two checks**:

1. the expected Nostr-driven UI text is visible
2. no JavaScript console/runtime errors are detected

Each check can report to its own **Uptime Kuma Push** monitor.

The dashboard is available in the Build Server at [http://66.29.128.152:3001/](http://66.29.128.152:3001/).

## Deploy

From your checkout:

```bash
npm run deploy:web-monitoring
```

`scripts/deploy-web-monitoring.sh` copies this folder to `/opt/web-monitoring` on the build server, runs `npm ci` and installs Playwright's Chromium into `/opt/web-monitoring/ms-playwright`. It installs two systemd units from `config/`:

- `walletscrutiny-web-monitoring.timer` runs the check every 4 minutes.
- `walletscrutiny-web-monitoring.service` runs `node check-nostr-homepage.mjs` once, as `build-server`.

The two push URLs are in `/etc/walletscrutiny-web-monitoring/env` (root only), never in the repository:

```
UPTIME_KUMA_CONTENT_PUSH_URL=http://66.29.128.152:3001/api/push/<contentToken>
UPTIME_KUMA_JS_PUSH_URL=http://66.29.128.152:3001/api/push/<jsToken>
```

If that file does not exist, the first deploy takes the URLs from the old root crontab line (`cd /root/web-monitoring && ... npm run check-nostr`). It then runs one check and enables the timer only if the check worked: the page text was found and both pushes went through. A site problem the check reports, such as a JavaScript error, does not stop the deploy. After that it removes the old crontab line. `/root/web-monitoring` and `/var/log/check-nostr.log` are left in place.

Logs:

```bash
journalctl -u walletscrutiny-web-monitoring.service -n 20
systemctl list-timers walletscrutiny-web-monitoring.timer
```

## Run locally

```bash
cd external/web-monitoring
npm install
npm run install-browsers
npm run check-nostr
```

You should see:

```bash
OK: found visible text matching "Reproducible build" on https://walletscrutiny.com/ (10000 ms)
```

On a fresh server, Playwright may also need its system libraries once: `npx playwright install-deps chromium` (as root).

## Install Uptime Kuma

### Install

These commands match the [Installation](https://codeberg.org/c8h4/uptime-kuma-deb#installation) section of the project README (repository key, `apt` sources, install). Ensure `/etc/apt/keyrings` exists if your system is older:

```bash
sudo mkdir -p /etc/apt/keyrings
sudo curl https://codeberg.org/api/packages/c8h4/debian/repository.key -o /etc/apt/keyrings/codeberg-c8h4.asc
sudo tee /etc/apt/sources.list.d/uptime-kuma.sources <<'EOF'
Types: deb
URIs: https://codeberg.org/api/packages/c8h4/debian
Suites: trixie
Components: uptime-kuma
Signed-by: /etc/apt/keyrings/codeberg-c8h4.asc
EOF

sudo apt update
sudo apt install uptime-kuma
```

Install sqlite3 manually:

```bash
cd /usr/share/nodejs/uptime-kuma
npm install sqlite3 --save --legacy-peer-deps
```

### Service, configuration

```bash
sudo systemctl enable --now uptime-kuma
sudo systemctl status uptime-kuma --no-pager
```

Adjust `/etc/uptime-kuma/env` if needed (see the [packager README](https://codeberg.org/c8h4/uptime-kuma-deb#configuration)).

Browse to [http://66.29.128.152:3001/](http://66.29.128.152:3001/).

After Uptime Kuma is running:

1. Add a new monitor.
2. Set **Monitor Type** to **Push**, and .
3. Save the monitor and copy the **Push URL** (it looks like `https://your-kuma-host/api/push/<token>`).  
   Create one monitor for content and another for JavaScript errors if you want separate uptime cards/alerts.

## Connect the script to Uptime Kuma

Put the two Push URLs into `/etc/walletscrutiny-web-monitoring/env` on the build server (see "Deploy"). The next timer run uses them; no deploy needed.

### Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `UPTIME_KUMA_CONTENT_PUSH_URL` | No | Push URL for content visibility check. |
| `UPTIME_KUMA_JS_PUSH_URL` | No | Push URL for JavaScript error check. |
| `WALLETSCRUTINY_URL` | No | Page to open (default: `https://walletscrutiny.com/`). |
| `NOSTR_HEALTHCHECK_TEXT` | No | Substring to wait for (default: `Reproducible build`). |
| `HEALTHCHECK_TIMEOUT_MS` | No | Max wait for the text (default: `20000`). |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | No | Path to Chromium/Chrome if Playwright’s bundled browser is not used. |

If both push URLs are unset, the script only runs local checks and prints the result (useful for debugging).

Exit code is `0` only if both checks pass (text found and no JS errors). It is `1` if either check fails, or if a configured Kuma push request fails.

## Discord alerts

Uptime Kuma does not send Discord messages by itself; you add a **notification** and attach it to your Push monitor (or use a default policy).

### 1. Webhook in Discord

1. Open your Discord server and go to the channel where alerts should appear.
2. **Channel settings** (gear next to the channel name) → **Integrations** → **Webhooks** → **Create Webhook** (or **New Webhook**).
3. Name the webhook (e.g. `Uptime Kuma`), then **Copy Webhook URL**. You only need this URL in Kuma.

Alternatively: **Server Settings** → **Integrations** → **Webhooks** → **Create Webhook**, pick the channel, copy the URL.

### 2. Notification in Uptime Kuma

1. In Uptime Kuma: **Settings** (gear) → **Notifications** → **Setup Notification**.
2. Choose **Discord** as the type.
3. Paste the **Webhook URL**, give the notification a friendly name, and save.
4. Use **Test** if available to confirm a message appears in the channel.

### 3. Attach the notification to this monitor

1. Open your **Push** monitor → **Edit**.
2. Under **Notifications**, enable the Discord notification you created (or add it to the list and tick it).
3. Save the monitor.

When the Push monitor goes **Down** (missing or failed `status=up` within the heartbeat window, or the script sends `status=down`), Uptime Kuma triggers the configured notifications, including Discord. Restores when the monitor is **Up** again, depending on your notification settings (e.g. “notify on recovery”).

For more notification options, see the [Uptime Kuma notifications wiki](https://github.com/louislam/uptime-kuma/wiki/Notification).
