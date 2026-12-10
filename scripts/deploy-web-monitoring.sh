#!/usr/bin/env bash
# Deploy the homepage check (external/web-monitoring) to build.walletscrutiny.com.
#
# Only that folder is deployed, to /opt/web-monitoring, root-owned (the service runs
# as build-server and must not be able to change its own script). Same host and SSH
# conventions as scripts/deploy-db-backup.sh. The units installed here:
#   walletscrutiny-web-monitoring.service (oneshot, node check-nostr-homepage.mjs)
#   walletscrutiny-web-monitoring.timer   (every 4 minutes)
# Playwright's Chromium is installed into /opt/web-monitoring/ms-playwright, which
# the sync leaves alone, so it is only downloaded again when Playwright changes.
#
# The two Uptime Kuma push URLs live in /etc/walletscrutiny-web-monitoring/env, not in
# the repository; the deploy refuses to run without that file.
#
# Each deploy runs one check and fails if the check itself does not work (page text
# not found, or a push to Kuma failed); a site problem it reports is not a deploy
# failure. Only after a working check does it enable the timer.
#
# Usage:
#   npm run deploy:web-monitoring
#
# Environment:
#   BUILD_SERVER_HOST   default: build.walletscrutiny.com

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${BUILD_SERVER_HOST:-build.walletscrutiny.com}"
SOURCE_DIR="${ROOT}/external/web-monitoring"
TARGET_DIR="/opt/web-monitoring"
SERVICE_NAME="walletscrutiny-web-monitoring.service"
TIMER_NAME="walletscrutiny-web-monitoring.timer"

log() {
  printf '%s\n' "$*"
}

cd "$ROOT"

log "Checking check-nostr-homepage.mjs..."
node --check "${SOURCE_DIR}/check-nostr-homepage.mjs"

log "Syncing ${SOURCE_DIR} to ${HOST}:${TARGET_DIR}"
ssh -o BatchMode=yes "${HOST}" "mkdir -p '${TARGET_DIR}'"
rsync -az --delete --chown=root:root --info=stats1 \
  --exclude "node_modules/" --exclude "/ms-playwright/" \
  --exclude ".DS_Store" --exclude ".local/" \
  "${SOURCE_DIR}/" \
  "${HOST}:${TARGET_DIR}/"

log "Installing dependencies and the units, then running one check on ${HOST}"
ssh -o BatchMode=yes "${HOST}" bash -s -- \
  "$TARGET_DIR" "$SERVICE_NAME" "$TIMER_NAME" <<'REMOTE'
set -euo pipefail
TARGET_DIR="$1"
SERVICE_NAME="$2"
TIMER_NAME="$3"
UNIT_DIR="${TARGET_DIR}/config"
ENV_DIR=/etc/walletscrutiny-web-monitoring
ENV_FILE="${ENV_DIR}/env"

cd "${TARGET_DIR}"
echo "Installing npm dependencies with $(node --version)..."
npm ci --no-audit --no-fund
echo "Installing Chromium for Playwright (skipped when already there)..."
PLAYWRIGHT_BROWSERS_PATH="${TARGET_DIR}/ms-playwright" npx playwright install chromium
# A new server lacks the system libraries Chromium links to; Playwright installs
# them with apt. Only then: on a server that has them, apt is not touched.
missing_libs="$(find "${TARGET_DIR}/ms-playwright" -type f \( -name chrome -o -name headless_shell -o -name chrome-headless-shell \) \
    -exec ldd {} + 2>/dev/null | grep -c 'not found' || true)"
if [ "${missing_libs:-0}" -gt 0 ]; then
  echo "Installing the system libraries Chromium needs..."
  PLAYWRIGHT_BROWSERS_PATH="${TARGET_DIR}/ms-playwright" npx playwright install-deps chromium
fi

if [ ! -f "${ENV_FILE}" ]; then
  echo "Missing ${ENV_FILE}: create it with UPTIME_KUMA_CONTENT_PUSH_URL=... and UPTIME_KUMA_JS_PUSH_URL=... (README, \"Deploy\")." >&2
  exit 1
fi

echo "Refreshing systemd units from ${UNIT_DIR}..."
cp "${UNIT_DIR}/${SERVICE_NAME}" /etc/systemd/system/
cp "${UNIT_DIR}/${TIMER_NAME}" /etc/systemd/system/
# See scripts/deploy-build-server.sh: daemon-reload can take minutes on this host.
export SYSTEMD_BUS_TIMEOUT=900
if ! systemctl daemon-reload; then
  echo "Warning: systemctl daemon-reload failed; continuing" >&2
fi

echo "Running one check through ${SERVICE_NAME}..."
systemctl reset-failed "${SERVICE_NAME}" 2>/dev/null || true
# The service exits 1 when the site has a problem (a 404 on the page counts as a
# JavaScript error), which is the job of the Kuma monitors, not of the deploy. The
# deploy only fails when the check itself does not work: no page text found, or a
# push to Kuma that failed.
# By unit and start time, not by invocation: systemd's own messages about the unit
# (a missing env file, a failed exec) carry no _SYSTEMD_INVOCATION_ID.
started_at="$(date +%s)"
systemctl start "${SERVICE_NAME}" || true
output="$(journalctl -u "${SERVICE_NAME}" --since "@${started_at}" --no-pager -o cat)"
printf '%s\n' "$output"
if ! printf '%s\n' "$output" | grep -q 'OK: found visible text' \
    || printf '%s\n' "$output" | grep -qE 'notification failed|Invalid push URL'; then
  systemctl status "${SERVICE_NAME}" --no-pager -n 0 >&2 || true
  echo "The check did not work (see above), so the timer is not enabled." >&2
  exit 1
fi

echo "Enabling ${TIMER_NAME}..."
systemctl enable --now "${TIMER_NAME}"

systemctl --no-pager list-timers "${TIMER_NAME}"
REMOTE

log "Done. Target: ${TARGET_DIR}"
