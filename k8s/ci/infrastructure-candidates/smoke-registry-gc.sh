#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
set -euo pipefail
docker logout ghcr.io
docker pull "$CANDIDATE_IMAGE"
docker run --rm --pull=always --entrypoint /bin/sh "$CANDIDATE_IMAGE" -eu -c '
  version="$(kubectl version --client=true --output=json | jq -r .clientVersion.gitVersion)"
  echo "kubectl ${version}"
  minor="$(printf "%s" "$version" | cut -d. -f1-2)"
  case "$minor" in v1.36|v1.37) ;; *) echo "kubectl ${version} is outside the supported cluster skew" >&2; exit 1 ;; esac
  jq --version
  curl --version
  bash --version
  for tool in date seq grep awk sed sort head tail mktemp; do command -v "$tool" >/dev/null; done
  jq -n -e true
'
