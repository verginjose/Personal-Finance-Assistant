#!/usr/bin/env bash
set -euo pipefail
manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT
curl -fsSL https://github.com/argoproj/argo-rollouts/releases/download/v1.11.0/install.yaml -o "$manifest"
echo "8ba1b15e22b4d1a38b12893af295fa803a925ac456aac8dda97f7149fdddcffc  $manifest" | sha256sum -c -
kubectl create namespace argo-rollouts --dry-run=client -o yaml | kubectl apply -f -
kubectl -n argo-rollouts apply --server-side -f "$manifest"
kubectl wait --for=condition=Established crd/rollouts.argoproj.io --timeout=90s
kubectl -n argo-rollouts rollout status deployment/argo-rollouts --timeout=240s
