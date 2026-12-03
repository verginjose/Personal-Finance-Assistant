#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
image="${RUNNER_CANDIDATE_IMAGE:-pfa-ci-runner:candidate}"

command -v docker >/dev/null || { echo 'docker is required' >&2; exit 2; }
command -v trivy >/dev/null || { echo 'trivy is required' >&2; exit 2; }

docker build --pull --platform linux/amd64 \
  --file "${root}/k8s/ci/runner-image/Dockerfile" \
  --tag "${image}" \
  "${root}/k8s/ci/runner-image"

docker run --rm --entrypoint /bin/bash "${image}" -euc '
  test -x /home/runner/run.sh
  for runtime in node20 node24; do
    prefix="/home/runner/externals/${runtime}"
    test -x "${prefix}/bin/node"
    "${prefix}/bin/node" -e "require(\"fs\"); require(\"child_process\")"
    test ! -e "${prefix}/lib/node_modules/npm"
    test ! -e "${prefix}/bin/npm"
    test ! -e "${prefix}/bin/npx"
  done
  command -v bash curl openssl jq
'

trivy image --scanners vuln --format table "${image}"
