# versionrunner build image for an Ember app. The build context is the app
# directory (or `git archive <ref>:<app dir>` on stdin); the partition runner
# arrives as a build arg, so the project needs no Dockerfile, script or target
# of its own. Targets:
#
#   build: the app built for tests; versionrunner runs the partitions in a
#          container of it (`docker run`), so they can be rerun without
#          rebuilding.
#   deps:  only the dependencies, for an app built on the host ("Build on this
#          Mac"): its sources and build are copied into the container instead.
ARG BASE_IMAGE=docker.com/node:20-alpine-dev
FROM ${BASE_IMAGE} AS deps
ENV CI=true

WORKDIR /code

# Dependencies before sources: this layer is reused while package-lock.json is
# unchanged. `.npmr[c]` copies .npmrc when the app has one and is a no-op
# otherwise.
COPY package.json package-lock.json .npmr[c] ./
RUN npm ci

FROM deps AS build

COPY . .

# Project-specific preparation (versionrunner.json "container.setup").
ARG SETUP
RUN if [ -n "$SETUP" ]; then sh -c "$SETUP"; fi

# scripts/run-tests.sh, base64-encoded.
ARG RUNNER_SCRIPT
RUN echo "$RUNNER_SCRIPT" | base64 -d > /usr/local/bin/versionrunner-tests && chmod +x /usr/local/bin/versionrunner-tests

# Instrumentation for coverage is decided at build time. Unchanged sources,
# setup, script and coverage reuse this layer: the build is then instant.
ARG COVERAGE
ENV COVERAGE=${COVERAGE}
RUN VERSIONRUNNER_STEP=build versionrunner-tests
