#!/usr/bin/env bash
set -euo pipefail
root=$PWD
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
scratch=$(cd "$scratch" && pwd -P)
revision=$(git rev-parse HEAD)
if [[ -n $(git status --porcelain) ]]; then revision+=-dirty; fi
mkdir -p "$scratch/home" "$scratch/pi" "$root/.run"
env -i PATH="$PATH" HOME="$scratch/home" git -c init.defaultBranch=main init -q "$scratch/repo"
cd "$scratch/repo"
case $(uname -s) in
  Linux)
    if /usr/bin/unshare -Urn true 2>/dev/null; then
      isolate=(/usr/bin/unshare -Urn)
    else
      # Hosted Ubuntu may restrict unprivileged user namespaces. Drop privileges before Node.
      isolate=(sudo -n /usr/bin/unshare --net --setgid="$(id -g)" --setuid="$(id -u)")
    fi ;;
  Darwin) isolate=(/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)') ;;
  *) echo 'No offline isolation available' >&2; exit 1 ;;
esac
"${isolate[@]}" /usr/bin/env -i PATH="$PATH" HOME="$scratch/home" PI_CODING_AGENT_DIR="$scratch/pi" \
  OUTPUT="$root/.run" REVISION="$revision" ISOLATION="${isolate[0]}" \
  "$(command -v node)" --test --test-isolation=none "$root/prototype/engine.test.ts"
