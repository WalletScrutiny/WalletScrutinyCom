#!/usr/bin/env bash
# Example of a build script for an iOS verification: Gem Wallet (com.gemwallet.ios).
#
# Written from Gem's own instructions (ios/reproducible/README.md in pull
# request 2071 of gemwalletcom/wallet). v0.1.0 reproduced Gem 2.114.106 through
# ABS; v0.2.0 only adds the entitlements file and has not run on the Mac yet.
#
# Runs on the GitHub-hosted Mac, in an empty folder, with the Xcode of the
# store copy selected:
#   <script> --version <version> --build <build number> --output <folder>
# and must leave exactly one unsigned .app in <folder>, and next to it the
# entitlements file the app is signed with, as <app>.app.entitlements.
SCRIPT_VERSION="v0.2.0"
set -euo pipefail

version=""
output=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --build) shift 2 ;;
    --output) output="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done
[ -n "$version" ] && [ -n "$output" ] || { echo "usage: $0 --version <version> --build <build number> --output <folder>" >&2; exit 1; }

# Gem's build recipe (build.sh, store.xcconfig, rustc-wrapper.sh) is not in a
# release yet: it comes from this commit of the pull request. It builds the
# release's own tag, which is the version, never this commit's sources.
RECIPE_COMMIT="19c86194cb8ccb3a3c7ea7060cf2cb0bfe1ee5d3"

echo "=== Gem Wallet $version, build script $SCRIPT_VERSION ==="
brew install just xcbeautify

git clone https://github.com/gemwalletcom/wallet.git wallet
cd wallet
git fetch origin "$RECIPE_COMMIT"
git checkout --detach "$RECIPE_COMMIT"
git submodule update --init
git rev-parse --verify "refs/tags/$version^{commit}"

ios/reproducible/build.sh "$version"
cp -R ios/build/reproducible/Gem.app "$output/"
# The entitlements of the release's own tag (CODE_SIGN_ENTITLEMENTS of the Gem
# target), not of the recipe commit.
git show "refs/tags/$version:ios/Gem/Resources/Gem.entitlements" > "$output/Gem.app.entitlements"
