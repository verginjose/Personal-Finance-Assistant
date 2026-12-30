# A1 reconciliation

On the laptop, pfa-apps tracks [the local overlay](../../../k8s/local/apps). Replacing a local image under the same tag requires [pod recreation](../../../scripts/README.md#build-and-deploy-local-images).

The [three Argo CD applications](../../../argocd/a1) track `master`. Each targets its own Kustomize directory under `k8s/a1`. Enroll the registry first, then data and applications when their [cutover prerequisites](../../../k8s/a1/README.md#cutover-gates) are met.

`varavu status` lists enrolled applications. `Synced` describes configuration agreement. Check `varavu ps`, logs, authenticated HTTP requests and monitoring separately. Do not apply the retired Fedora root application to A1.
