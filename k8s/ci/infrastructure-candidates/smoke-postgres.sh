#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
set -euo pipefail
docker pull "$CANDIDATE_IMAGE"
bash k8s/ci/postgres-image/smoke.sh "$CANDIDATE_IMAGE"
