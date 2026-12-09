#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
set -euo pipefail
docker pull "$CANDIDATE_IMAGE"
docker run --detach --rm --name registry-os-candidate \
  --publish 127.0.0.1:5005:5000 "$CANDIDATE_IMAGE"
trap 'docker stop registry-os-candidate >/dev/null 2>&1 || true' EXIT
for attempt in $(seq 1 30); do
  if curl --fail --silent http://127.0.0.1:5005/v2/ >/dev/null; then
    echo 'Registry /v2/ endpoint returned HTTP 200.'
    exit 0
  fi
  sleep 2
done
docker logs registry-os-candidate
exit 1
