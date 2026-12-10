#!/usr/bin/env bash
# Deploy the WS Notifications (external/ws_notifications) to build.walletscrutiny.com.
#
# The service is self-contained: only external/ws_notifications is deployed, flat,
# to /opt/ws-notifications (the unit's WorkingDirectory). Independent of the
# Automated Build Server tree in /opt/build-server. The tests run on a copy of
# just that folder, so an import from elsewhere in the repository fails here,
# not on the server. Same host, user, credential and conventions as
# scripts/deploy-source-analysis.sh.
#
# node_modules is installed on the server, never copied: better-sqlite3 is a
# native module and only loads under the Node.js version it was compiled for.
# After a Node.js upgrade on the server, deploy again to rebuild it.
#
# Not touched by the deploy: the database in /var/lib/walletscrutiny-ws-notifications
# and the logs in /var/log/ws-notifications.
#
# The tests run first and a failure aborts the deploy; there is no way to skip them.
#
# Usage:
#   npm run deploy:ws-notifications
#
# Environment:
#   BUILD_SERVER_HOST   default: build.walletscrutiny.com
#   RUN_NOW=1           start a run right after the deploy (default: wait for the timer)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${BUILD_SERVER_HOST:-build.walletscrutiny.com}"
SOURCE_DIR="${ROOT}/external/ws_notifications"
TARGET_DIR="/opt/ws-notifications"
SERVICE_NAME="walletscrutiny-ws-notifications.service"
TIMER_NAME="walletscrutiny-ws-notifications.timer"
SERVICE_USER="build-server"

# Dev-run state and anything not needed to run the service
EXCLUDES=(
  "node_modules/"
  "/test/"
  "notifications.db"
  "logs/"
  ".local/"
  ".DS_Store"
  "*.log"
)

log() {
  printf '%s\n' "$*"
}

cd "$ROOT"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
APP_STAGE="${STAGE}/external/ws_notifications"
log "Copying ${SOURCE_DIR} alone to ${STAGE} for the tests..."
mkdir -p "${APP_STAGE}" "${STAGE}/test"
rsync -a --exclude "node_modules/" --exclude "notifications.db" --exclude "logs/" --exclude ".local/" \
  "${SOURCE_DIR}/" "${APP_STAGE}/"
# Only for the tests (npm test uses ../../test/summary-reporter.mjs); not deployed.
cp "${ROOT}/test/summary-reporter.mjs" "${STAGE}/test/"

# The tests do not load index.mjs, so check every runtime file for imports from outside.
if grep -nE "from ['\"]\.\./|import\(['\"]\.\./" --include='*.mjs' -r "$APP_STAGE" \
    --exclude-dir=node_modules --exclude-dir=test; then
  log "The files above import from outside external/ws_notifications, which is deployed alone" >&2
  exit 1
fi

log "Installing the dependencies the tests need..."
npm ci --no-audit --no-fund --prefix "$APP_STAGE"
log "Running WS Notifications tests (a failure aborts the deploy)..."
npm test --prefix "$APP_STAGE"

# A run in progress would lose node_modules under it.
if ssh -o BatchMode=yes "${HOST}" "systemctl is-active --quiet '${SERVICE_NAME}'"; then
  log "${SERVICE_NAME} is running right now; deploy again once it has finished" >&2
  exit 1
fi

log "Syncing the deploy tree to ${HOST}:${TARGET_DIR}"
ssh -o BatchMode=yes "${HOST}" "mkdir -p '${TARGET_DIR}'"

RSYNC_EXCLUDES=()
for pattern in "${EXCLUDES[@]}"; do
  RSYNC_EXCLUDES+=(--exclude "$pattern")
done

rsync -az --delete --chown="${SERVICE_USER}:${SERVICE_USER}" --info=stats1 \
  "${RSYNC_EXCLUDES[@]}" \
  "${APP_STAGE}/" \
  "${HOST}:${TARGET_DIR}/"

log "Installing dependencies and verifying on ${HOST}"
ssh -o BatchMode=yes "${HOST}" bash -s -- \
  "$TARGET_DIR" "$SERVICE_USER" "$SERVICE_NAME" "$TIMER_NAME" "${RUN_NOW:-0}" <<'REMOTE'
set -euo pipefail
TARGET_DIR="$1"
SERVICE_USER="$2"
SERVICE_NAME="$3"
TIMER_NAME="$4"
RUN_NOW="$5"
UNIT_DIR="${TARGET_DIR}/config"

if [ ! -f /etc/credstore.encrypted/build-server-ws-bot-pk ]; then
  echo "Missing /etc/credstore.encrypted/build-server-ws-bot-pk (the unit loads the bot key from it; build server README)" >&2
  exit 1
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${TARGET_DIR}"

echo "Installing npm dependencies (${TARGET_DIR}) with $(node --version)..."
rm -rf "${TARGET_DIR}/node_modules"
runuser -u "${SERVICE_USER}" -- npm ci --omit=dev --no-audit --no-fund --prefix "${TARGET_DIR}"

echo "Verifying layout and imports..."
test -f "${TARGET_DIR}/index.mjs"
test -d "${TARGET_DIR}/node_modules"
cd "${TARGET_DIR}"
# Importing better-sqlite3 does not load its native addon; opening a database does.
# nostr.mjs is left out: it loads logger.mjs, which creates a log folder here.
runuser -u "${SERVICE_USER}" -- node --input-type=module -e 'await import("./config/env.mjs"); await import("./db.mjs"); await import("nostr-tools/pool"); const { default: Database } = await import("better-sqlite3"); new Database(":memory:").close(); console.log("import check passed");'

echo "Refreshing systemd units from ${UNIT_DIR}..."
cp "${UNIT_DIR}/${SERVICE_NAME}" /etc/systemd/system/
cp "${UNIT_DIR}/${TIMER_NAME}" /etc/systemd/system/
# See scripts/deploy-build-server.sh: daemon-reload can take minutes on this host.
export SYSTEMD_BUS_TIMEOUT=900
if ! systemctl daemon-reload; then
  echo "Warning: systemctl daemon-reload failed; enabling the timer anyway" >&2
fi
echo "Enabling ${TIMER_NAME}..."
systemctl enable --now "${TIMER_NAME}"
# Clear a failed state left by an earlier run, so the unit shows the next run's result.
systemctl reset-failed "${SERVICE_NAME}" 2>/dev/null || true

if [ "${RUN_NOW}" = "1" ]; then
  echo "Starting ${SERVICE_NAME} now (runs in the background, follow it with journalctl -u ${SERVICE_NAME} -f)..."
  systemctl start --no-block "${SERVICE_NAME}"
fi

systemctl --no-pager list-timers "${TIMER_NAME}"
REMOTE

log "Done. Target: ${TARGET_DIR}"
