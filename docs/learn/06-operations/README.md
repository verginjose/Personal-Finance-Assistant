# Operations

[All sections](../README.md) · [Previous](../05-async/README.md) · [Next](../07-observability/README.md)

1. [Prepare OCI](../../../k8s/oci/README.md) and provision [service credentials](../../../env/README.md).
2. [Render the manifests](../../../k8s/README.md) and review [Argo CD sources](../../../argocd/oci).
3. [Build and promote](../../../scripts/README.md#release) the intended `master` revision from Fedora.
4. [Verify rollout state](../../../argocd/rollouts/README.md#verification), [scrape targets](../../../observability/prometheus/README.md) and real public requests. Check receipt upload, download and OCR completion.
5. Release [web assets](../../../frontend/README.md), [Modal](../../../scripts/README.md#external-services) and [Android](../../../mobile/README.md) separately when those components change.

For recovery, separate application rollback from data recovery. Verify image availability and schema compatibility before reverting a promotion. Preserve the latest writable data and reconcile changes before redirecting traffic.

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Android release](android-release.md)
- [Argo CD sync](argocd-sync.md)
- [Build and registry](build-and-registry.md)
- [Capacity and NVMe](capacity-and-nvme.md)
- [Former dual-runtime CLI](dual-runtime-and-cli.md)
- [GitHub actions](github-actions.md)
- [Incident runbooks](incident-runbooks.md)
- [OCI Compose (historical)](oci-compose.md)
- [Parity and generators](parity-and-generators.md)
- [Secrets and rotation](secrets-and-rotation.md)
- [Start stop and recovery](start-stop-and-recovery.md)
- [Systemd creds and hardening](systemd-creds-and-hardening.md)
