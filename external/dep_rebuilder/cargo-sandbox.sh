#!/bin/bash
# Runs inside the sandbox containers (rebuild-cargo.mjs) as an unprivileged user.
# Two phases, each its own container:
#   clone    network; git only. The commit the crate names, into /work/src, with its
#            submodules (crates that carry a C library keep it in one).
#   package  network; `cargo package --no-verify`, which is what `cargo publish` runs to make
#            the .crate. No code of the repository runs in it:
#              - nothing is compiled, so no build script and no proc macro (--no-verify),
#                and there is no Rust compiler to run one with (RUSTC is a script that
#                answers the version question and nothing else);
#              - cargo is started from an empty directory, and it looks for .cargo/config.toml
#                and rust-toolchain.toml from where it is started, not from the manifest: the
#                repository's own (which can name programs for cargo to run) are not read.
#                (The clone step takes a release number out of rust-toolchain.toml, as text.)
#            The network is for cargo itself (the official download, checked against the hash
#            of the release manifest) and for the registry index cargo reads to write Cargo.lock.
# Inputs: REPO, REF (commit or tag), NAME (the crate), VERSION, DIR (its directory in the
# repository), CARGOV (the cargo to package with, as 1.75), NOGIT=1 (pack also without git).
set -eu
export HOME=/work/home GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME"
locate() { node -e '__CARGO_LOCATE__' "$@"; }

case "${PHASE:?}" in
clone)
  echo "== source $REPO $REF ${DIR:-.}"
  mkdir /work/dr # what the package step downloads and writes: made here, so nothing of the repository can take its place
  # Only that commit, as a shallow repository. Not a partial clone (--filter): the cargo of some
  # years ago cannot open one, and then packs the directory without asking git which files are
  # tracked, so without the dot files and without .cargo_vcs_info.json. A host that does not
  # hand out a single commit is cloned whole.
  git init --quiet /work/src
  cd /work/src
  git remote add origin "$REPO"
  if git fetch --quiet --depth 1 origin "$REF" 2>/dev/null; then
    git -c advice.detachedHead=false checkout --quiet FETCH_HEAD
  else
    git fetch --quiet --tags origin
    git -c advice.detachedHead=false checkout --quiet "$REF"
  fi
  if [ -f .gitmodules ]; then
    git submodule update --quiet --init --recursive --depth 1 > /work/dr/submodules.log 2>&1 \
      || git submodule update --quiet --init --recursive > /work/dr/submodules.log 2>&1 \
      || echo "== submodules could not be fetched" # git's own words stay out of this log: they carry names the repository chose
  fi
  git log -1 --format='commit %H %cI'
  # A manifest that reaches a sibling crate by way of the repository's own name (../../prost
  # from inside prost) finds it when the checkout also answers to that name. Never under a
  # name this script uses, nor one that starts with a dot (.cargo is where cargo looks for settings).
  as=$(basename "$REPO" .git)
  case "$as" in *[!A-Za-z0-9._-]*|.*|""|dr|src|home) ;; *) [ -e "/work/$as" ] || ln -s src "/work/$as";; esac
  # Said here, by this script: rebuild-cargo.mjs takes these lines from this step only.
  # The crate is looked up by name when it is not where the crate's own record says.
  at=$(locate /work/src "${DIR:-.}" "$NAME")
  if [ -n "$at" ]; then echo "== package directory: $at"; fi
  # The Rust release the repository pins for itself, when it does: rust-toolchain (the older
  # name, which rustup prefers) or rust-toolchain.toml, in the crate's directory or the closest
  # one above it, as rustup picks it for a cargo started there. A publisher who has that file
  # packed with that cargo, however old. It is read as text, and only a plain release number
  # is passed on (1.81 for 1.81 or 1.81.0): rebuild-cargo.mjs then packs with that cargo first.
  d="${DIR:-.}"; case "$at" in ""|"?") ;; *) d="$at";; esac
  while :; do
    for f in "/work/src/$d/rust-toolchain" "/work/src/$d/rust-toolchain.toml"; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      pin=$(head -c 65536 "$f" | tr -d '\r' | sed -n -E \
        -e "s/^[[:space:]]*channel[[:space:]]*=[[:space:]]*[\"']1\.([0-9]{1,3})(\.[0-9]{1,3})?[\"'][[:space:]]*(#.*)?\$/1.\1/p" \
        -e "s/^[[:space:]]*1\.([0-9]{1,3})(\.[0-9]{1,3})?[[:space:]]*\$/1.\1/p" | head -n 1)
      if [ -n "$pin" ]; then echo "== toolchain file: $pin"; else echo "== toolchain file names no release"; fi
      break 2
    done
    [ "$d" = "." ] && break
    d=$(dirname "$d")
  done
  ;;
package)
  T=/work/dr
  [ -d "$T" ] && [ ! -L "$T" ] || { echo "Error: the clone step left no directory to work in"; exit 3; }
  rm -rf "$T/cargo" "$T/target" # of a try with another cargo; the registry index it read (cargo-home) is kept
  mkdir -p "$T/cargo" "$T/cargo-home" "$T/target" "$T/empty"
  cd "$T/empty"
  # The cargo of that release, from the release manifest: its address and hash.
  manifest="https://static.rust-lang.org/dist/channel-rust-$CARGOV.toml"
  curl -fsS --retry 2 --max-time 120 "$manifest" -o "$T/channel.toml" || { echo "Error: no release manifest for Rust $CARGOV"; exit 3; }
  set -- $(awk '
    /^\[pkg\.cargo\.target\.x86_64-unknown-linux-gnu\]/ { on = 1; next }
    /^\[/ { on = 0 }
    on && $1 ~ /^(xz_)?(url|hash)$/ { gsub(/"/, "", $3); v[$1] = $3 }
    END { if (v["xz_url"] != "") print v["xz_url"], v["xz_hash"]; else print v["url"], v["hash"] }' "$T/channel.toml")
  url="${1:-}"; hash="${2:-}"
  case "$url" in https://static.rust-lang.org/dist/*) ;; *) echo "Error: the release manifest of Rust $CARGOV names no cargo for this machine"; exit 3;; esac
  curl -fsS --retry 2 --max-time 300 "$url" -o "$T/cargo.tar"
  echo "$hash  $T/cargo.tar" | sha256sum -c --quiet || { echo "Error: the cargo download does not have the hash of the release manifest"; exit 3; }
  tar -xf "$T/cargo.tar" -C "$T/cargo" --strip-components=1
  CARGO="$T/cargo/cargo/bin/cargo"
  export CARGO_HOME="$T/cargo-home" CARGO_TARGET_DIR="$T/target" CARGO_REGISTRIES_CRATES_IO_PROTOCOL=sparse
  echo "== $("$CARGO" --version)"
  # Newer cargo asks the compiler for its version when it chooses dependency versions for
  # Cargo.lock (resolver 3). It gets that answer and no other: there is no compiler here.
  mkdir -p "$T/bin"
  release=$("$CARGO" --version | sed -n 's/^cargo \([0-9][0-9.]*\).*/\1/p')
  printf '%s\n' '#!/bin/sh' \
    '[ "$*" = "-vV" ] || { echo "no compiler here: rustc $*" >&2; exit 1; }' \
    "printf 'rustc %s\\nbinary: rustc\\ncommit-hash: unknown\\ncommit-date: unknown\\nhost: x86_64-unknown-linux-gnu\\nrelease: %s\\nLLVM version: 0.0\\n' '$release' '$release'" > "$T/bin/rustc"
  chmod +x "$T/bin/rustc"
  export RUSTC="$T/bin/rustc"
  # Without --allow-dirty: with it, older cargo leaves out .cargo_vcs_info.json. Only when cargo
  # then finds the checkout changed (a file git rewrites on checkout) is it packed as it is.
  # Only this crate: at the root of a workspace cargo would pack the other default members too.
  # (Cargo of before 2020 has no --package for this command, and packs the manifest's own crate.)
  only=""; if "$CARGO" package --help 2>/dev/null | grep -q -e '--package'; then only="--package $NAME"; fi
  pack() { "$CARGO" package --no-verify "$@" $only --manifest-path "/work/src/${DIR:-.}/Cargo.toml"; }
  if ! pack > "$T/package.log" 2>&1; then
    cat "$T/package.log"
    grep -q -e '--allow-dirty' "$T/package.log" || exit 1
    echo "== cargo finds the checkout changed, packing it as it is"
    pack --allow-dirty
  else cat "$T/package.log"; fi
  echo "== packed $NAME-$VERSION.crate"
  cp "$T/target/package/$NAME-$VERSION.crate" /out/
  # A published crate without .cargo_vcs_info.json was packed where cargo saw no git repository,
  # and then cargo also leaves out the files whose names start with a dot. Packed that way too
  # (rebuild-cargo.mjs judges the closer one). It never fails the step: the first crate stands.
  if [ "${NOGIT:-}" = 1 ] && [ -d /work/src/.git ]; then
    echo "== packing once more outside git"
    mv /work/src/.git "$T/git-away"
    rm -rf "$T/target"
    if pack 2>&1 | tail -n 5; then cp "$T/target/package/$NAME-$VERSION.crate" "/out/$NAME-$VERSION.nogit.crate" 2>/dev/null && echo "== packed outside git"; fi
    mv "$T/git-away" /work/src/.git
  fi
  ;;
*) echo "unknown phase $PHASE"; exit 2;;
esac
