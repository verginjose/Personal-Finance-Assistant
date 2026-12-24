#!/usr/bin/env bash
# Seed the synthetic-receipts PVC from requests/large-receipt-image-dataset-SRD
# (or a custom directory passed as $1) using a temporary baseline-compliant pod.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
SRC="${1:-${REPO_ROOT}/requests/large-receipt-image-dataset-SRD}"
NS="${NS:-pfa}"
PVC="${PVC:-synthetic-receipts}"
POD="${POD:-synthetic-receipts-seed}"

if [[ ! -d "$SRC" ]]; then
  echo "Source directory not found: $SRC" >&2
  exit 1
fi

mapfile -t IMAGES < <(find "$SRC" -maxdepth 1 -type f \( -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' -o -iname '*.webp' \) -printf '%f\n' | sort)
if [[ ${#IMAGES[@]} -eq 0 ]]; then
  echo "No receipt images (.jpg, .jpeg, .png, .webp) found in $SRC" >&2
  exit 1
fi

kubectl -n "$NS" get pvc "$PVC" >/dev/null

IMAGE="$(awk '/image: docker\.io\/library\/python:3\.13-alpine@sha256:/{print $2; exit}' "${REPO_ROOT}/k8s/apps/cluster-test.yaml")"
if [[ -z "$IMAGE" ]]; then
  echo "Could not resolve pinned python image from k8s/apps/cluster-test.yaml" >&2
  exit 1
fi

cleanup() {
  kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true

cat <<EOF | kubectl -n "$NS" apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata:
  name: ${POD}
  namespace: ${NS}
  labels:
    app: synthetic-receipts-seed
    sidecar.istio.io/inject: "false"
spec:
  automountServiceAccountToken: false
  enableServiceLinks: false
  restartPolicy: Never
  securityContext:
    seccompProfile: {type: RuntimeDefault}
  containers:
    - name: seed
      image: ${IMAGE}
      imagePullPolicy: IfNotPresent
      command: ["sh", "-c", "sleep 300"]
      securityContext:
        allowPrivilegeEscalation: false
        capabilities: {drop: ["ALL"]}
      volumeMounts:
        - {name: receipts, mountPath: /receipts}
  volumes:
    - name: receipts
      persistentVolumeClaim: {claimName: ${PVC}}
EOF

kubectl -n "$NS" wait --for=condition=Ready "pod/${POD}" --timeout=120s >/dev/null

tar -C "$SRC" -cf - -- "${IMAGES[@]}" | kubectl -n "$NS" exec -i "$POD" -- sh -eu -c '
  rm -rf /receipts/*
  tar -C /receipts -xf -
  chmod 0755 /receipts
  chmod 0644 /receipts/*
'

EXPECTED_COUNT="${#IMAGES[@]}"
ACTUAL_COUNT="$(kubectl -n "$NS" exec "$POD" -- sh -eu -c 'ls -1 /receipts | wc -l' | tr -d '[:space:]')"
if [[ "$ACTUAL_COUNT" != "$EXPECTED_COUNT" ]]; then
  echo "Seed count mismatch: expected ${EXPECTED_COUNT}, found ${ACTUAL_COUNT}" >&2
  exit 1
fi

echo "Seeded ${ACTUAL_COUNT} receipt images into pvc/${PVC} (${NS})."
