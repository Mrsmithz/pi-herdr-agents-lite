#!/usr/bin/env bash
set -euo pipefail
scratch=$(mktemp -d /tmp/lite-test.XXXXXXXX)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/pi"
unshare -Urn env -i PATH="$PATH" HOME="$scratch/home" SHELL=/bin/sh TERM=xterm-256color \
  XDG_RUNTIME_DIR="$scratch" HERDR_CONFIG_PATH="$scratch/config.toml" HERDR_SOCKET_PATH="$scratch/herdr.sock" \
  PI_CODING_AGENT_DIR="$scratch/pi" LITE_TEST_PACKAGE="${LITE_TEST_PACKAGE:-$PWD/src/extension.ts}" \
  node --test tests/herdr/pane.test.ts
