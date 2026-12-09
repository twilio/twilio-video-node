#!/usr/bin/env bash
# Runs an npm build script in Ubuntu 24.04, so the addon's glibc and libstdc++
# floors match README.md whatever image the runner has. Expects `npm ci` and
# `npm run fetch-deps` to have run on the host, and reuses the host's Node.
#
# Usage: scripts/build-linux-addon.sh <npm script, e.g. build or package>
set -euo pipefail

SCRIPT="${1:?usage: build-linux-addon.sh <npm script>}"
IMAGE=ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
NODE_DIR="$(dirname "$(dirname "$(command -v node)")")"

docker run --rm \
  -v "$PWD":/w -w /w \
  -v "$NODE_DIR":"$NODE_DIR":ro \
  -e PATH="$NODE_DIR/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  -e DEBIAN_FRONTEND=noninteractive \
  -e SCRIPT="$SCRIPT" \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$IMAGE" bash -euo pipefail -c '
    apt-get update -qq
    # CMakeLists links the X11 libraries on Linux.
    apt-get install -y -qq --no-install-recommends \
      build-essential cmake \
      libx11-dev libxext-dev libxdamage-dev libxfixes-dev \
      libxcomposite-dev libxrandr-dev libxtst-dev
    # Returns ownership to the runner user even when the build fails.
    trap "chown -R \"\$HOST_UID:\$HOST_GID\" /w" EXIT
    npm run "$SCRIPT"
  '
