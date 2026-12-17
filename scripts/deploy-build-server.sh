#!/usr/bin/env bash
# Deploy the WalletScrutiny tree to build.walletscrutiny.com for the ABS.
#
# SSH config for that host uses User root. The systemd unit
# walletscrutiny-build-server.service runs:
#   ExecStart=/usr/bin/node index.mjs
#   WorkingDirectory=/opt/build-server/walletScrutinyCom/external/build_server
# ABS imports src/ and scripts/ from the repo root, so each deploy copies the
# full project (not only external/build_server).
# The unit is enabled on each deploy (not only started) so it comes back after reboot.
#
# Usage:
#   scripts/deploy-build-server.sh
#
# Environment:
#   BUILD_SERVER_HOST   default: build.walletscrutiny.com
#   SKIP_TESTS=1        skip local ABS tests

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${BUILD_SERVER_HOST:-build.walletscrutiny.com}"
TARGET_DIR="/opt/build-server/walletScrutinyCom"
SERVICE_NAME="walletscrutiny-build-server.service"
SERVICE_USER="build-server"

EXCLUDES=(
  ".git/"
  "node_modules/"
  "_site/"
  "dist/"
  "images/"
  "playwright-report/"
  "test-results/"
  ".jekyll-cache/"
  ".idea/"
  ".vscode/"
  ".cursor/"
  ".claude/"
  "vendor/"
  "backup/"
  "scripts/cache/"
  "external/build_server/logs/"
  "external/build_server/build_server_build_dir/"
  "external/build_server/.env"
  "*.log"
)

log() {
  printf '%s\n' "$*"
}

cd "$ROOT"

if [ "${SKIP_TESTS:-}" != "1" ]; then
  log "Installing the dependencies the tests need on this machine..."
  npm ci --no-audit --no-fund --prefix external/build_server
  log "Running ABS tests..."
  npm test --prefix external/build_server
fi

# The unit does not start while a credential it loads is missing, and the
# service is stopped below. Check them all before touching the server.
UNIT_CREDENTIALS=$(sed -n 's/^LoadCredentialEncrypted=[^:]*:\(.*\)$/\1/p' \
  "$ROOT/external/build_server/config/walletscrutiny-build-server.service")
log "Checking the credentials the unit loads on ${HOST}"
ssh -o BatchMode=yes "${HOST}" bash -s -- ${UNIT_CREDENTIALS} <<'CHECK'
missing=0
for file in "$@"; do
  if [ ! -f "$file" ]; then
    echo "Missing ${file} (walletscrutiny-build-server.service loads it; see external/build_server/README.md)" >&2
    missing=1
  fi
done
if [ "$missing" = 1 ]; then
  echo "Nothing was deployed; ABS keeps running." >&2
  exit 1
fi
CHECK

log "Stopping ${SERVICE_NAME}..."
ssh -o BatchMode=yes "${HOST}" "systemctl stop '${SERVICE_NAME}' || true"

# The helper ABS runs as root through sudo. It is sent from this machine, not
# copied from TARGET_DIR on the server: build-server owns that tree, and the
# npm ci below runs package scripts as build-server.
SAFE_RMDIR_DEST=/usr/local/sbin/build-server-safe-rmdir.sh
log "Installing ${SAFE_RMDIR_DEST} (root:root 755)"
ssh -o BatchMode=yes "${HOST}" "cat > '${SAFE_RMDIR_DEST}.new' && chown root:root '${SAFE_RMDIR_DEST}.new' && chmod 755 '${SAFE_RMDIR_DEST}.new' && mv -f '${SAFE_RMDIR_DEST}.new' '${SAFE_RMDIR_DEST}'" \
  < "$ROOT/external/build_server/scripts/build-server-safe-rmdir.sh"

log "Syncing sources to ${HOST}:${TARGET_DIR}"
ssh -o BatchMode=yes "${HOST}" "mkdir -p '${TARGET_DIR}'"

RSYNC_EXCLUDES=()
for pattern in "${EXCLUDES[@]}"; do
  RSYNC_EXCLUDES+=(--exclude "$pattern")
done

rsync -az --delete --chown="${SERVICE_USER}:${SERVICE_USER}" --info=stats1 \
  "${RSYNC_EXCLUDES[@]}" \
  "$ROOT/" \
  "${HOST}:${TARGET_DIR}/"

log "Installing dependencies and verifying on ${HOST}"
ssh -o BatchMode=yes "${HOST}" bash -s -- \
  "$TARGET_DIR" "$SERVICE_USER" "$SERVICE_NAME" <<'REMOTE'
set -euo pipefail
TARGET_DIR="$1"
SERVICE_USER="$2"
SERVICE_NAME="$3"
UNIT_DIR="${TARGET_DIR}/external/build_server/config"

rm -rf "${TARGET_DIR}/node_modules" "${TARGET_DIR}/external/build_server/node_modules"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${TARGET_DIR}"

echo "Installing npm dependencies (repo root, used by src/ and scripts/)..."
runuser -u "${SERVICE_USER}" -- npm ci --prefix "${TARGET_DIR}"

echo "Installing npm dependencies (external/build_server)..."
runuser -u "${SERVICE_USER}" -- npm ci --prefix "${TARGET_DIR}/external/build_server"

# The folder the unit names in ABS_FAILED_OUTPUT_DIR (#1056): owned by ABS,
# readable by the abs-output group, closed to everyone else. Add the people
# who may read it with usermod -aG abs-output <user>.
FAILED_OUTPUT_DIR=$(sed -n 's/^Environment=ABS_FAILED_OUTPUT_DIR=//p' \
  "${UNIT_DIR}/walletscrutiny-build-server.service")
if [ -n "${FAILED_OUTPUT_DIR}" ]; then
  echo "Setting up ${FAILED_OUTPUT_DIR}..."
  getent group abs-output >/dev/null || groupadd abs-output
  install -d -o "${SERVICE_USER}" -g abs-output -m 2750 "${FAILED_OUTPUT_DIR}"
fi

echo "Refreshing systemd units from ${UNIT_DIR}..."
cp "${UNIT_DIR}/walletscrutiny-build-server.service" /etc/systemd/system/
cp "${UNIT_DIR}/walletscrutiny-build-server-builds-cleanup.service" /etc/systemd/system/
cp "${UNIT_DIR}/walletscrutiny-build-server-builds-cleanup.timer" /etc/systemd/system/
cp "${UNIT_DIR}/walletscrutiny-build-server-nix-gc.service" /etc/systemd/system/
cp "${UNIT_DIR}/walletscrutiny-build-server-nix-gc.timer" /etc/systemd/system/
# PID 1 on this host can sit on a large set of leaked BPF fds, so
# daemon-reload takes many minutes. The default bus timeout is 25s and
# systemctl then reports "Connection timed out" while systemd is still
# reloading. Wait long enough, and still start the service if reload fails:
# the unit was stopped at the beginning of this deploy.
export SYSTEMD_BUS_TIMEOUT=900
if ! systemctl daemon-reload; then
  echo "Warning: systemctl daemon-reload failed; starting the service anyway" >&2
fi
echo "Enabling and starting ${SERVICE_NAME}..."
systemctl enable --now "${SERVICE_NAME}"
systemctl enable --now walletscrutiny-build-server-builds-cleanup.timer
systemctl enable --now walletscrutiny-build-server-nix-gc.timer
systemctl --no-pager --full status "${SERVICE_NAME}" | head -20

echo "Verifying layout and imports..."
test -f "${TARGET_DIR}/external/build_server/index.mjs"
test -f "${TARGET_DIR}/src/nostr-client.mjs"
test -f "${TARGET_DIR}/src/verifications_common.mjs"
test -f "${TARGET_DIR}/scripts/refreshDesktop.mjs"
test -f "${TARGET_DIR}/scripts/refreshHardware.mjs"
test -d "${TARGET_DIR}/node_modules"
test -d "${TARGET_DIR}/external/build_server/node_modules"

cd "${TARGET_DIR}/external/build_server"
runuser -u "${SERVICE_USER}" -- node --input-type=module -e 'await import("./config/config.mjs"); await import("../../src/nostr-client.mjs"); await import("../../src/verifications_common.mjs"); await import("better-sqlite3"); console.log("import check passed");'

echo "Deployed tree size:"
du -sh "${TARGET_DIR}" \
  "${TARGET_DIR}/node_modules" \
  "${TARGET_DIR}/external/build_server/node_modules"
REMOTE

log "Done. Target: ${TARGET_DIR}"
