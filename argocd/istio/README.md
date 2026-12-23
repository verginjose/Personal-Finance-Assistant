# Istio sidecars on K3s

Varavu uses Istio 1.32.2 with the chained CNI and one Envoy for each application pod.
The six services keep their existing Kubernetes Services, routing and HTTP URLs.
Each service has a dedicated Kubernetes service account. Envoy uses that identity
to authenticate calls. The application containers have token automount disabled.

## Install and upgrade

For a fresh cluster follow the [root setup](../../README.md#kubernetes-deployment-local-k3s).
The K3s bootstrap installs Argo CD and the mesh before the infrastructure when
Istiod or CNI is absent. Check the host directories in cni.yaml before installing
on another distribution. The CNI modifies Flannel's configuration on the node.
Keep injection opt-in because databases, CI and ingress share the namespace.

On an existing cluster with Argo CD, run from the repository root.

```sh
kubectl apply -f argocd/projects.yaml
./argocd/istio/install.sh
kubectl -n argocd get applications
```

The installer applies the standalone Argo applications in order, starting with
base CRDs, CNI and Istiod, then Kiali at zero replicas. These resources live outside the
auto-pruned PFA root. Reapply after changes. Keep Istio chart versions aligned.
Check the actual deployed image and rollout after upgrades. Argo can briefly
report the preceding revision as synced.

When migrating existing workloads, roll out accounts, discovery egress and
sidecars before enforcing the policies. Check 2/2 readiness for each app.
Schedule a maintenance window for the single GPU OCR pod and monitoring pods
that use Recreate. Prometheus needs its certificate volume before TLS scrapes.
Apply the strict policies and TLS scrape configuration together. In GitOps,
pfa-apps and pfa-infra reconcile separately, so check both after a change.

## Allowed calls

| Destination | Application callers | Port |
|---|---|---|
| Frontend | Existing ingress and Cloudflared | 80 |
| Edge router | Frontend | 8080 |
| Auth | Edge router | 8082 |
| Command | Edge router and OCR | 8081 |
| Query | Edge router | 8084 |
| OCR | Query | 8100 |

PeerAuthentication requires mTLS on these workloads except frontend port 80,
which accepts plaintext from the existing NetworkPolicy sources. AuthorizationPolicy
checks service accounts. Keep application authentication in place for end users.
Database, queue and cache connections remain outside this mesh policy.

Prometheus has a certificate-only sidecar. Direct pod-IP scrapes present its
rotating client certificate. The jobs skip server name and certificate verification
because workload certificates have SPIFFE URI identities instead of pod IP SANs.
Keep this exception scoped to these four jobs. The destinations authenticate
Prometheus and allow GET on the configured metric paths. Port 9090 must declare
HTTP on Auth and Edge for those path checks. NetworkPolicy limits plaintext
Envoy metrics on port 15090 to Prometheus.

## Verify

```sh
kubectl -n istio-system get pods
kubectl -n pfa get pods -l sidecar.istio.io/inject=true
kubectl -n pfa get peerauthentications,authorizationpolicies
kubectl -n pfa exec svc/frontend -c frontend -- wget -qO- --header='Host: verginjose.cloud' http://edge-router:8080/api/query/health
kubectl -n pfa exec deploy/query-service -c istio-proxy -- pilot-agent request GET stats/prometheus | grep 'istio_requests_total.*mutual_tls'
kubectl -n pfa exec deploy/prometheus -c prometheus -- promtool query instant http://localhost:9090 'sum by(job) (up{job=~"istio-proxy|edge-router|auth-service|command-service|query-service"})'
```

Expect six application pods at 2/2, Prometheus at 3/3, seven Envoy targets and
one target for each application job with the default replica counts. Check TCP
15012 discovery egress for missing certificates. Check source accounts and
HTTP paths for 403 responses.

## Observe

Open **Istio • Service traffic** in Grafana for request rate, transport security,
p95 duration, 5xx responses and scrape health. Kiali 2.36.1 queries the internal
Prometheus service directly. Its viewer is scoped to pfa and istio-system.
Use a Kubernetes bearer token for a user authorized to view these namespaces.
Keep the token private. The UI has no public ingress. Kiali is off by default. Start it with
`./start.sh --with-kiali` to include the port-forward. A normal
`./start.sh`, `./stop.sh` or mesh reinstall scales Kiali back to zero.
The Argo Application, Service and permissions remain installed.

To enable Kiali on an already running cluster without running the startup
script, use the following commands.

```sh
./argocd/istio/kiali.sh on
kubectl -n istio-system port-forward svc/kiali 20001:20001
```

Visit [local Kiali](http://localhost:20001/kiali/) and select pfa. Generate
traffic and allow at least two scrape intervals before inspecting the graph.

Stop the port-forward with Ctrl+C and run `./argocd/istio/kiali.sh off`.
The helper updates the Application's desired replica count so Argo CD
respects it. Envoy, Istiod and Prometheus continue working independently.

## Roll back

Revert the authorization and peer policies together with the HTTPS scrape
changes first. Confirm ordinary HTTP scrapes recover before removing injection
labels and the certificate volume. Reconcile Git and verify replacement pods,
then remove the extra egress rules and accounts. Keep CNI and Istiod until all
injected workloads have drained. Removing an Argo Application may leave its
resources behind. Never prune shared CRDs for a workload rollback.

## Public route failures

Nginx and Traefik forward the browser Host header across mesh hops.
The namespace-local forwarded-hosts VirtualService binds the public name and
local aliases to registered service names. Its port and source matches keep
Envoy on authenticated upstream clusters. A missing alias can produce HTTP
503 with UC on PassthroughCluster even when direct service checks pass.
Test the actual public routes after changing domains or service ports.

The pfa-istio-routing rule watches source-side upstream failures and
pfa-istio-missing compares ready pods with discovered Envoy targets.
The existing target alert covers discovered proxies that fail to scrape.
Prometheus samples proxies every 30 seconds. It retains HTTP counters,
TCP bytes sent and destination latency buckets. Request and response size
histograms are omitted. cAdvisor stores only the selected pod resource
and network metrics for pfa, pfa-system and istio-system.
