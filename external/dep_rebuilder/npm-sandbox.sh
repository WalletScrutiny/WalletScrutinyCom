#!/bin/bash
# Runs inside the sandbox containers (rebuild.mjs) as an unprivileged user.
# Three phases, each its own container, and a fourth when the result is not the published package:
#   clone    network; git only, no repository code runs. Source into /work/src.
#   install  network; dependencies from the repository's lockfile with
#            --ignore-scripts, so no package's lifecycle script runs while the
#            network is open. The repository's own configuration files can
#            also name code for the package manager to run (see "no_repo_code"
#            below); the known ways are switched off.
#   build    NO network. The package's own scripts (prepare, prepublishOnly,
#            build) run here, then npm pack into /out. Whatever a library does
#            at this point, it cannot reach out or fetch a second stage.
#   after-build  NO network. What publishers run before `npm publish` and npm
#            does not: a workspace root's build, `npm run build`, clean-publish.
#            Then npm pack again, and once more the way pnpm and lerna pack when
#            they publish (pack_as_published). Also when the first package is the published
#            one but its build script has not run: built files in git are only
#            reproduced when the build makes them again.
# Inputs: REPO, REF, NAME (the package), VERSION, DIR (its directory in the repo), NPMV (publisher's npm).
# after-build also MUST_BUILD=1: the package's own build script has to finish (rebuild.mjs).
set -eu
export HOME=/work/home GIT_TERMINAL_PROMPT=0 npm_config_cache=/work/npm-cache npm_config_prefix=/work/npm-global
export npm_config_fund=false npm_config_update_notifier=false npm_config_audit=false CI=true
export PATH="/work/npm-global/bin:$PATH"
# no_repo_code: files a repository can commit that make the package manager run
# the repository's code, which must not happen while the network is open.
#   .yarnrc / .yarnrc.yml  yarn-path: yarn hands over to that script   -> YARN_IGNORE_PATH
#   .npmrc git=            the program npm calls for git dependencies -> npm_config_git
#   .npmrc onload-script=  a module npm 6 and older load at start     -> npm_config_onload_script
#   .pnpmfile.cjs          hooks pnpm loads on install                 -> --ignore-pnpmfile
#   a git dependency       npm clones it and runs its prepare script,
#                          whatever --ignore-scripts says                -> not installed (manifest-check.js)
# Yarn 3 and newer (yarn_install below):
#   package.json scripts   of the repository and its workspace members run on install,
#                          also with enableScripts=false                 -> --mode=skip-build
#   .yarnrc.yml            plugins: files yarn loads at start; enableConstraintsChecks:
#                          yarn.config.cjs runs after the install        -> only known settings are kept (manifest-check.js)
#   yarn.lock              a git repository is cloned and packed with its scripts,
#                          an exec: dependency is a script that runs     -> not installed (manifest-check.js)
# The environment outranks the repository's .npmrc. npm itself is asked for its
# version and updated from /work, where there is no .npmrc of the repository.
export YARN_IGNORE_PATH=1 npm_config_git=git
npm_version() { (cd /work && npm -v); }
# npm 6 or older: the publisher's, or the image's up to Node 14 (newer ones warn about the unknown setting)
case "${NPMV:-}:$(node -p 'process.versions.node')" in [0-6].*|*:[0-9].*|*:1[0-4].*) export npm_config_onload_script=false;; esac
mkdir -p "$HOME"
PKG="/work/src/${DIR:-.}"
# The repository's manifests are read by manifest-check.js (sandbox.mjs puts its text here).
manifest() { node -e '__MANIFEST_CHECK__' "$@"; }
has_build_scripts() { manifest scripts "$PKG"; }

# npm before 7 has no --pack-destination: pack here, then move the newest
# tarball. A publisher's npm too old for this Node packs nothing; then the
# image's own npm packs, and the log says so.
pack_to() {
  touch /work/pack-start
  npm pack --offline 2>&1 | tail -n 5
  tgz=$(find . -maxdepth 1 -name '*.tgz' -newer /work/pack-start | head -n 1)
  if [ -z "$tgz" ] && [ -d /work/npm-global/bin ]; then
    export PATH="${PATH#/work/npm-global/bin:}"
    echo "== npm $NPMV packed nothing, packing with the image's npm $(npm -v)"
    npm pack --offline 2>&1 | tail -n 5
    tgz=$(find . -maxdepth 1 -name '*.tgz' -newer /work/pack-start | head -n 1)
  fi
  echo "== packed $tgz"
  mv "$tgz" "$1"
}

# pnpm 10 writes lockfile version 9 as pnpm 9 does, but keeps the repository's settings
# (patchedDependencies, overrides) in pnpm-workspace.yaml, where pnpm 9 does not read them:
# pnpm 9 then refuses the lockfile. Only when the version was guessed from the lockfile, and
# only on that refusal, pnpm 10 installs.
pnpm_install() {
  echo "== pnpm@$PNPMV install --ignore-scripts"
  (cd /work && npm install -g --ignore-scripts "pnpm@$PNPMV" >/dev/null 2>&1)
  if [ "$PNPM_GUESSED" != 9 ]; then pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile; return; fi
  pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile 2>&1 | tee /work/pnpm-install.log; rc=${PIPESTATUS[0]}
  if [ "$rc" = 0 ]; then return; fi
  grep -q ERR_PNPM_LOCKFILE_CONFIG_MISMATCH /work/pnpm-install.log || exit "$rc"
  PNPMV=10
  echo "== pnpm@$PNPMV install --ignore-scripts (pnpm 9 does not read this lockfile's settings)"
  (cd /work && npm install -g --ignore-scripts "pnpm@$PNPMV" >/dev/null 2>&1)
  pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
}

# The licence files of a directory, as lerna and pnpm look for them: LICENSE or LICENCE in any
# case, with or without an extension. Regular files only, never a link.
licences() { find "$1" -maxdepth 1 -type f -iname 'licen[sc]e*' | sed 's|.*/||' | grep -i -E '^licen[sc]e(\.[^/]*)?$' | sort; }

# The package once more, packed the way the publisher's tool does when that is not npm's way.
# rebuild.mjs compares these too and judges the one that is closest to the published package.
#   lerna  adds the root's licence file to a member without one, then packs with npm   -> /out/with-licence.tgz
#   pnpm   writes the real versions in place of workspace: and catalog: references, leaves out
#          packageManager and the publish hooks, and adds the root's licence file itself   -> /out/as-pnpm.tgz
# Called as "pack_as_published || ...": it never fails the step, what was packed before stands.
pack_as_published() {
  if [ "${workspace:-}" = 1 ] && [ -z "$(find . -maxdepth 1 -iname 'licen[sc]e*' | sed 's|.*/||' | grep -i -E '^licen[sc]e(\.[^/]*)?$' | head -n 1)" ] && [ -n "$(licences /work/src)" ]; then
    added=$(licences /work/src)
    echo "== packing with the root's licence file too: $(echo "$added" | tr '\n' ' ')"
    echo "$added" | while IFS= read -r l; do cp "/work/src/$l" "./$l"; done
    touch /work/pack-start
    timeout 600 npm pack --offline 2>&1 | tail -n 5
    keep_packed /out/with-licence.tgz
    echo "$added" | while IFS= read -r l; do rm -f "./$l"; done
  fi
  if [ -f /work/src/pnpm-lock.yaml ] && command -v pnpm >/dev/null 2>&1; then
    echo "== packing with pnpm $(pnpm -v) too"
    touch /work/pack-start
    timeout 600 pnpm pack 2>&1 | tail -n 5
    keep_packed /out/as-pnpm.tgz
  fi
  return 0
}
keep_packed() {
  tgz=$(find . -maxdepth 1 -type f -name '*.tgz' -newer /work/pack-start | head -n 1)
  if [ -n "$tgz" ]; then mv "$tgz" "$1" && echo "== packed $tgz as $1"; else echo "== nothing packed that way"; fi
}

# Yarn 3 and newer, in the version the repository names; Yarn 1 cannot install from their
# lockfile. For the install the repository's .yarnrc.yml is replaced by the settings
# manifest-check.js keeps, read with a YAML parser, not by pattern. It is put back after:
# the build step, which has no network, runs with the repository's own.
yarn_install() {
  echo "== yarn@$YARNV install --immutable --mode=skip-build"
  (cd /work && npm install -g --ignore-scripts "@yarnpkg/cli-dist@$YARNV" js-yaml@4.1.1 >/dev/null 2>&1) || { echo "Error: could not install yarn $YARNV"; exit 1; }
  rm -f /work/yarnrc.repository
  if [ -e .yarnrc.yml ] || [ -L .yarnrc.yml ]; then
    if ! manifest yarnrc .yarnrc.yml /work/npm-global/lib/node_modules/js-yaml > /work/yarnrc.install 2> /work/yarnrc.left; then
      echo "Error: .yarnrc.yml cannot be read: $(grep -m 1 -E '^[A-Za-z]*(Error|Exception)' /work/yarnrc.left | cut -c 1-200)"; exit 3
    fi
    if [ -s /work/yarnrc.left ]; then echo "== .yarnrc.yml settings left out for the install: $(cat /work/yarnrc.left)"; fi
    cp .yarnrc.yml /work/yarnrc.repository
    cp /work/yarnrc.install .yarnrc.yml
  fi
  code=0
  YARN_ENABLE_SCRIPTS=false YARN_ENABLE_TELEMETRY=0 yarn install --immutable --mode=skip-build || code=$?
  # put back also after a failed install: nothing later may depend on the install having worked
  if [ -f /work/yarnrc.repository ]; then cp /work/yarnrc.repository .yarnrc.yml; fi
  return "$code"
}

# 1 when the package.json of the current directory has that script
has_script() { node -e 'process.exit(typeof ((require("./package.json").scripts||{})[process.argv[1]]) === "string" ? 0 : 1)' "$1" 2>/dev/null; }

# semantic-release and its kind: the repository says 0.0.0-development, and the
# release tool writes the version into package.json just before it publishes.
# Only such a placeholder is replaced, never a real version that differs.
set_release_version() {
  have=$(node -p 'require("./package.json").version||""')
  [ "$have" = "$VERSION" ] && return 0
  case "$have" in
  0.0.0*|""|*semantic*)
    echo "== version $have -> $VERSION (the release tool writes it at publish)"
    node -e 'const fs=require("fs"),t=fs.readFileSync("package.json","utf8"),j=JSON.parse(t);j.version=process.argv[1];const ind=(/\n([ \t]+)"/.exec(t)||[,"  "])[1];fs.writeFileSync("package.json",JSON.stringify(j,null,ind)+(t.endsWith("\n")?"\n":""))' "$VERSION";;
  esac
}
case "${PHASE:?}" in
clone)
  echo "== source $REPO $REF ${DIR:-.}"
  git clone --quiet --filter=blob:none --no-checkout "$REPO" /work/src
  cd /work/src && git -c advice.detachedHead=false checkout --quiet "$REF"
  git log -1 --format='commit %H %cI'
  # Said here, before any code of the repository has run: rebuild.mjs takes these from this step only.
  # The package is looked up by name when it is not where the registry says: the registry's
  # directory is optional, and without it the root of a monorepo, another package, would be packed.
  at=$(manifest locate /work/src "$PKG" "$NAME")
  if [ -n "$at" ]; then echo "== package directory: $at"; [ "$at" = "?" ] || PKG="/work/src/$at"; fi
  if [ "$(manifest workspace /work/src "$PKG")" = 1 ]; then echo "== workspace member: the repository's root build is tried first"; fi
  # npm does not run such a script when it packs: rebuild.mjs has it run before the version can count as reproduced
  if [ "$(manifest unhooked-build "$PKG")" = 1 ]; then echo "== build script: no publish hook runs it"; fi
  ;;
install)
  cd /work
  if [ -n "$NPMV" ] && [ "$NPMV" != "$(npm_version)" ]; then echo "== npm $NPMV"; npm install -g --ignore-scripts "npm@$NPMV" 2>&1 | tail -n 3 || echo "could not install npm $NPMV, staying on $(npm_version)"; fi
  echo "== node $(node -v) npm $(npm_version)"
  cd /work/src
  # Installed also without a publish hook: a "build" script (after-build), clean-publish, or a workspace whose root builds
  if [ "$(has_build_scripts)" = 1 ] || (cd "$PKG" && has_script build) || grep -q '"clean-publish"' "$PKG/package.json" package.json 2>/dev/null || [ "$(manifest workspace /work/src "$PKG")" = 1 ]; then
    other=$(manifest sources /work/src "$PKG")
    if [ -n "$other" ]; then echo "Error: a dependency that is not from a registry, which npm may build with the network open ($other)"; exit 3; fi
    # Without a lockfile, the dependencies as the registry had them when this version was published:
    # today's would be newer than the publisher's. Asked from /work, away from the repository's .npmrc.
    BEFORE=$(cd /work && npm view "$NAME@$VERSION" time --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const t=JSON.parse(s)[process.argv[1]]||"";process.stdout.write(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(t)?t:"")}catch(e){}})' "$VERSION" || true)
    # The pnpm the repository names (packageManager), else the one that writes its lockfile's version
    PNPMV=$(node -p 'const m=/^pnpm@(\d+\.\d+\.\d+)(\+|$)/.exec(require("/work/src/package.json").packageManager||"");m?m[1]:""' 2>/dev/null || true)
    PNPM_GUESSED=
    if [ -z "$PNPMV" ] && [ -f pnpm-lock.yaml ]; then
      case "$(sed -n 's/^lockfileVersion: *.\{0,1\}\([0-9.]*\).*/\1/p' pnpm-lock.yaml | head -1)" in 9*) PNPMV=9;; 6*) PNPMV=8;; 5.4*|5.3*) PNPMV=7;; *) PNPMV=6;; esac
      PNPM_GUESSED=$PNPMV
    fi
    if [ -f pnpm-lock.yaml ]; then pnpm_install
    elif [ -f yarn.lock ] && YARNV=$(manifest yarn /work/src) && [ -n "$YARNV" ]; then yarn_install
    elif [ -f yarn.lock ]; then echo "== yarn install --ignore-scripts"; (cd /work && npm install -g --ignore-scripts yarn@1 >/dev/null 2>&1); yarn install --frozen-lockfile --ignore-scripts
    elif [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then echo "== npm ci --ignore-scripts"; npm ci --ignore-scripts || npm install --ignore-scripts
    else echo "== npm install --ignore-scripts (no lockfile) --before=${BEFORE:-unknown}"; npm install --ignore-scripts ${BEFORE:+--before="$BEFORE"} || npm install --ignore-scripts; fi
    cd "$PKG"
    if [ "$PKG" != "/work/src/." ] && [ ! -d node_modules ] && [ -f package-lock.json ]; then npm ci --ignore-scripts || npm install --ignore-scripts; fi
  else
    echo "== no build scripts: nothing to install"
  fi
  ;;
build)
  echo "== node $(node -v) npm $(npm -v) (offline)"
  cd "$PKG"
  if [ "$(has_build_scripts)" = 1 ]; then
    # prepublishOnly often runs tests or lint, which fail offline: then at least the build it would have run
    # (/out/build-failed: what is packed then was not built here, rebuild.mjs)
    npm run --if-present prepublishOnly || { echo "== prepublishOnly failed, running build"; npm run --if-present build || { echo "== build failed too, packing anyway"; touch /out/build-failed; }; }
  else
    echo "== no build scripts: packing the source as it is"
  fi
  set_release_version
  pack_to /out/
  ;;
after-build)
  # Only when what the build step packed is not the published package (rebuild.mjs).
  # What publishers run by hand or in CI before `npm publish`, which npm never runs by itself:
  #   a "build" script (again when a hook already ran it: it may have failed there),
  #   clean-publish, which packs a copy of the package without its dev fields and files.
  # A workspace member often needs its siblings built first: the root's build (or prepare). Here and
  # not in the build step: in a repository that commits its built files, a root build can also
  # change what was right in git, and then the first comparison stands.
  workspace=$(manifest workspace /work/src "$PKG")
  if [ "$workspace" = 1 ]; then
    cd /work/src
    run="npm run"; [ -f yarn.lock ] && run="yarn run"; [ -f pnpm-lock.yaml ] && run="pnpm run"
    for s in build prepare; do
      if has_script "$s"; then echo "== workspace root: $run $s"; $run "$s" || echo "== root $s failed"; break; fi
    done
  fi
  cd "$PKG"
  cleaner=""
  for c in node_modules/.bin/clean-publish /work/src/node_modules/.bin/clean-publish; do [ -x "$c" ] && { cleaner="$c"; break; }; done
  if ! has_script build && [ -z "$cleaner" ] && [ "$workspace" != 1 ]; then
    echo "== no build script, no clean-publish, no workspace"
    pack_as_published || echo "== packing as published failed"
    exit 0
  fi
  if has_script build; then
    echo "== npm run build"
    if ! npm run build > /work/after-build.log 2>&1; then
      cat /work/after-build.log
      # webpack 4 and other old hashing code on Node 17 and later
      # (in a workspace the root's build may have made what the member's own build needs a sibling for)
      if grep -q ERR_OSSL_EVP_UNSUPPORTED /work/after-build.log; then echo "== again with --openssl-legacy-provider"; NODE_OPTIONS=--openssl-legacy-provider npm run build
      elif [ "$workspace" = 1 ] && [ -z "${MUST_BUILD:-}" ]; then echo "== member build failed, packing what the root build made"
      else exit 1; fi
    else cat /work/after-build.log; fi
  fi
  if [ -n "$cleaner" ]; then echo "== clean-publish --without-publish"; rm -rf /work/clean-publish; "$cleaner" --without-publish --temp-dir /work/clean-publish; cd /work/clean-publish; fi
  set_release_version
  pack_to /out/after-build.tgz
  pack_as_published || echo "== packing as published failed"
  ;;
*) echo "unknown phase $PHASE"; exit 2;;
esac
