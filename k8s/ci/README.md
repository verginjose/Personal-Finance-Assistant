# Fedora builds and the OCI registry

Use the [CLI release guide](../../scripts/README.md#release) for routine releases and the [OCI runbook](../oci/README.md) for first-time setup.

## What runs where

| Location | Responsibility |
|---|---|
| GitHub Actions | Detect changes, dispatch builds and validate promotions |
| Fedora | Run the `varavu-oci` x64 runner, BuildKit, Cargo proxy and registry proxy in the `varavu-oci-ci` Compose project |
| OCI A1 | Store ARM64 images in the private registry and run the application workloads |

[CI preparation](../../scripts/ci/oci.py) derives the Fedora project from [compose.yml](compose.yml), removes the local registry and configures the proxy for the OCI Tailscale address on port 30500. Use `varavu ci prepare --oci "$OCI_IP"` to generate the configuration. Keep TLS material and runner credentials outside Git.

The [registry overlay](../oci/registry/kustomization.yaml) filters the [base](kustomization.yaml) to exclude the runner, builder and scheduled registry garbage collection. Monitor node disk space. Before any manual cleanup, preserve promoted digests and rollback images, including manifests shared by multiple tags.

## Build and promotion

1. Start Fedora CI and check `varavu runs build`. The [application workflow](../../.github/workflows/build.yml) ignores Markdown-only pushes to `master`. Manual builds can select one service or all four.
2. [build-services.py](build-services.py) runs up to two builds concurrently in this workflow. Successful builds publish image digests as a workflow artifact.
3. Preview the selected run with `varavu deploy "$RUN_ID" --check`. Verify the source commit, image set and architecture before requesting deployment.
4. The deploy job applies the artifact, [validates the promotion](validate-promotion.py), opens a PR and requests auto-merge. After merge, [verify the rollouts](../../argocd/rollouts/README.md#verification).

## Troubleshooting

Use `varavu doctor` for API and registry access, `varavu ci status` for the local project, and `varavu ci logs ci-runner` or `varavu ci logs buildkitd` for failed builds. Check the runner label on queued jobs. Stop an idle session with `varavu ci stop`. This leaves OCI serving traffic.

[Infrastructure candidates](infrastructure-candidates/README.md) and the [runner image](runner-image/README.md) have a separate publication workflow.
