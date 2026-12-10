#!/usr/bin/env bash
# Prepare a machine to be the build server: everything the deploy scripts
# (scripts/deploy-*.sh) need on it and do not set up themselves.
#
# Copies external/configs/build_server to the host and runs provision.sh
# there as root; that file lists what it does. It only adds what is missing,
# so it can be run again at any time, also against the server in use.
#
# SSH config for the host uses User root, as for the deploy scripts.
#
# Usage:
#   npm run provision:build-server                    # packages, users, sudo rules, keys, ...
#   npm run provision:build-server -- credentials     # type in the secrets that are missing
#   npm run provision:build-server -- credentials build-server-gh-public-token   # replace one
#
# The whole order for a new machine: external/build_server/README.md,
# "Rebuilding the server from scratch".
#
# Environment:
#   BUILD_SERVER_HOST   default: build.walletscrutiny.com
#   WEB_HOST            the host the results are published to (default: walletscrutiny.com)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${BUILD_SERVER_HOST:-build.walletscrutiny.com}"
SOURCE_DIR="${ROOT}/external/configs/build_server"

bash -n "${SOURCE_DIR}/provision.sh"

# The secrets are typed in, so that mode needs a terminal on the host
SSH=(ssh -o BatchMode=yes)
if [ "${1:-}" = "credentials" ]; then SSH=(ssh -t); fi

echo "Copying ${SOURCE_DIR} to ${HOST}"
REMOTE_DIR="$(ssh -o BatchMode=yes "${HOST}" 'mktemp -d /tmp/ws-provision.XXXXXX')"
tar -C "${SOURCE_DIR}" -cf - . | ssh -o BatchMode=yes "${HOST}" "tar -xf - -C '${REMOTE_DIR}'"

# Every credential a unit of this repository loads, so the list cannot fall behind the units
CREDENTIAL_NAMES="$(sed -n 's/^LoadCredentialEncrypted=\([a-z0-9-]*\):.*/\1/p' "$ROOT"/external/*/config/*.service | sort -u | tr '\n' ' ')"

status=0
"${SSH[@]}" "${HOST}" "WEB_HOST='${WEB_HOST:-walletscrutiny.com}' CREDENTIAL_NAMES='${CREDENTIAL_NAMES}' bash '${REMOTE_DIR}/provision.sh' $(printf '%q ' "$@")" || status=$?
ssh -o BatchMode=yes "${HOST}" "rm -rf '${REMOTE_DIR}'"
exit "$status"
