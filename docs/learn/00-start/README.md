# Start here

[All sections](../README.md) · [Next](../01-network/README.md)

Follow [one saved expense](architecture.md). The browser loads the site from Cloudflare. Android ships the UI inside the APK. Both use the Worker for API traffic. The tunnel connects the public API hostname to the Traefik edge router in OCI.

For a first code change, trace a path in [routes.yaml](../../../edge-router/routes.yaml) to its handler in [Auth](../../../auth-service/rust), [Command](../../../command-service/rust) or [Query](../../../query-service/rust). Compare the client call with [OpenAPI](../../../openapi.yaml) and the [synthetic route inventory](../../../k8s/cluster-test/routes.txt).

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Architecture](architecture.md)
- [Follow one expense](follow-one-expense.md)
- [Glossary](glossary.md)
- [Repository map](repo-map.md)
