# The image Gradle and Maven builds run in (rebuild-gradle.mjs, GRADLE_IMAGE): the Temurin JDKs side by side,
# because a Gradle build can ask for another JDK than the one it runs on (toolchains), and Maven.
# Gradle itself is not in it: the tools step downloads the version the repository's wrapper names.
#   podman build -t localhost/dep-rebuilder-jdk:1 -f config/dep-rebuilder-jdk.Containerfile config
FROM docker.io/library/eclipse-temurin:8-jdk AS j8
FROM docker.io/library/eclipse-temurin:11-jdk AS j11
FROM docker.io/library/eclipse-temurin:17-jdk AS j17
FROM docker.io/library/eclipse-temurin:21-jdk AS j21
FROM docker.io/library/eclipse-temurin:25-jdk AS j25
FROM docker.io/library/maven:3-eclipse-temurin-17 AS maven
FROM docker.io/library/debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git unzip \
  && rm -rf /var/lib/apt/lists/*
COPY --from=j8 /opt/java/openjdk /opt/jdk8
COPY --from=j11 /opt/java/openjdk /opt/jdk11
COPY --from=j17 /opt/java/openjdk /opt/jdk17
COPY --from=j21 /opt/java/openjdk /opt/jdk21
COPY --from=j25 /opt/java/openjdk /opt/jdk25
COPY --from=maven /usr/share/maven /opt/maven
