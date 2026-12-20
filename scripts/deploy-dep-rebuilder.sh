#!/usr/bin/env bash
# Deploy the dependency rebuilder (external/dep_rebuilder) to the build server as a systemd service.
#
# Same host and conventions as scripts/deploy-source-analysis.sh. The rebuilder
# runs untrusted package code (in rootless podman containers), so it does not run
# as build-server (which holds the bot keys and tokens) but as its own
# unprivileged user dep-rebuilder (home /var/lib/dep-rebuilder: database, logs,
# container storage), created here. It reuses source_analysis's comparison code,
# so both folders are copied, to /opt/dep-rebuilder/external/. Backups of its
# database: external/db_backup.
#
# Installed: walletscrutiny-dep-rebuilder.service (node index.mjs serve,
# Restart=always), enabled on each deploy so it comes back after a reboot.
#
# The image Gradle and Maven builds run in is built on that host by this script,
# as the service user, when it is missing (a few minutes; once per image tag).
#
# SSH config for that host uses User root. The tests run first and a failure
# aborts the deploy.
#
# Usage:
#   npm run deploy:dep-rebuilder
#
# Environment:
#   BUILD_SERVER_HOST   default: build.walletscrutiny.com
#   RESTART=0           install without restarting a running service (default: restart, which waits for the build in progress)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${BUILD_SERVER_HOST:-build.walletscrutiny.com}"
TARGET_DIR="/opt/dep-rebuilder"
SERVICE_NAME="walletscrutiny-dep-rebuilder.service"
SERVICE_USER="dep-rebuilder"
EXCLUDES=(node_modules/ data/ .local/ .DS_Store "*.log" backup/ temp_repos/ cache/ "*.db" "*.db-*")

cd "$ROOT"
echo "Installing the dependencies the tests need on this machine..."
npm ci --no-audit --no-fund --prefix external/dep_rebuilder
echo "Running dep_rebuilder tests (a failure aborts the deploy)..."
DEP_REBUILDER_ALLOW_ROOT=1 npm test --prefix external/dep_rebuilder
git rev-parse HEAD > external/dep_rebuilder/REVISION

RSYNC_EXCLUDES=()
for pattern in "${EXCLUDES[@]}"; do RSYNC_EXCLUDES+=(--exclude "$pattern"); done

ssh -o BatchMode=yes "$HOST" "mkdir -p '${TARGET_DIR}/external'"
for dir in dep_rebuilder source_analysis; do
  echo "Syncing external/${dir} to ${HOST}:${TARGET_DIR}/external/${dir}"
  rsync -az --delete --info=stats1 "${RSYNC_EXCLUDES[@]}" "external/${dir}/" "${HOST}:${TARGET_DIR}/external/${dir}/"
done

ssh -o BatchMode=yes "$HOST" bash -s -- "$TARGET_DIR" "$SERVICE_USER" "$SERVICE_NAME" "${RESTART:-1}" <<'REMOTE'
set -euo pipefail
TARGET_DIR="$1"; SERVICE_USER="$2"; SERVICE_NAME="$3"; RESTART="$4"
APP="${TARGET_DIR}/external/dep_rebuilder"

command -v podman >/dev/null || { echo "podman is not installed (apt install podman nodejs npm uidmap)" >&2; exit 1; }
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  echo "Creating user ${SERVICE_USER}..."
  adduser --disabled-password --gecos 'WalletScrutiny dependency rebuilder' --home "/var/lib/${SERVICE_USER}" "$SERVICE_USER"
fi
grep -q "^${SERVICE_USER}:" /etc/subuid || usermod --add-subuids 100000-165535 "$SERVICE_USER"
grep -q "^${SERVICE_USER}:" /etc/subgid || usermod --add-subgids 100000-165535 "$SERVICE_USER"
loginctl enable-linger "$SERVICE_USER"
# Without /var/lib/cni, rootless podman 4 covers all of /var/lib while it sets up a network, and with it this
# user's home: a container on a network that was created there (the proxy of a Gradle build) fails with "network not found".
mkdir -p /var/lib/cni

chown -R root:root "$TARGET_DIR"
# node_modules and the REVISION file are written by the service user
chown -R "${SERVICE_USER}:${SERVICE_USER}" "$APP"
echo "Installing npm dependencies..."
rm -rf "${APP}/node_modules"
runuser -u "$SERVICE_USER" -- npm ci --prefix "$APP"

cp "${APP}/config/${SERVICE_NAME}" /etc/systemd/system/
export SYSTEMD_BUS_TIMEOUT=900
systemctl daemon-reload || echo "Warning: systemctl daemon-reload failed; enabling anyway" >&2
systemctl enable "$SERVICE_NAME"

echo "Verifying imports..."
(cd "$APP" && runuser -u "$SERVICE_USER" -- node --input-type=module -e 'await import("./db.mjs"); await import("./rebuild.mjs"); console.log("import check passed");')

# The image Gradle and Maven builds run in (README, "Maven and Gradle") is built here, in the service
# user's container storage, not pulled. Its name is the code's, so the deploy that brings a new tag builds it.
# With a clean environment and from a directory that user can read: with root's XDG_RUNTIME_DIR, or from
# /root, rootless podman fails for another user.
as_service() { (cd "$APP" && runuser -u "$SERVICE_USER" -- env -i HOME="/var/lib/${SERVICE_USER}" PATH="$PATH" "$@"); }
IMAGE="$(as_service node --input-type=module -e 'console.log((await import("./rebuild-gradle.mjs")).GRADLE_IMAGE);')"
IMAGE_WARNING=""
if as_service podman image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "The image ${IMAGE} is there."
else
  echo "Building the image ${IMAGE} (a few minutes, once per image tag)..."
  as_service podman build -t "$IMAGE" -f config/dep-rebuilder-jdk.Containerfile config \
    || IMAGE_WARNING="Warning: the image ${IMAGE} was not built (see above), so Maven artifacts are left out. npm, cargo and pip are not affected. Deploy again to retry."
fi

if [ "$RESTART" = "1" ] || ! systemctl is-active --quiet "$SERVICE_NAME"; then
  systemctl restart "$SERVICE_NAME"
fi
sleep 3
systemctl --no-pager --full status "$SERVICE_NAME" | head -12 || true
[ -z "$IMAGE_WARNING" ] || echo "$IMAGE_WARNING" >&2
echo "Follow it: journalctl -u ${SERVICE_NAME} -f      Progress: sudo -u ${SERVICE_USER} node ${APP}/index.mjs status (DEP_REBUILDER_DATA=/var/lib/${SERVICE_USER}/data)"
REMOTE
echo "Done. Target: ${HOST}:${TARGET_DIR}"
