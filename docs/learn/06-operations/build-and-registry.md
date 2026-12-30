# Build and registry

[Local K3s builds](../../../scripts/README.md#local-k3s) use the working tree and import images into laptop containerd. The registry below serves [OCI releases](../../../scripts/README.md#release).

The [image workflow](../../../.github/workflows/build.yml) selects changed services on GitHub. The Fedora runner submits builds to rootless BuildKit. Rust tests run on x86-64. The [cross-build Dockerfile](../../../k8s/ci/a1-build/Dockerfile) compiles the release binary for Linux ARM64. Edge Router copies configuration onto an ARM64 base image.

The push proxy holds the registry client certificate. It connects over Tailscale to the A1 registry on TCP 30500. K3s containerd pulls the same digests using the node loopback address. Both paths require mutual TLS.

Use [the CLI](../../../scripts/README.md#release) to select a build. Stopping Fedora CI keeps the registry and its local-path volume online. Monitor the node disk because the PVC size alone is not a storage quota.
