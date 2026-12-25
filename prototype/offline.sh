#!/usr/bin/env bash
set -euo pipefail
root=$PWD
scratch=$(mktemp -d /tmp/lite.XXXXXXXX)
trap 'rm -rf "$scratch"' EXIT
scratch=$(cd "$scratch" && pwd -P)
revision=$(git rev-parse HEAD)
if [[ -n $(git status --porcelain) ]]; then revision+=-dirty; fi
mkdir -p "$scratch/home" "$scratch/pi" "$root/.run"
cp prototype/{fixture,child,supervision.test}.ts "$scratch/"
cd "$scratch"
case $(uname -s) in
  Linux)
    if /usr/bin/unshare -Urn true 2>/dev/null; then
      isolate=(/usr/bin/unshare -Urn)
    else
      isolate=(sudo -n /usr/bin/unshare --net --setgid="$(id -g)" --setuid="$(id -u)")
    fi ;;
  Darwin)
    # Herdr requires local Unix sockets, not internet access.
    isolate=(/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network* (remote ip "*:*"))(deny network-bind (local ip "*:*"))') ;;
  *) exit 1 ;;
esac
"${isolate[@]}" /usr/bin/env -i PATH="$PATH" HOME="$scratch/home" SHELL=/bin/sh TERM=xterm-256color LC_ALL=C \
  XDG_RUNTIME_DIR="$scratch" HERDR_CONFIG_PATH="$scratch/config.toml" HERDR_SOCKET_PATH="$scratch/herdr.sock" \
  PI_CODING_AGENT_DIR="$scratch/pi" OUTPUT="$root/.run" REVISION="$revision" \
  "$(command -v node)" --test --test-isolation=none supervision.test.ts
