#!/usr/bin/env bash
set -euo pipefail
case $(uname -s) in
  Linux) isolate=(unshare -Urn) ;;
  Darwin) isolate=(/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network* (remote ip "*:*"))(deny network-bind (local ip "*:*"))') ;;
  *) echo 'Unsupported platform' >&2; exit 1 ;;
esac
scratch=$(mktemp -d /tmp/lite-test.XXXXXXXX)
scratch=$(cd "$scratch" && pwd -P)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/pi"
"${isolate[@]}" /usr/bin/env -i PATH="$PATH" HOME="$scratch/home" SHELL=/bin/sh TERM=xterm-256color \
  XDG_RUNTIME_DIR="$scratch" HERDR_CONFIG_PATH="$scratch/config.toml" HERDR_SOCKET_PATH="$scratch/herdr.sock" \
  PI_CODING_AGENT_DIR="$scratch/pi" LITE_TEST_PACKAGE="${LITE_TEST_PACKAGE:-$PWD/src/extension.ts}" \
  node --test tests/herdr/pane.test.ts
