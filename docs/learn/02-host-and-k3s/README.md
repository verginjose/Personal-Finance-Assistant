# Host and K3s

[All sections](../README.md) · [Previous](../01-network/README.md) · [Next](../03-app/README.md)

A single ARM64 OCI A1 node runs K3s. The [registry](../../../k8s/oci/registry), [data](../../../k8s/oci/data) and [apps](../../../k8s/oci/apps) share its capacity. Local-path volumes depend on that node. Plan for disk growth and maintain independent backups. An Argo CD sync cannot restore database contents.

The [Fedora builder](../../../k8s/ci/README.md) pushes images over Tailscale using mutual TLS. It can stop between builds. The [rollout strategy](../../../argocd/rollouts/README.md) needs temporary room for replacement pods. Check scheduling events and disk pressure when a release stalls. See [bootstrap](../../../k8s/oci/README.md#bootstrap) for node settings.

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [CNI and Flannel](cni-and-flannel.md)
- [Containerd and pods](containerd-and-pods.md)
- [Fedora systemd](fedora-systemd.md)
- [GPU runtime on the former host](gpu-runtime.md)
- [K3s control plane](k3s-control-plane.md)
- [Linux storage and atomicity](linux-storage-and-atomicity.md)
- [Node ip and routing](node-ip-and-routing.md)
- [Probes and rollouts](probes-and-rollouts.md)
- [Scheduling and limits](scheduling-and-limits.md)
- [Volumes and storage](volumes-and-storage.md)
