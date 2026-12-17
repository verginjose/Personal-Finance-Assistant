#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
set -euo pipefail
docker pull "$CANDIDATE_IMAGE"
docker run --rm --pull=always --entrypoint /bin/bash "$CANDIDATE_IMAGE" -euc '
  test -x /home/runner/run.sh
  listener_version="$(/home/runner/bin/Runner.Listener --version 2>&1)"
  printf "%s\n" "$listener_version" | grep -q "Version:"
  command -v python3
  python3 --version
  for prefix in /home/runner/externals/node*; do
    [ -d "${prefix}" ] || continue
    case "${prefix}" in *_alpine*) continue ;; esac
    test -x "${prefix}/bin/node"
    "${prefix}/bin/node" --version
    "${prefix}/bin/node" -e "require(\"fs\"); require(\"child_process\")"
    test ! -e "${prefix}/lib/node_modules/npm"
    test ! -e "${prefix}/bin/npm"
    test ! -e "${prefix}/bin/npx"
  done
  for tool in bash curl openssl jq git python3 date; do
    command -v "$tool" >/dev/null
  done
  for tool in docker dockerd docker-init docker-proxy containerd containerd-shim containerd-shim-runc-v2 ctr runc; do
    ! command -v "$tool" >/dev/null 2>&1
  done
  test ! -e /usr/local/lib/docker/cli-plugins/docker-buildx
  test ! -e /usr/lib/docker/cli-plugins/docker-buildx
  test ! -e /usr/libexec/docker/cli-plugins/docker-buildx
  for package in packagekit polkitd systemd systemd-dev systemd-sysv software-properties-common; do
    if dpkg-query -W -f="\${db:Status-Abbrev}" "$package" 2>/dev/null | grep -q "^ii"; then
      echo "unused service package remains installed: $package" >&2
      exit 1
    fi
  done
'
