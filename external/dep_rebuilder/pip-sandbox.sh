#!/bin/bash
# Runs inside the sandbox containers (rebuild-pip.mjs) as an unprivileged user.
# Three phases, each its own container:
#   clone  network; git only. The tag of the version, into /work/src, with its submodules.
#          Then the project's build files are read, as text and as data (pip-prepare.py):
#          where the project is, and which build tools it asks for.
#   tools  network; no code of the repository runs. The Python of the release day and the
#          build tools the project asks for, as they were on that day, into /work/dr:
#            - uv (the official download, checked against the hash below) fetches both;
#            - only ready-made wheels are installed (--only-binary), so no setup.py of a
#              tool runs either, and none uploaded after the published file was;
#            - uv is started from an empty directory and told to read no settings file;
#            - once the tools are in place nothing of them is started in this step (uv asks
#              the Python for its version before): a tool can bring a .pth file, which
#              Python runs at every start.
#   build  no network; this is where the code of the repository runs, as in npm's build step:
#          the project's build backend makes the source archive, and for a wheel the wheel,
#          once from that archive (as `python -m build` does) and once from the checkout.
#          rebuild-pip.mjs judges the closer one. Nothing runs after this step.
# Inputs: REPO, REF (tag or commit), NAME, VERSION, KIND (wheel or sdist: the file to rebuild),
# DIR (the project's directory in the repository), PYV (the Python, as 3.12), NEWER (when the
# published file was uploaded), EPOCH (the same in seconds), PINS (tools at exact versions).
set -eu
export HOME=/work/home GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME"
T=/work/dr
UV_VERSION=0.14.0
UV_SHA256=faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08 # of uv-x86_64-unknown-linux-musl.tar.gz

case "${PHASE:?}" in
clone)
  echo "== source $REPO $REF"
  mkdir "$T" # what the later steps download and write: made here, so nothing of the repository can take its place
  # Only that tag, as a shallow repository, and under its name: a project that takes its
  # version from git (setuptools-scm, hatch-vcs) asks git which tag it is on. A commit, or a
  # host that does not hand out a single one, as for the other ecosystems.
  git init --quiet /work/src
  cd /work/src
  git remote add origin "$REPO"
  if git fetch --quiet --depth 1 origin "refs/tags/$REF:refs/tags/$REF" 2>/dev/null; then
    git -c advice.detachedHead=false checkout --quiet "refs/tags/$REF"
  elif git fetch --quiet --depth 1 origin "$REF" 2>/dev/null; then
    git -c advice.detachedHead=false checkout --quiet FETCH_HEAD
  else
    git fetch --quiet --tags origin
    git -c advice.detachedHead=false checkout --quiet "$REF"
  fi
  if [ -f .gitmodules ]; then
    git submodule update --quiet --init --recursive --depth 1 > "$T/submodules.log" 2>&1 \
      || git submodule update --quiet --init --recursive > "$T/submodules.log" 2>&1 \
      || echo "== submodules could not be fetched" # git's own words stay out of this log: they carry names the repository chose
  fi
  git log -1 --format='commit %H %cI'
  # Said here, by this script: rebuild-pip.mjs takes these lines from this step only.
  python3 -I -c '__PIP_PREPARE__' /work/src "$NAME" "$T"
  ;;
tools)
  [ -d "$T" ] && [ ! -L "$T" ] && [ -f "$T/requires.txt" ] || { echo "Error: the clone step left nothing to work with"; exit 3; }
  rm -rf "$T/venv" "$T/uv" "$T/uv-cache" "$T/python" # of a try before
  mkdir -p "$T/uv" "$T/empty"
  cd "$T/empty"
  [ -f "$T/uv.tar.gz" ] || curl -fsSL --retry 2 --max-time 300 "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-musl.tar.gz" -o "$T/uv.tar.gz" \
    || { echo "Error: uv $UV_VERSION could not be downloaded"; exit 3; }
  echo "$UV_SHA256  $T/uv.tar.gz" | sha256sum -c --quiet || { echo "Error: the uv download does not have the expected hash"; exit 3; }
  tar -xzf "$T/uv.tar.gz" -C "$T/uv" --strip-components=1
  export UV_NO_CONFIG=1 UV_CACHE_DIR="$T/uv-cache" UV_PYTHON_INSTALL_DIR="$T/python" UV_PYTHON_PREFERENCE=only-managed UV_NO_PROGRESS=1 UV_LINK_MODE=copy
  "$T/uv/uv" python install --quiet "$PYV" || { echo "Error: no Python $PYV to download"; exit 3; }
  echo "== python $(ls "$T/python" | sed -n 's/^cpython-\([0-9]*\.[0-9]*\.[0-9][0-9a-z]*\)-.*/\1/p' | head -n 1)"
  "$T/uv/uv" venv --quiet --python "$PYV" "$T/venv"
  printf '%s\n' ${PINS:-} | sed '/^$/d' > "$T/pins.txt"
  echo "== tools as of $NEWER${PINS:+, with $PINS}"
  # uv lists what it installs as " + name==version"; rebuild-pip.mjs reads the tools from there.
  "$T/uv/uv" pip install --python "$T/venv/bin/python" --only-binary :all: --exclude-newer "$NEWER" \
    --index-url https://pypi.org/simple -r "$T/requires.txt" ${PINS:+-r "$T/pins.txt"} 2>&1
  rm -rf "$T/uv-cache"
  ;;
build)
  [ -d "$T" ] && [ ! -L "$T" ] && [ -x "$T/venv/bin/python" ] || { echo "Error: the tools step left no Python"; exit 3; }
  export PATH="$T/venv/bin:$PATH" VIRTUAL_ENV="$T/venv" SOURCE_DATE_EPOCH="${EPOCH:-315532800}"
  export npm_config_offline=true # a build that calls npm: without this it waits minutes for a registry it cannot reach
  BACKEND="$(head -n 1 "$T/backend")" BACKEND_PATH="$(paste -sd: "$T/backend-path")"
  export BACKEND BACKEND_PATH
  backend() { python -c '__PIP_BACKEND__' "$@"; }
  # the one file a backend left in a directory, copied to where rebuild-pip.mjs looks for it
  put() {
    [ "$(find "$1" -maxdepth 1 -type f 2>/dev/null | wc -l)" = 1 ] || return 1
    cp "$(find "$1" -maxdepth 1 -type f)" "$2"
  }
  B="$T/built"
  rm -rf "$B"; mkdir -p "$B"
  # (a copy for the wheel from the checkout: building the source archive leaves files behind)
  if [ "$KIND" = wheel ]; then cp -a /work/src /work/src2; fi
  echo "== source archive"
  (cd "/work/src/${DIR:-.}" && backend sdist "$B/sdist") && put "$B/sdist" "$B/sdist.tar.gz" || echo "== no source archive"
  if [ "$KIND" = sdist ]; then
    [ -f "$B/sdist.tar.gz" ] && cp "$B/sdist.tar.gz" /out/sdist.tar.gz
  else
    if [ -f "$B/sdist.tar.gz" ]; then
      echo "== wheel from the source archive"
      mkdir "$B/unpacked"
      tar -xzf "$B/sdist.tar.gz" -C "$B/unpacked" --strip-components=1 \
        && (cd "$B/unpacked" && backend wheel "$B/via-sdist") && put "$B/via-sdist" /out/via-sdist.whl || echo "== no wheel from the source archive"
    fi
    echo "== wheel from the checkout"
    (cd "/work/src2/${DIR:-.}" && backend wheel "$B/direct") && put "$B/direct" /out/direct.whl || echo "== no wheel from the checkout"
  fi
  [ -n "$(ls /out)" ] || { echo "Error: the build left no file"; exit 1; }
  ;;
*) echo "unknown phase $PHASE"; exit 2;;
esac
