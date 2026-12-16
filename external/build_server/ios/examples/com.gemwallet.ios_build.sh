#!/usr/bin/env bash
# Example of a build script for an iOS verification: Gem Wallet (com.gemwallet.ios).
#
# Written from Gem's own instructions (ios/reproducible/README.md in
# gemwalletcom/wallet). v0.1.0 reproduced Gem 2.114.106 through ABS; v0.2.0
# added the entitlements file; v0.3.0 builds tags after 2.114.109 with Gem's
# newer recipe and rechecks the Style asset catalog (see the end of the script).
#
# Runs on the GitHub-hosted Mac, in an empty folder, with the Xcode of the
# store copy selected:
#   <script> --version <version> --build <build number> --output <folder>
# and must leave exactly one unsigned .app in <folder>, and next to it the
# entitlements file the app is signed with, as <app>.app.entitlements.
SCRIPT_VERSION="v0.3.0"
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

# Gem's build recipe (build.sh and the files it takes along) builds the
# release's own tag, which is the version, never the recipe commit's sources.
# Tags up to 2.114.109 predate the Rust path remap of ios/scripts and build with
# the recipe that reproduced 2.114.106; later tags need the recipe from main
# (gemwalletcom/wallet issue 2195).
if [ "$(printf '%s\n' "$version" 2.114.109 | sort -V | tail -n 1)" = 2.114.109 ]; then
  RECIPE_COMMIT="19c86194cb8ccb3a3c7ea7060cf2cb0bfe1ee5d3"
else
  RECIPE_COMMIT="a90bfffdeec18b96432d5e8607c24aaa31bddebe"
fi

echo "=== Gem Wallet $version, build script $SCRIPT_VERSION, recipe $RECIPE_COMMIT ==="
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

# The Style catalog holds the chain and token icons as SVGs, which the asset
# catalog compiler draws while the app builds. On a busy Mac it now and then
# gives the edge of one icon a colour from another, a different icon each time
# (6 of 12 GitHub-hosted builds in Gem's count, issue 2195). The store copy is
# not on this Mac, so the check is against the compiler itself: the same
# catalog of the tag, compiled again on its own while nothing else runs. Two
# compiles that agree on every image are taken as the clean one; one that
# agrees with the build keeps the build's catalog. A replacement only ever
# comes from compiling the tag's own catalog, so it cannot make a mismatch with
# the store copy look like a match. Anything else leaves the build's catalog
# as it is, and the comparison on the build server decides as before.
# A failure of the check itself leaves the build's catalog and is not a failed
# build: it runs as a script of its own, which stops at its first error.
cat > ../style-check.sh <<'CHECK'
set -euo pipefail
version="$1"
catalog="$2"
check="$(mktemp -d)"
if [ ! -f "$catalog" ]; then
  echo "Style catalog check: no $catalog, skipped"
  exit 0
fi
git archive "refs/tags/$version" ios/Packages/Style | tar -x -C "$check"
ios_major="$(sed -n 's/.*\.iOS(\.v\([0-9][0-9]*\)).*/\1/p' "$check/ios/Packages/Style/Package.swift" | head -n 1)"
[ -n "$ios_major" ] || ios_major=17

# The listing assetutil gives, without the time of the compile. With "loose",
# also without the digests and sizes of the stored images: two catalogs that
# agree then differ in pixels only, so the compile matches the build's flags.
listing() {
  xcrun assetutil --info "$1" | python3 -c '
import json, sys
loose = sys.argv[1] == "loose"
entries = json.load(sys.stdin)
for e in entries:
    e.pop("Timestamp", None)
    if loose:
        e.pop("SHA1Digest", None)
        e.pop("SizeOnDisk", None)
print("\n".join(sorted(json.dumps(e, sort_keys=True) for e in entries)))
' "$2"
}

listing "$catalog" strict > "$check/build.txt"
listing "$catalog" loose > "$check/build-loose.txt"
clean=""
for i in 1 2 3 4 5; do
  mkdir "$check/c$i"
  xcrun actool "$check/ios/Packages/Style/Sources/Resources/Assets.xcassets" \
    --compile "$check/c$i" --platform iphoneos --minimum-deployment-target "$ios_major.0" \
    --target-device iphone --target-device ipad \
    --output-partial-info-plist "$check/c$i/partial.plist" > "$check/c$i/actool.log"
  listing "$check/c$i/Assets.car" strict > "$check/c$i.txt"
  listing "$check/c$i/Assets.car" loose > "$check/c$i-loose.txt"
  if ! cmp -s "$check/c$i-loose.txt" "$check/build-loose.txt"; then
    echo "Style catalog check: compile $i differs from the build in more than pixels, so its flags are not the build's; the build's catalog is kept"
    diff "$check/build-loose.txt" "$check/c$i-loose.txt" | head -n 20 || true
    exit 0
  fi
  if cmp -s "$check/c$i.txt" "$check/build.txt"; then
    echo "Style catalog check: compile $i agrees with the build on every image; the build's catalog is kept"
    exit 0
  fi
  for j in $(seq 1 $((i - 1))); do
    if cmp -s "$check/c$i.txt" "$check/c$j.txt"; then
      clean="$i"
      break 2
    fi
  done
done
if [ -z "$clean" ]; then
  echo "Style catalog check: no two of 5 compiles agree; the build's catalog is kept"
  exit 0
fi
echo "Style catalog check: compiles $j and $clean agree, the build differs from them in these images:"
diff "$check/c$clean.txt" "$check/build.txt" | grep '^[<>]' | python3 -c '
import json, sys
for line in sys.stdin:
    e = json.loads(line[2:])
    print(line[0], e.get("RenditionName") or e.get("Name"), e.get("Scale", ""), e.get("SHA1Digest", ""))
' || true
cp "$check/c$clean/Assets.car" "$catalog.new" || { rm -f "$catalog.new"; exit 1; }
mv "$catalog.new" "$catalog"
echo "Style catalog check: the build's catalog is replaced by compile $clean"
CHECK
bash ../style-check.sh "$version" "$output/Gem.app/Style_Style.bundle/Assets.car" \
  || echo "Style catalog check: failed; the build's catalog is kept"
