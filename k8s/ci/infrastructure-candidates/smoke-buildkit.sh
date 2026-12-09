#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
set -euo pipefail
docker pull "$CANDIDATE_IMAGE"
container=buildkit-candidate-smoke
diagnostics() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "BuildKit smoke failed (exit ${status}); daemon state and logs:"
    docker inspect "$container" --format 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}' 2>&1 || true
    docker logs "$container" 2>&1 || true
  fi
  docker rm -f "$container" >/dev/null 2>&1 || true
  if [ -n "${original_userns_setting:-}" ]; then
    sudo sysctl -w "kernel.apparmor_restrict_unprivileged_userns=${original_userns_setting}" >/dev/null
  fi
  return "$status"
}
trap diagnostics EXIT
userns_sysctl=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
original_userns_setting=""
if [ -r "$userns_sysctl" ]; then
  original_userns_setting="$(cat "$userns_sysctl")"
  if [ "$original_userns_setting" = 1 ]; then
    # GitHub's Ubuntu runner enables this host AppArmor gate by
    # default, which blocks rootlesskit even in an unconfined test
    # container. This job is ephemeral; restore the original value
    # in the EXIT trap after the smoke test.
    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  fi
fi
mkdir -p "${RUNNER_TEMP}/buildkit-smoke"
cat > "${RUNNER_TEMP}/buildkit-smoke/Dockerfile" <<'DOCKERFILE'
FROM alpine:3.24
RUN echo rootless-buildkit-smoke-ok > /proof
DOCKERFILE
docker run -d --name "$container" \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -p 127.0.0.1:1234:1234 -e HOME=/home/user \
  -v "${RUNNER_TEMP}/buildkit-smoke:/context:ro" "$CANDIDATE_IMAGE" \
  --addr=tcp://0.0.0.0:1234 --oci-worker-no-process-sandbox \
  --oci-worker-snapshotter=native
ready=false
for attempt in $(seq 1 30); do
  if docker exec "$container" buildctl \
      --addr tcp://127.0.0.1:1234 debug workers; then ready=true; break; fi
  state="$(docker inspect "$container" --format '{{.State.Status}}' 2>/dev/null || true)"
  if [ "$state" != running ]; then
    echo "BuildKit daemon stopped before readiness (state=${state:-missing})."
    break
  fi
  sleep 2
done
if [ "$ready" != true ]; then
  echo "BuildKit did not become ready within 60 seconds." >&2
  exit 1
fi
docker exec "$container" buildctl \
  --addr tcp://127.0.0.1:1234 build --frontend dockerfile.v0 \
  --local context=/context --local dockerfile=/context \
  --output type=oci,dest=/tmp/buildkit-smoke.tar
docker stop "$container" >/dev/null
docker rm "$container" >/dev/null
