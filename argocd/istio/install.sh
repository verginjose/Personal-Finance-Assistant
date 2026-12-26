#!/usr/bin/env bash
# Standalone applications are kept outside the auto-pruned root.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
kubectl apply -f namespace.yaml -f project.yaml
for component in base cni istiod; do
  kubectl apply -f "$component.yaml"
  kubectl -n argocd wait "application/pfa-istio-$component" \
    --for=jsonpath='{.status.sync.status}'=Synced --timeout=5m
  case "$component" in
    cni) kubectl -n istio-system rollout status daemonset/istio-cni-node --timeout=3m ;;
    istiod) kubectl -n istio-system rollout status deployment/istiod --timeout=3m ;;
  esac
done
