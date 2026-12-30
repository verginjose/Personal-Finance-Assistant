[Understand Varavu](../README.md) / Operations

# Operate the OCI deployment

For laptop development, start with [local K3s builds and DNS recovery](../../../scripts/README.md#local-k3s). The steps below cover OCI A1.

1. [Bootstrap the A1 node and verify data](../../../k8s/a1/README.md).
2. [Prepare the Fedora runner](../../../scripts/README.md) and [build ARM64 images](build-and-registry.md).
3. [Promote a validated build](../../../scripts/README.md#release) and [check Argo CD](argocd-sync.md).
4. Verify [public API routing](../01-network/cloudflare-tunnel.md) and [recovery](start-stop-and-recovery.md).
5. Publish the [Android app](android-release.md) separately.

The old Micro VMs and laptop deployment guides are historical. Do not use their host aliases, timers or data-transfer commands for the A1 node.
