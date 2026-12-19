#!/bin/bash
# Runs inside the sandbox containers of a Gradle or Maven build (rebuild-gradle.mjs) as an unprivileged user.
# Three phases, each its own container:
#   clone  network; git only. The tag of the version, into /work/src, with its submodules. Then the build files
#          are read as text (gradle-prepare.py): which build, where it starts, which Gradle and which JDK.
#   tools  network; no code of the repository runs. The Gradle distribution the wrapper names, from
#          services.gradle.org, checked against the checksum the wrapper names or else the one Gradle publishes
#          next to it, unpacked to /work/dr/gradle-dist. The repository's wrapper jar is never started.
#   build  the internal network of this build only, without DNS: the one host it can reach is the proxy (gradle-proxy.js),
#          which lets through Maven repositories and nothing else (Maven Central it answers itself, from a cache,
#          under a certificate of its own that the build is told to trust: PROXY_CERT). A Gradle build has to run the repository's
#          build scripts to know what to download, so this is where the repository's code runs, with that
#          network. A fresh copy of the checkout each time (rebuild-gradle.mjs may build twice). What the build
#          made, every jar and aar, is copied to /out with a list; rebuild-gradle.mjs compares them.
#          With a recipe (README, "Recipes for Gradle") its commands run here instead of publishToMavenLocal, in the
#          same container and on the same network; `gradle` in them is the Gradle of the tools step with the
#          arguments every build here gets.
# Inputs: REPO, REF (tag or commit), NAME (group:artifact), HINT_JDK, HINT_WHY, MADE_BY, AT (a recipe's directory)
# (clone); GRADLE, GRADLE_SHA256 (tools); TOOL (gradle | maven), DIR, JDK, TASK, PROXY (host:port), PROXY_CERT, DUMMY_ENV,
# and of a recipe RECIPE_BUILD (its commands) and VERSION (build).
set -eu
export HOME=/work/home GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME"
T=/work/dr

case "${PHASE:?}" in
clone)
  echo "== source $REPO $REF"
  mkdir "$T" # what the later steps download and write: made here, so nothing of the repository can take its place
  git init --quiet /work/src
  cd /work/src
  git remote add origin "$REPO"
  if git fetch --quiet --depth 1 origin "refs/tags/$REF:refs/tags/$REF" 2>/dev/null; then
    git -c advice.detachedHead=false checkout --quiet "refs/tags/$REF"
  elif git fetch --quiet --depth 1 origin "$REF" 2>/dev/null; then
    git -c advice.detachedHead=false checkout --quiet FETCH_HEAD
  else
    # (a short commit, as JitPack versions are: every branch and tag, then the commit it names)
    git fetch --quiet --tags origin '+refs/heads/*:refs/remotes/origin/*'
    git -c advice.detachedHead=false checkout --quiet "$(git rev-parse --verify --quiet "$REF^{commit}")"
  fi
  if [ -f .gitmodules ]; then
    git submodule update --quiet --init --recursive --depth 1 > "$T/submodules.log" 2>&1 \
      || git submodule update --quiet --init --recursive > "$T/submodules.log" 2>&1 \
      || echo "== submodules could not be fetched"
  fi
  git log -1 --format='commit %H %cI'
  python3 -I -c '__GRADLE_PREPARE__' /work/src "${HINT_JDK:-0}" "${HINT_WHY:-}" "${MADE_BY:-}" "${AT:-}"
  ;;
tools)
  [ -d "$T" ] && [ ! -L "$T" ] || { echo "Error: the clone step left nothing to work with"; exit 3; }
  rm -rf "$T/gradle-dist" "$T/gradle.zip"
  mkdir -p "$T/empty"
  cd "$T/empty"
  url="https://services.gradle.org/distributions/gradle-$GRADLE-bin.zip"
  curl -fsSL --retry 2 --max-time 600 "$url" -o "$T/gradle.zip" || { echo "Error: Gradle $GRADLE could not be downloaded"; exit 3; }
  want="${GRADLE_SHA256:-}"
  if [ -z "$want" ]; then
    want="$(curl -fsSL --retry 2 --max-time 60 "$url.sha256" | tr -dc '0-9a-f' | head -c 64)" || true
  fi
  # (the wrapper may name the checksum of the -all distribution: that one is then fetched and checked instead)
  if ! echo "$want  $T/gradle.zip" | sha256sum -c --quiet 2>/dev/null; then
    curl -fsSL --retry 2 --max-time 900 "${url%-bin.zip}-all.zip" -o "$T/gradle.zip" && echo "$want  $T/gradle.zip" | sha256sum -c --quiet 2>/dev/null \
      || { echo "Error: the Gradle $GRADLE download does not have the expected checksum"; exit 3; }
  fi
  mkdir "$T/gradle-dist"
  unzip -q "$T/gradle.zip" -d "$T/gradle-dist"
  rm -f "$T/gradle.zip"
  echo "== gradle $GRADLE checked and unpacked"
  ;;
build)
  [ -d "$T" ] && [ ! -L "$T" ] || { echo "Error: the clone step left nothing to work with"; exit 3; }
  rm -rf /work/b "$T/m2" "$HOME/.m2" /out/*
  cp -a /work/src /work/b
  [ -d "/opt/jdk$JDK" ] || { echo "Error: no JDK $JDK in the image"; exit 3; }
  export JAVA_HOME="/opt/jdk$JDK" GRADLE_USER_HOME="$T/gradle-home" ANDROID_HOME="$T/sdk" ANDROID_SDK_ROOT="$T/sdk" ANDROID_USER_HOME="$HOME/.android"
  export PATH="$JAVA_HOME/bin:/opt/maven/bin:$PATH"
  host="${PROXY%:*}" port="${PROXY#*:}"
  # Every JVM the build starts (Gradle, its workers, the Kotlin daemon, the Android plugin's SDK download) goes through the proxy.
  export JAVA_TOOL_OPTIONS="-Dhttp.proxyHost=$host -Dhttp.proxyPort=$port -Dhttps.proxyHost=$host -Dhttps.proxyPort=$port -Dhttp.nonProxyHosts= -Duser.home=$HOME"
  export http_proxy="http://$PROXY" https_proxy="http://$PROXY" HTTP_PROXY="http://$PROXY" HTTPS_PROXY="http://$PROXY"
  if [ -n "${PROXY_CERT:-}" ]; then
    # The certificate under which the proxy answers for Maven Central: every JVM and curl trust it, next to the
    # certificate authorities they know. The trust store is the oldest JDK's (a format every newer one reads).
    rm -f "$T/proxy-cert.pem" "$T/cacerts" "$T/ca-bundle.pem"
    printf '%s\n' "$PROXY_CERT" > "$T/proxy-cert.pem"
    old=$(ls -d /opt/jdk* | sort -V | head -n 1)
    store="$old/lib/security/cacerts"; [ -f "$store" ] || store="$old/jre/lib/security/cacerts"
    cp "$store" "$T/cacerts" && chmod u+w "$T/cacerts" \
      && "$old/bin/keytool" -importcert -noprompt -keystore "$T/cacerts" -storepass changeit -alias dep-rebuilder-proxy -file "$T/proxy-cert.pem" > "$T/keytool.log" 2>&1 \
      || { echo "Error: the certificate of the proxy could not be added to the trust store"; exit 3; }
    export JAVA_TOOL_OPTIONS="$JAVA_TOOL_OPTIONS -Djavax.net.ssl.trustStore=$T/cacerts -Djavax.net.ssl.trustStorePassword=changeit"
    cat /etc/ssl/certs/ca-certificates.crt "$T/proxy-cert.pem" > "$T/ca-bundle.pem"
    export SSL_CERT_FILE="$T/ca-bundle.pem" CURL_CA_BUNDLE="$T/ca-bundle.pem"
  fi
  for n in ${DUMMY_ENV:-}; do export "$n=dummy"; done # build scripts that read publishing credentials fail on a missing one
  mkdir -p "$ANDROID_HOME/licenses"
  printf '\n24333f8a63b6825ea9c5514f83c2829b004d1fee\n8933bad161af4178b1185d1a37fbf41ea5269c55\nd56f5187479451eabf01fb78af6dfcb131a6481e' > "$ANDROID_HOME/licenses/android-sdk-license"
  JDKS=$(ls -d /opt/jdk* | paste -sd, -)
  echo "== jdk $JDK: $("$JAVA_HOME/bin/java" -version 2>&1 | grep -m1 -i version)"
  cd "/work/b/${DIR:-.}"
  set +e
  if [ "$TOOL" = maven ]; then
    printf '<settings><proxies><proxy><id>p</id><active>true</active><protocol>https</protocol><host>%s</host><port>%s</port></proxy></proxies></settings>\n' "$host" "$port" > "$T/settings.xml"
    mvn -B -s "$T/settings.xml" -Dmaven.repo.local="$T/m2" -DskipTests -Dgpg.skip -Dmaven.javadoc.skip=true -Dmaven.source.skip=true install 2>&1
  else
    [ -x "$T/gradle-dist/"*/bin/gradle ] || { echo "Error: the tools step left no Gradle"; exit 3; }
    # Never sign, never test, no documentation (Dokka and javadoc: memory, time, and links to hosts the proxy
    # refuses); publishing to the local Maven repository is all that is asked.
    cat > "$T/init.gradle" <<'EOF'
allprojects {
  tasks.configureEach { t ->
    if (t.name.startsWith('sign') && t.class.name.contains('Sign')) t.enabled = false
    if (t.name == 'test' || (t.name.endsWith('Test') && t.class.name.contains('Test'))) t.enabled = false
    if (t.name.startsWith('dokka') || t.name == 'javadoc' || (t.name.endsWith('Javadoc') && t.class.name.contains('Javadoc'))) t.enabled = false
  }
}
EOF
    if [ -n "${RECIPE_BUILD:-}" ]; then
      # The recipe's commands, in the directory the recipe names. What they are told: the artifact (GROUP, ARTIFACT,
      # VERSION) and the tag (REF). The JDKs of the image are /opt/jdk<N>: a recipe that needs another one than
      # the clone step chose sets JAVA_HOME. Each call of gradle says which Java ran it, and the last one is said again
      # after the build, for the result's toolchain.
      export T JDKS REF GROUP="${NAME%%:*}" ARTIFACT="${NAME#*:}" VERSION="${VERSION:-}"
      rm -f "$T/recipe-java"
      gradle() {
        "${JAVA_HOME:?}/bin/java" -version 2>&1 | grep -m1 -i version > "$T/recipe-java" || true
        echo "== recipe gradle on $(cat "$T/recipe-java")"
        PATH="$JAVA_HOME/bin:$PATH" "$T/gradle-dist/"*/bin/gradle --no-daemon --console=plain -I "$T/init.gradle" -Dmaven.repo.local="$T/m2" \
          -Porg.gradle.java.installations.paths="$JDKS" -Porg.gradle.java.installations.auto-download=false -Porg.gradle.java.installations.auto-detect=false "$@"
      }
      export -f gradle
      bash -eu -o pipefail -c "$RECIPE_BUILD" </dev/null 2>&1
    else
      "$T/gradle-dist/"*/bin/gradle --no-daemon --console=plain --continue -I "$T/init.gradle" -Dmaven.repo.local="$T/m2" \
        -Porg.gradle.java.installations.paths="$JDKS" -Porg.gradle.java.installations.auto-download=false -Porg.gradle.java.installations.auto-detect=false \
        ${TASK:-publishToMavenLocal} 2>&1
    fi
  fi
  rc=$?
  set -e
  echo "== build exit $rc"
  if [ -n "${RECIPE_BUILD:-}" ] && [ -f "$T/recipe-java" ] && [ ! -L "$T/recipe-java" ]; then echo "== recipe java $(head -c 200 "$T/recipe-java" | head -n 1)"; fi
  # What the build made: the local Maven repository it published to, and the output directories of each project.
  # (Maven's local repository also holds everything it downloaded: for Maven only its target directories.)
  i=0
  {
    if [ "$TOOL" = gradle ]; then find "$T/m2" "$HOME/.m2/repository" -type f \( -name '*.jar' -o -name '*.aar' \) 2>/dev/null; fi
    find /work/b -type f \( -path '*/build/libs/*.jar' -o -path '*/build/outputs/aar/*.aar' -o -path '*/target/*.jar' \) 2>/dev/null
  } | grep -v -E '(-sources|-javadoc|-tests|-test-fixtures)\.jar$' | head -n 400 | while IFS= read -r f; do
    i=$((i + 1))
    case "$f" in *.aar) e=aar;; *) e=jar;; esac
    cp "$f" "/out/$i.$e" && printf '%s\t%s\n' "$i.$e" "${f#/work/}" >> /out/list.txt
  done
  [ -f /out/list.txt ] || { echo "Error: the build left no jar or aar"; exit 1; }
  ;;
*) echo "unknown phase $PHASE"; exit 2;;
esac
