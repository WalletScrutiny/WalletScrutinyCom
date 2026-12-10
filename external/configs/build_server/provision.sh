#!/usr/bin/env bash
# Prepare a machine to be the WalletScrutiny build server: everything the
# deploy scripts (scripts/deploy-*.sh) expect to find and do not set up.
#
# Runs on the server as root; scripts/provision-build-server.sh copies this
# folder there and starts it (npm run provision:build-server). Every step
# checks before it changes anything, so it can be run again at any time, also
# on the server in use: nothing that exists is replaced, no service is
# restarted, no user loses a group or an id range.
#
#   provision.sh                 packages, Nix, users, groups, sudo rules, folders,
#                                publish keys, Uptime Kuma, ipatool
#   provision.sh credentials     asks for every secret that is missing and
#                                stores it (needs a terminal); with names after
#                                it, asks for those again:
#                                provision.sh credentials build-server-gh-public-token
#
# What stays manual is listed in external/build_server/README.md,
# "Rebuilding the server from scratch".
#
# Environment:
#   WEB_HOST   the host the results are published to (default: walletscrutiny.com)

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WEB_HOST="${WEB_HOST:-walletscrutiny.com}"

NODE_MAJOR=22
# The installer checks the hash of the release it downloads.
NIX_VERSION=2.34.7
NIX_INSTALLER_SHA256=e9d447ce3d2ff62d7ff9cb6ef401de6fa8acb148839dd00f7271945d7b638b14
IPATOOL_VERSION=2.8.1
IPATOOL_SHA256=c5a7d35d98a0ac41fbb9d21c19437c3e6006c6e32556f484d09ed26872f9c283

SERVICE_USER=build-server
REBUILDER_USER=dep-rebuilder
BUILD_USERS=(abs-runner abs-token)
ABS_TREE=/opt/build-server/walletScrutinyCom
CREDSTORE=/etc/credstore.encrypted
# The credentials the units load. scripts/provision-build-server.sh reads the
# names from the unit files (CREDENTIAL_NAMES), so a renamed or new one is asked
# for without a change here; this list is for a start by hand, and the texts are
# what the prompt says (build server, source analysis and iOS READMEs).
DEFAULT_CREDENTIALS="build-server-ws-bot-pk build-server-gh-packages-token build-server-gh-public-token source-analysis-alert-nsec build-server-ios-builds-token build-server-ipatool-passphrase"
declare -A CREDENTIAL_PROMPTS=(
  [build-server-ws-bot-pk]="Nostr private key (nsec) of the WalletScrutiny Bot account"
  [build-server-gh-packages-token]="GitHub token with read:packages only"
  [build-server-gh-public-token]="Public-only GitHub token"
  [source-analysis-alert-nsec]="Nostr private key (nsec) of the WalletScrutiny Notification account"
  [build-server-ios-builds-token]="GitHub token for WalletScrutiny/ios-builds (Actions: read and write)"
  [build-server-ipatool-passphrase]="ipatool keychain passphrase"
)
read -r -a CREDENTIALS <<< "${CREDENTIAL_NAMES:-$DEFAULT_CREDENTIALS}"

step() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run this as root"
command -v apt-get >/dev/null || die "this script is written for Ubuntu (apt-get not found)"

# ---------------------------------------------------------------- packages

install_packages() {
  step "Packages"
  export DEBIAN_FRONTEND=noninteractive
  # asciinema, docker.io, podman: build scripts and their recordings (uidmap,
  # slirp4netns and fuse-overlayfs are what rootless podman needs);
  # acl: ABS clears ACLs from build folders (setfacl); sqlite3, zstd, rsync:
  # the database backup; git, rsync, openssh-client: the source analysis and
  # the copies to the web host; xz-utils: the Nix installer; python3: the iOS
  # store watch.
  local wanted=(asciinema docker.io podman uidmap slirp4netns fuse-overlayfs
    acl sqlite3 zstd rsync git openssh-client curl ca-certificates gnupg
    jq xz-utils python3 sudo)
  # Only what is missing: naming an installed package would upgrade it, and an
  # upgrade of docker.io restarts every container on the host.
  local package missing=()
  for package in "${wanted[@]}"; do
    dpkg -s "$package" 2>/dev/null | grep -q '^Status: install ok installed' || missing+=("$package")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    note "installing: ${missing[*]}"
    apt-get update -q
    apt-get install -y -q "${missing[@]}"
  fi
  systemctl enable docker.service >/dev/null 2>&1
  systemctl is-active --quiet docker.service || systemctl start docker.service

  local have=0
  if command -v node >/dev/null; then have="$(node --version | sed 's/^v\([0-9]*\).*/\1/')"; fi
  if [ "$have" -lt "$NODE_MAJOR" ]; then
    note "Node.js ${NODE_MAJOR} from NodeSource (found: ${have})"
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    apt-get install -y -q nodejs
  fi
  note "node $(node --version), npm $(npm --version)"
}

install_uptime_kuma() {
  step "Uptime Kuma"
  if ! dpkg -s uptime-kuma >/dev/null 2>&1; then
    # external/web-monitoring/README.md, "Install Uptime Kuma"
    mkdir -p /etc/apt/keyrings
    curl -fsSL https://codeberg.org/api/packages/c8h4/debian/repository.key -o /etc/apt/keyrings/codeberg-c8h4.asc
    cat > /etc/apt/sources.list.d/uptime-kuma.sources <<'EOF'
Types: deb
URIs: https://codeberg.org/api/packages/c8h4/debian
Suites: trixie
Components: uptime-kuma
Signed-by: /etc/apt/keyrings/codeberg-c8h4.asc
EOF
    apt-get update -q
    apt-get install -y -q uptime-kuma
  fi
  systemctl enable uptime-kuma.service >/dev/null
  systemctl is-active --quiet uptime-kuma.service || systemctl start uptime-kuma.service || true
  if ! kuma_answers; then
    # Package 2.5.9-1 leaves out modules its server needs ("Cannot find module
    # 'oracledb'") and never starts; npm adds what package.json names.
    note "it does not start; completing its node modules with npm"
    (cd /usr/share/nodejs/uptime-kuma && npm install --omit=dev --legacy-peer-deps --no-audit --no-fund)
    systemctl reset-failed uptime-kuma.service
    systemctl restart uptime-kuma.service || true
    if ! kuma_answers; then
      note "WARNING: Uptime Kuma still does not start (journalctl -u uptime-kuma); everything else is done"
      return
    fi
  fi
  note "running on port 3001; its login, monitors and the Discord notification are set up by hand"
}

kuma_answers() {
  for _ in $(seq 1 15); do
    if curl -s -o /dev/null --max-time 3 http://127.0.0.1:3001/; then return 0; fi
    sleep 2
  done
  return 1
}

install_nix() {
  step "Nix ${NIX_VERSION}"
  local nix=/nix/var/nix/profiles/default/bin/nix
  if [ ! -x "$nix" ]; then
    local tmp
    tmp="$(mktemp -d)"
    curl -fsSL "https://releases.nixos.org/nix/nix-${NIX_VERSION}/install" -o "${tmp}/install"
    echo "${NIX_INSTALLER_SHA256}  ${tmp}/install" | sha256sum -c - >/dev/null \
      || die "the Nix installer does not have the expected hash"
    sh "${tmp}/install" --daemon --yes
    rm -rf "$tmp"
  fi
  mkdir -p /etc/nix
  touch /etc/nix/nix.conf
  if ! grep -q '^experimental-features *=.*flakes' /etc/nix/nix.conf; then
    echo 'experimental-features = nix-command flakes' >> /etc/nix/nix.conf
    systemctl restart nix-daemon.service 2>/dev/null || true
  fi
  # sudo and runuser start no login shell, so /etc/profile.d/nix.sh is not read
  local tool
  for tool in nix nix-collect-garbage; do
    [ -e "/usr/local/bin/${tool}" ] || ln -s "/nix/var/nix/profiles/default/bin/${tool}" "/usr/local/bin/${tool}"
  done
  systemctl enable --now nix-daemon.socket >/dev/null 2>&1 || true
  note "$("$nix" --version)"

  # deploy:build-server enables walletscrutiny-build-server-nix-gc.timer, whose
  # unit starts a script that is not in the repository. Until it is, the unit
  # does nothing (the same drop-in is on the server in use).
  local dropin=/etc/systemd/system/walletscrutiny-build-server-nix-gc.service.d
  if [ ! -e "${dropin}/override.conf" ]; then
    mkdir -p "$dropin"
    printf '[Service]\nExecStart=\nExecStart=/usr/bin/true\n' > "${dropin}/override.conf"
  fi
}

install_ipatool() {
  step "ipatool ${IPATOOL_VERSION}"
  if [ "$(/usr/local/bin/ipatool --version 2>/dev/null || true)" = "ipatool version ${IPATOOL_VERSION}" ]; then
    note "already installed"
    return
  fi
  local tmp name="ipatool-${IPATOOL_VERSION}-linux-amd64"
  tmp="$(mktemp -d)"
  curl -fsSL "https://github.com/majd/ipatool/releases/download/v${IPATOOL_VERSION}/${name}.tar.gz" -o "${tmp}/ipatool.tar.gz"
  echo "${IPATOOL_SHA256}  ${tmp}/ipatool.tar.gz" | sha256sum -c - >/dev/null \
    || die "the ipatool download does not have the expected hash"
  tar -xzf "${tmp}/ipatool.tar.gz" -C "$tmp"
  install -o root -g root -m 755 "${tmp}/bin/${name}" /usr/local/bin/ipatool
  rm -rf "$tmp"
  note "installed; the Apple account login is done by hand"
}

# ---------------------------------------------------------- users and groups

ensure_group() { # name [--system]
  getent group "$1" >/dev/null || addgroup ${2:-} "$1" >/dev/null
}

# Rootless podman needs an id range of the user's own. A range is only added
# to a user that has none, above every range already given out.
ensure_subids() {
  local user="$1" start
  touch /etc/subuid /etc/subgid
  if grep -q "^${user}:" /etc/subuid && grep -q "^${user}:" /etc/subgid; then return; fi
  start="$(awk -F: 'BEGIN { max = 100000 } { end = $2 + $3; if (end > max) max = end } END { print max }' /etc/subuid /etc/subgid)"
  usermod --add-subuids "${start}-$((start + 65535))" --add-subgids "${start}-$((start + 65535))" "$user"
  note "${user}: ids ${start}-$((start + 65535)) for rootless podman"
}

create_users() {
  step "Users and groups"
  local user

  # The service account of ABS, the source analysis, the notifications, the
  # backup and the homepage check. Its home holds the iOS store copies and
  # ipatool's session.
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    adduser --system --group --home /opt/build-server --shell /usr/sbin/nologin "$SERVICE_USER" >/dev/null
    # Admins without root read the deployed tree; the secrets in it are files of mode 600
    chmod 755 /opt/build-server
    note "created ${SERVICE_USER}"
  fi

  # The users build scripts run as (build server README, "Build users")
  ensure_group abs-builds --system
  for user in "${BUILD_USERS[@]}"; do
    if ! id "$user" >/dev/null 2>&1; then
      adduser --system --group --home "/home/${user}" --shell /bin/bash "$user" >/dev/null
      chmod 700 "/home/${user}"
      note "created ${user}"
    fi
    usermod -aG abs-builds "$user"
  done

  # The dependency rebuilder's own user, the one deploy:dep-rebuilder would
  # create; it is needed before that deploy for its publish key and database.
  if ! id "$REBUILDER_USER" >/dev/null 2>&1; then
    adduser --disabled-password --gecos 'WalletScrutiny dependency rebuilder' --home "/var/lib/${REBUILDER_USER}" "$REBUILDER_USER" >/dev/null
    note "created ${REBUILDER_USER}"
  fi

  for user in "$SERVICE_USER" "${BUILD_USERS[@]}" "$REBUILDER_USER"; do
    ensure_subids "$user"
    loginctl enable-linger "$user"
  done

  # docker: source analysis and build scripts; kvm and windows-images: the
  # Windows builds (issue 984); the two build users' groups: ABS reads their
  # build folders.
  ensure_group kvm --system
  ensure_group windows-images --system
  usermod -aG "docker,kvm,windows-images,abs-builds,$(IFS=,; echo "${BUILD_USERS[*]}")" "$SERVICE_USER"

  # Verifiers who may try iOS build scripts (ios/README.md); members are added by hand
  ensure_group ios-testers
}

install_sudoers() { # file name, content on stdin
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp"
  visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; die "sudo rules for $1 do not parse"; }
  install -o root -g root -m 440 "$tmp" "/etc/sudoers.d/$1"
  rm -f "$tmp"
}

install_sudo_rules() {
  step "sudo rules"
  local runner_uid token_uid
  runner_uid="$(id -u abs-runner)"
  token_uid="$(id -u abs-token)"
  # Build server README, "Build users", explains each line.
  install_sudoers walletscrutiny-build-server <<EOF
${SERVICE_USER} ALL=(root) NOPASSWD: /usr/local/sbin/build-server-safe-rmdir.sh *
${SERVICE_USER} ALL=(abs-runner,abs-token) NOPASSWD:SETENV: ALL
${SERVICE_USER} ALL=(root) NOPASSWD: /usr/bin/systemctl restart user@${runner_uid}.service, /usr/bin/systemctl restart user@${token_uid}.service
Defaults>abs-runner,abs-token !log_allowed
EOF
  # ios/README.md, "Trying a script without the service account"
  install_sudoers ios-testers <<EOF
%ios-testers ALL=(${SERVICE_USER}) NOPASSWD: ${ABS_TREE}/external/build_server/ios/try-script.sh
EOF
  note "/etc/sudoers.d/walletscrutiny-build-server, /etc/sudoers.d/ios-testers"
}

create_folders() {
  step "Folders"
  [ -d "$ABS_TREE" ] || install -d -o "$SERVICE_USER" -g "$SERVICE_USER" "$ABS_TREE"
  # Build users can enter it but not create, rename or replace anything in it
  mkdir -p /opt/build-server-builds
  chown "${SERVICE_USER}:abs-builds" /opt/build-server-builds
  chmod 2750 /opt/build-server-builds
  # Golden image and VM key of the Windows builds; filled by hand (issue 984)
  [ -d /var/lib/walletscrutiny-windows ] || install -d -o root -g windows-images -m 2775 /var/lib/walletscrutiny-windows
  mkdir -p "$CREDSTORE"
  chmod 700 "$CREDSTORE"
}

install_host_config() {
  step "sshd and sysctl settings"
  local changed=0 file=99-session-stability.conf
  if ! cmp -s "${HERE}/sshd_config.d/${file}" "/etc/ssh/sshd_config.d/${file}"; then
    install -o root -g root -m 644 "${HERE}/sshd_config.d/${file}" "/etc/ssh/sshd_config.d/${file}"
    if sshd -t; then
      systemctl reload ssh.service
      changed=1
    else
      rm -f "/etc/ssh/sshd_config.d/${file}"
      die "sshd refuses ${file}; removed it again"
    fi
  fi
  file=99-mtu-probing.conf
  if ! cmp -s "${HERE}/sysctl.d/${file}" "/etc/sysctl.d/${file}"; then
    install -o root -g root -m 644 "${HERE}/sysctl.d/${file}" "/etc/sysctl.d/${file}"
    sysctl -q -p "/etc/sysctl.d/${file}"
    changed=1
  fi
  [ "$changed" = 1 ] || note "already in place"
}

# ------------------------------------------------------------- publish keys

# The keys the results and the database snapshots are copied to the web host
# with (source analysis README, "Setting up from scratch", step 2; dependency
# rebuilder README, "Publishing the results"; db_backup README, "Setting up").
create_publish_key() { # directory, comment, key owner, directory owner
  local dir="$1" comment="$2" owner="$3" dir_owner="$4"
  [ -d "$dir" ] || install -d -o "$dir_owner" -g "$dir_owner" -m 755 "$dir"
  if [ ! -f "${dir}/publish_ed25519" ]; then
    ssh-keygen -q -t ed25519 -N '' -C "$comment" -f "${dir}/publish_ed25519"
    note "new key ${dir}/publish_ed25519"
  fi
  chown "${owner}:" "${dir}/publish_ed25519"
  chmod 600 "${dir}/publish_ed25519"
  if [ ! -s "${dir}/known_hosts" ]; then
    if ssh-keyscan -T 15 -t ed25519 "$WEB_HOST" > "${dir}/known_hosts.new" 2>/dev/null && [ -s "${dir}/known_hosts.new" ]; then
      mv "${dir}/known_hosts.new" "${dir}/known_hosts"
      chown "${dir_owner}:" "${dir}/known_hosts"
      chmod 644 "${dir}/known_hosts"
    else
      rm -f "${dir}/known_hosts.new"
      note "WARNING: could not read the host key of ${WEB_HOST}; run this again when it is reachable"
    fi
  fi
}

create_publish_keys() {
  step "Keys for the copies to ${WEB_HOST}"
  create_publish_key /etc/walletscrutiny-source-analysis source-analysis-publish "$SERVICE_USER" root
  create_publish_key /etc/walletscrutiny-dep-rebuilder dep-rebuilder-publish "$REBUILDER_USER" "$REBUILDER_USER"

  mkdir -p /etc/walletscrutiny-db-backup
  if [ ! -f /etc/walletscrutiny-db-backup/env ]; then
    (umask 077; cat > /etc/walletscrutiny-db-backup/env <<EOF
WS_BACKUP_PUSH_TARGET=db-backup@${WEB_HOST}:/
WS_BACKUP_PUSH_SSH="ssh -i /etc/walletscrutiny-source-analysis/publish_ed25519 -o UserKnownHostsFile=/etc/walletscrutiny-source-analysis/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes"
EOF
    )
    note "wrote /etc/walletscrutiny-db-backup/env"
  fi
}

summary() {
  local sa_pub rb_pub
  sa_pub="$(cat /etc/walletscrutiny-source-analysis/publish_ed25519.pub)"
  rb_pub="$(cat /etc/walletscrutiny-dep-rebuilder/publish_ed25519.pub)"
  cat <<EOF

==> Done. Left to do by hand (external/build_server/README.md, "Rebuilding the server from scratch"):

1. The secrets:   npm run provision:build-server -- credentials
   stored now:    $(ls "$CREDSTORE" 2>/dev/null | tr '\n' ' ')

2. On ${WEB_HOST}, the authorized_keys of three accounts must hold these keys
   (one line each; replace the line of the old server):

   ~source-analysis/.ssh/authorized_keys
   command="rrsync /srv/source-analysis",restrict ${sa_pub}

   ~db-backup/.ssh/authorized_keys
   command="rrsync /srv/db-backup",restrict ${sa_pub}

   ~dep-rebuilder/.ssh/authorized_keys
   command="rrsync /srv/dep-rebuilder",restrict ${rb_pub}

   The host key saved for ${WEB_HOST}; compare it with
   "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub" run there:
   $(ssh-keygen -lf /etc/walletscrutiny-source-analysis/known_hosts 2>/dev/null || echo 'none saved yet')
EOF
}

# -------------------------------------------------------------- credentials

store_credentials() {
  local again=" $* " name secret file
  [ -t 0 ] || die "the credentials are typed in, so this needs a terminal (ssh -t)"
  for name in "${CREDENTIALS[@]}"; do
    [[ "$name" =~ ^[a-z0-9-]+$ ]] || die "not a credential name: ${name}"
  done
  for name in "$@"; do
    [[ " ${CREDENTIALS[*]} " == *" ${name} "* ]] || die "no credential is called ${name} (known: ${CREDENTIALS[*]})"
  done
  step "Credentials in ${CREDSTORE} (leave one empty to skip it)"
  mkdir -p "$CREDSTORE"
  chmod 700 "$CREDSTORE"
  for name in "${CREDENTIALS[@]}"; do
    file="${CREDSTORE}/${name}"
    if [ -f "$file" ] && [[ "$again" != *" ${name} "* ]]; then
      note "${name}: already stored"
      continue
    fi
    secret="$(systemd-ask-password "${CREDENTIAL_PROMPTS[$name]:-Value} (${name}):")"
    if [ -z "$secret" ]; then
      note "${name}: skipped"
      continue
    fi
    printf '%s' "$secret" | systemd-creds encrypt --name="$name" - "${file}.new"
    chmod 600 "${file}.new"
    mv -f "${file}.new" "$file"
    note "${name}: stored"
  done
  unset secret

  # The two Uptime Kuma push URLs of the homepage check (web-monitoring README, "Deploy")
  local env=/etc/walletscrutiny-web-monitoring/env content_url js_url
  if [ ! -f "$env" ]; then
    step "Uptime Kuma push URLs (leave empty to skip; the monitors must exist first)"
    read -r -p "    Push URL of the content monitor: " content_url
    read -r -p "    Push URL of the JavaScript monitor: " js_url
    if [ -n "$content_url" ] && [ -n "$js_url" ]; then
      mkdir -p /etc/walletscrutiny-web-monitoring
      (umask 077; printf 'UPTIME_KUMA_CONTENT_PUSH_URL=%s\nUPTIME_KUMA_JS_PUSH_URL=%s\n' "$content_url" "$js_url" > "$env")
      note "wrote ${env}"
    else
      note "skipped; deploy:web-monitoring refuses to run without ${env}"
    fi
  fi

  # try-script.sh runs under sudo, which the credential store does not reach:
  # it reads these two from files of the service account (ios/README.md)
  local home pair cred target
  home="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
  for pair in build-server-ios-builds-token:.ios-builds-token build-server-ipatool-passphrase:.ipatool-passphrase; do
    cred="${pair%%:*}"; target="${home}/${pair#*:}"
    [ -f "${CREDSTORE}/${cred}" ] || continue
    systemd-creds decrypt --name="$cred" "${CREDSTORE}/${cred}" - \
      | runuser -u "$SERVICE_USER" -- sh -c 'umask 077; cat > "$1"' sh "$target"
    note "copy of ${cred} in ${target}"
  done

  local missing=()
  for name in "${CREDENTIALS[@]}"; do
    [ -f "${CREDSTORE}/${name}" ] || missing+=("$name")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    printf '\nStill missing: %s\n' "${missing[*]}"
  else
    printf '\nAll %s credentials are stored.\n' "${#CREDENTIALS[@]}"
  fi
}

# --------------------------------------------------------------------- main

case "${1:-host}" in
  host)
    install_packages
    install_nix
    create_users
    install_sudo_rules
    create_folders
    install_host_config
    create_publish_keys
    install_uptime_kuma
    install_ipatool
    summary
    ;;
  credentials)
    shift
    id "$SERVICE_USER" >/dev/null 2>&1 || die "run the provisioning without arguments first"
    store_credentials "$@"
    ;;
  *)
    die "usage: provision.sh [credentials [name...]]"
    ;;
esac
