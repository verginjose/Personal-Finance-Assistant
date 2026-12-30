# Starting CI and recovering service

[Laptop K3s](../../../scripts/README.md#local-k3s) has separate start, stop and status commands. After switching networks check [CoreDNS upstreams](../../../scripts/README.md#command-service-stays-progressing-after-a-network-change) if command-service loses readiness.

`varavu ci start` and `varavu ci stop` affect Fedora build services only. Inspect the OCI node with `varavu status`, `varavu ps` and `varavu stats`. Check the control plane and registry with `varavu doctor`.

If a rollout fails, inspect its logs and revert the promoted digest through a reviewed Git change. Verify the prior image still exists first. A Git revert does not restore database contents. Preserve the last known-good backup and verify restores in isolation before replacing data. Follow the [cutover guide](../../../k8s/a1/README.md#cutover-gates).
