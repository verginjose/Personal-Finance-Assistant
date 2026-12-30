# A1 reconciliation

The [three Argo CD applications](../../../argocd/a1) track `master`. Each targets its own Kustomize directory under `k8s/a1`. Enroll the registry first, then data and applications when their [cutover prerequisites](../../../k8s/a1/README.md#cutover-gates) are met.

`varavu status` lists enrolled applications. `Synced` describes configuration agreement. Check `varavu ps`, logs, authenticated HTTP requests and monitoring separately. Do not apply the retired Fedora root application to A1.
