"""Run with Python, PyYAML and the Vector CLI to test both deployed parsers."""

import json
from pathlib import Path
import subprocess

import yaml

ROOT = Path(__file__).resolve().parents[2]
CASES = [
    ("cloudflared", '2026-12-22T15:25:33Z ERR  error="Incoming request ended abruptly: context canceled" connIndex=1', "WARN"),
    ("cloudflared", '2026-12-22T15:25:33Z ERR Request failed error="stream 20 canceled by remote with error code 0" connIndex=1', "WARN"),
    ("cloudflared", '2026-12-22T15:25:33Z ERR  error="Error writing response header: stream 44 canceled by remote with error code 0" connIndex=1', "WARN"),
    ("cloudflared", '2026-12-22T15:25:33Z ERR Request failed error="stream 20 canceled by remote with error code 1" connIndex=1', "ERROR"),
    ("cloudflared", '2026-12-22T15:25:33Z ERR Failed to refresh DNS local resolver error="lookup failed" connIndex=1', "ERROR"),
    ("cloudflared", '2026-12-22T15:25:33Z ERR  error="Unable to reach the origin service" connIndex=1', "ERROR"),
    ("grafana", 'logger=context level=error msg="Request Completed" method=GET path=/apis/quotas.grafana.app/v0alpha1/namespaces/default/usage status=501', "WARN"),
    ("grafana", 'logger=plugin.prometheus level=error msg="Partial data response error" error="Post \\"http://prometheus:9090/api/v1/query\\": context canceled"', "WARN"),
    ("grafana", 'logger=context level=error msg="Request Completed" method=GET path=/api/dashboards status=500', "ERROR"),
    ("registry", 'time="2026-12-23T10:04:57Z" level=error msg="response completed with error" err.code="manifest unknown" http.request.method=HEAD http.response.status=404', "INFO"),
    ("registry", 'time="2026-12-23T10:07:51Z" level=error msg="response completed with error" err.code="blob unknown" http.request.method=HEAD http.response.status=404', "INFO"),
    ("registry", 'time="2026-12-23T10:07:51Z" level=error msg="response completed with error" err.code="unknown" http.request.method=PUT http.response.status=500', "ERROR"),
    ("ci-runner", '[RUNNER 2026-12-23 10:26:52Z ERR  BrokerServer]    at System.Net.Sockets.Socket.AwaitableSocketAsyncEventArgs.ThrowException(SocketError error, CancellationToken cancellationToken)', "INFO"),
    ("ci-runner", '[RUNNER 2026-12-23 10:26:52Z ERR  JobDispatcher] Error starting worker', "ERROR"),
    ("cluster-test", 'HTTP GET http://frontend.pfa.svc.cluster.local/api/auth/me status=401 expected=true ms=4.8 limit_ms=200 res={"error":"Unauthorized","message":"Invalid or expired token"}', "INFO"),
    ("cluster-test", 'HTTP POST http://frontend.pfa.svc.cluster.local/api/auth/register status=400 expected=true ms=65.3 limit_ms=1500 req=<auth-body> res={"error":"Bad Request","message":"Email or username already registered"}', "INFO"),
    ("cluster-test", 'HTTP GET http://frontend.pfa.svc.cluster.local/service-worker.js status=200 ms=1.6 limit_ms=200 res=if (!shell.ok) { throw new Error("mismatch"); }', "INFO"),
    ("cluster-test", 'HTTP GET http://frontend.pfa.svc.cluster.local/api/query/analytics/ai-insights?userId=1 status=200 ms=9.3 limit_ms=500 res={"insights":[{"type":"WARNING"}]}', "INFO"),
    ("cluster-test", 'WARN GET https://verginjose.cloud/api/query/health status=200 ms=343.9 limit_ms=1500 res={"error":"none","status":"UP"}', "WARN"),
    ("cluster-test", 'RETRY journey=1 failed_checks=1', "WARN"),
    ("cluster-test", 'ERROR GET http://frontend.pfa.svc.cluster.local/api/query/groups/9/expenses status=500 ms=12.0 limit_ms=200 res={"error":"boom"}', "ERROR"),
    ("cluster-test", 'FAIL group_expenses HTTP 500', "ERROR"),
    ("cluster-test", 'FAILED STEP group_expenses', "ERROR"),
    ("cluster-test", 'SLOW GET http://frontend.pfa.svc.cluster.local/api/query/groups/9/expenses status=200 ms=250.0 limit_ms=200 res={"items":[]}', "ERROR"),
    ("cluster-test", "MISSING ['GET /api/query/health']", "ERROR"),
    ("cluster-test", 'PASS auth_flow', "INFO"),
    ("cluster-test", 'requests=500 max_ms=340.0 seconds=30.00 failures=0', "INFO"),
]


def check(config, service_field):
    config["tests"] = []
    for idx, (service, message, level) in enumerate(CASES):
        fields = {
            service_field: service,
            "message": message,
        }
        config["tests"].append({
            "name": f"{service}-{idx}",
            "input": {"insert_at": "parse_logs", "type": "log", "log_fields": fields},
            "outputs": [{
                "extract_from": "parse_logs",
                "conditions": [{"type": "vrl", "source": f'.level == "{level}"'}],
            }],
        })
    subprocess.run(
        ["vector", "test", "--config-json", "/dev/stdin"],
        input=json.dumps(config), text=True, check=True,
    )


if __name__ == "__main__":
    resources = yaml.safe_load_all((ROOT / "k8s/system/vector.yaml").read_text())
    config_map = next(item for item in resources if item["kind"] == "ConfigMap")
    check(yaml.safe_load(config_map["data"]["vector.yaml"]), "kubernetes.pod_labels.app")
    check(yaml.safe_load(Path(__file__).with_name("vector.yaml").read_text()),
          'label."com.docker.compose.service"')
