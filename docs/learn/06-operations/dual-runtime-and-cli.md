# Choose a deployment target

| Task | Laptop K3s | OCI A1 |
|---|---|---|
| Check health | `varavu k3s status` | `varavu status` and `varavu ps` |
| Build | [Docker from the working tree](../../../scripts/README.md#local-k3s) | [ARM64 CI from master](../../../scripts/README.md#release) |
| Deploy | Import into local containerd and recreate the selected pod | Verify a run ID, request promotion and check the merged revision |
| Inspect logs | `kubectl -n pfa logs -l app=command-service` on the laptop context | `varavu logs command-service` |

The CLI has no global runtime switch. Fedora CI starts and stops independently. These operations leave databases and uploaded files in place.
