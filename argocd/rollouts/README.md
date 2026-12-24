# Varavu canary releases

On a new cluster use the normal Argo CD bootstrap. On an existing cluster run
these commands before syncing the migration. The pinned upstream controller
and its cluster-wide RBAC live outside the auto-pruned application tree.

```sh
./argocd/rollouts/install.sh
kubectl apply -f argocd/projects.yaml
kubectl kustomize k8s/apps >/dev/null
kubectl apply --dry-run=server -k k8s/apps
```

Sync pfa-root first so pfa-apps has PruneLast and ignores the controller's
route weights and revision hashes. Allow pfa-infra and pfa-apps to sync.
The new ReplicaSets have an extra workload label. The existing Services
select both generations during migration. Prune the Deployments only once
all three Rollouts are healthy. The first revision establishes the stable
baseline with two pods each. Subsequent pod template changes send 10%,
then 50% of matched requests to the canary. Each step runs the shared
rust-canary-health AnalysisTemplate. Stable pods remain available.

## Automatic analysis

At each Rust canary step, Argo starts a bounded traffic Job after 45 seconds.
It sends 300 authenticated reads through the frontend and edge-router for the
service under test, with a dedicated synthetic account per service. The Job
creates no ledger or receipt fixtures and uses the existing Cluster Test
network policy. Inspect the Job logs if it fails.

At five minutes each step queries Prometheus for three samples 15 seconds
apart. Each sample covers the preceding 270 seconds of destination Envoy
metrics for the latest pod hash. A single range query per metric lets
Rollouts distinguish three passes, three failures and mixed evidence. Overlapping windows
include edge-router and OCR requests and exclude monitoring traffic.
Prometheus scrapes canary proxies every 5 seconds, reverting to the usual
30 seconds after promotion.

- Three passes for both metrics advance the release.
- Three failures for either metric abort it and restore stable traffic.
  The limits are 2% HTTP 5xx and 500 ms p95. Equality passes.
- Fewer than 10 estimated requests per window, missing data or mixed
  results make the analysis inconclusive and pause the release. The traffic
  Job runs within all three measurement windows.
  At 10% weight about 100 eligible service requests yield 10 canary requests
  on average. The first window starts at the beginning of the step so
  earlier traffic cannot qualify a new weight. Allow about 10 minutes for
  both stages. The progress deadline is 10 minutes per period without progress.
  Check the revision, scrape health and representative traffic before
  deciding whether to promote or abort. Repeated provider errors abort.
- Destination metrics cannot see requests that fail before reaching a
  proxy. Check source-side routing alerts as well.

```sh
kubectl -n pfa get analysisruns
kubectl -n pfa describe analysisrun <run-name>
python3 argocd/rollouts/test-promql.py | kubectl -n pfa exec -i deploy/prometheus -c prometheus -- env TMPDIR=/dev/shm promtool test rules /dev/stdin
```

## Verification

```sh
kubectl -n pfa get rollouts.argoproj.io
kubectl -n pfa get pods -L rollouts-pod-template-hash
kubectl -n pfa get destinationrule query-service -o yaml
kubectl -n pfa get virtualservice forwarded-hosts -o yaml
kubectl -n pfa exec svc/frontend -c frontend -- wget -qO- --header='Host: verginjose.cloud' http://edge-router:8080/api/query/health
kubectl -n pfa exec deploy/prometheus -c prometheus -- promtool query instant http://localhost:9090 'up{job="argo-rollouts"}'
kubectl -n pfa exec deploy/prometheus -c prometheus -- promtool query instant http://localhost:9090 'rollout_info{namespace="pfa"}'
kubectl -n pfa exec deploy/prometheus -c prometheus -- promtool query instant http://localhost:9090 'count by(job,revision) (up{job=~"auth-service|command-service|query-service"} == 1)'
```

Expect a healthy controller target, three Healthy Rollouts and two up
application targets per job at steady state. Check authenticated read and
write requests through the frontend before concluding the migration.
The alert smoke test uses the kubectl argo rollouts plugin.

For a bad canary, use `kubectl argo rollouts abort query-service -n pfa`
(substitute the affected service) and revert the image commit in Git.
To reverse the migration, restore the previous Deployment manifests and
unsplit routes first, retaining PruneLast until the Deployments are ready.
Remove the Rollouts and DestinationRules afterwards. Keep the controller
and CRDs until all dependent workloads have been removed.

## Frontend

Traefik and Cloudflare use the existing frontend Service outside mesh
traffic routing. Its blue-green Rollout keeps one active replica and starts
a temporary preview on a template change. The controller reads the preview
manifest and service worker twice before switching the active selector.
Only the controller may change revision hashes on these Services. The old
ReplicaSet stays up for another 30 seconds while routing converges.

Sync pfa-root before pfa-apps. Check the initial stable revision through the
normal frontend URL. On subsequent releases inspect the pre-promotion
AnalysisRun, then compare the Service selectors and active revision.

```sh
kubectl -n pfa get rollouts.argoproj.io frontend
kubectl -n pfa get service frontend frontend-preview -o custom-columns='SERVICE:.metadata.name,SELECTOR:.spec.selector'
kubectl -n pfa get analysisruns
```

On a failed preview, keep the active Service on the stable revision and
revert the image commit. A first install has no previous stable version.

## OCR on one GPU

OCR consumes RabbitMQ messages independently of ingress traffic. A single
replica, zero surge and one allowed unavailable replica release the GPU
on updates. Expect a processing gap while Kubernetes starts the new worker.
Readiness checks the consumer through /ready. The hourly Cluster Test
image run checks inference, upload and completion notification. For an OCR
release smoke test, submit one image after the new worker is ready and
verify its completion notification.

The one-time `ocr-handoff-v1` migration resources used during the
`PruneLast` cutover from `Deployment` to `Rollout` have been retired after
the legacy `Deployment` was pruned. The cache PVC, worker identity,
existing image and mesh policy remain unchanged. An independently installed
thermal guard needs patch access to `rollouts/scale` for `ocr-service` in
`argoproj.io`.

```sh
kubectl -n pfa get rollouts.argoproj.io ocr-service
kubectl -n pfa get pods -l app=ocr-service
kubectl -n pfa exec svc/ocr-service -c ocr-service -- wget -qO- localhost:8100/ready
kubectl -n pfa logs -l app=cluster-test --tail=500 | grep -E 'statement|image-ocr|processing_seconds'
```

For a broken image, revert its digest in Git. To return to Deployment,
first scale the Rollout to zero in Git and wait for the GPU to be released
before restoring the Deployment.
