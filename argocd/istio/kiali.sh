#!/usr/bin/env bash
# Change Argo's desired replicas so self-healing respects the selection.
set -euo pipefail
case ${1:-} in
  on) replicas=1 ;;
  off) replicas=0 ;;
  *) echo "Usage: $0 on|off" >&2; exit 2 ;;
esac
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/k3s.yaml}"
app=$(kubectl -n argocd get application pfa-kiali --ignore-not-found -o name)
if [[ -z $app ]]; then
  if [[ $replicas == 0 ]]; then exit 0; fi
  kubectl apply -f "$(dirname "$0")/kiali.yaml"
fi
kubectl -n argocd patch application pfa-kiali --type=merge \
  -p "{\"spec\":{\"source\":{\"helm\":{\"valuesObject\":{\"deployment\":{\"replicas\":$replicas}}}}}}"
kubectl -n istio-system wait --for=create deployment/kiali --timeout=3m
kubectl -n istio-system wait --for=jsonpath='{.spec.replicas}'="$replicas" deployment/kiali --timeout=3m
kubectl -n istio-system rollout status deployment/kiali --timeout=3m
