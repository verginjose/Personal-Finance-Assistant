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
then 50% of matched requests to the canary for one minute each, then
promote. Stable pods stay available during the steps. Monitoring alone
does not abort a bad release.

```sh
kubectl -n pfa get rollouts.argoproj.io
kubectl -n pfa get pods -L rollouts-pod-template-hash
kubectl -n pfa get destinationrule query-service -o yaml
kubectl -n pfa get virtualservice forwarded-hosts -o yaml
kubectl -n pfa exec deploy/frontend -c frontend -- wget -qO- --header='Host: verginjose.cloud' http://edge-router:8080/api/query/health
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
