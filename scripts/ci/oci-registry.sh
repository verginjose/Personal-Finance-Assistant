#!/usr/bin/env bash
# Bootstrap only the registry on a fresh OCI node. Existing K3s mirror settings must be preserved.
set -euo pipefail
cd "$(dirname "$0")/../.."
ip=$(python3 -c 'import runpy,sys;print(runpy.run_path("scripts/ci/oci.py")["address"](sys.argv[1]))' "${1:?OCI Tailscale IP required}")
remote=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -i "$HOME/.ssh/varavu-oci-dev" "ubuntu@$ip")
"${remote[@]}" 'test "$(hostname)" = varavu-a1 && sudo k3s kubectl get node varavu-a1 && sudo test ! -e /etc/rancher/k3s/registries.yaml'
openssl verify -CAfile .certs/ca.crt .certs/registry.crt
openssl verify -CAfile .certs/registry-client-ca.crt .certs/registry-client.crt
# Send only the client leaf and public CA to the node. Never transfer CA keys.
tar -cf - k8s/ci/setup-registry.sh .certs/{ca.crt,registry-client.crt,registry-client.key} |
  "${remote[@]}" 'sudo bash -ec '\''umask 077; stage=$(mktemp -d); trap "rm -rf -- $stage" EXIT; tar -xf - -C "$stage"; bash "$stage/k8s/ci/setup-registry.sh"'\'''
kube() { "${remote[@]}" sudo k3s kubectl "$@"; }
kube wait node/varavu-a1 --for=condition=Ready --timeout=120s
kube apply -f - < k8s/00-namespace.yaml
kubectl create secret generic ci-tls-registry -n pfa --dry-run=client -o json \
  --from-file=tls.crt=.certs/registry.crt --from-file=tls.key=.certs/registry.key \
  --from-file=client-ca.crt=.certs/registry-client-ca.crt --from-file=ca.crt=.certs/ca.crt |
  kube apply --server-side -f -
(cat k8s/oci/registry/registry.yaml; printf '\n---\n'; cat k8s/oci/registry/network-policies.yaml) | kube apply --dry-run=server -f -
(cat k8s/oci/registry/registry.yaml; printf '\n---\n'; cat k8s/oci/registry/network-policies.yaml) | kube apply -f -
kube -n pfa rollout status deployment/registry --timeout=180s
python3 -c 'import runpy,sys;runpy.run_path("scripts/varavu")["oci_registry"](sys.argv[1])' "$ip"
