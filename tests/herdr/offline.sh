#!/usr/bin/env bash
set -euo pipefail
case $(uname -s) in
  Linux)
    isolate=(unshare -Urn /usr/bin/env)
    if [[ ${GITHUB_ACTIONS:-} == true ]]; then
      # Ubuntu runners deny unprivileged uid maps. Drop privileges before running any project code.
      isolate=(sudo -n /usr/bin/unshare --net /usr/bin/setpriv --reuid="$(id -u)" --regid="$(id -g)" --init-groups /usr/bin/env)
    fi ;;
  # macOS 27 denies exec of /bin/ps inside sandbox-exec, including network-only profiles.
  Darwin) isolate=(/usr/bin/env) ;;
  *) echo 'Unsupported platform' >&2; exit 1 ;;
esac
scratch=$(mktemp -d /tmp/lite-test.XXXXXXXX)
scratch=$(cd "$scratch" && pwd -P)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/pi"
"${isolate[@]}" -i PI_OFFLINE=1 PATH="$PATH" HOME="$scratch/home" SHELL=/bin/sh TERM=xterm-256color \
  XDG_RUNTIME_DIR="$scratch" HERDR_CONFIG_PATH="$scratch/config.toml" HERDR_SOCKET_PATH="$scratch/herdr.sock" \
  PI_CODING_AGENT_DIR="$scratch/pi" LITE_TEST_PACKAGE="${LITE_TEST_PACKAGE:-$PWD/src/extension.ts}" \
  node --test tests/herdr/pane.test.ts
