"""Static contracts for the opt-in cloud monitoring migration."""
import json
from pathlib import Path
import sys
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "observability/grafana/cloud"))
import import_cloud
import inventory
import render


class GrafanaCloudTests(unittest.TestCase):
    def test_generated_configs_match_sources(self):
        for path, expected in render.render().items():
            self.assertEqual(path.read_text(), expected, str(path))

    def test_original_scrape_jobs_except_local_grafana(self):
        config = (render.CLOUD / "config.alloy").read_text()
        jobs = {j["job_name"] for j in render.load_prometheus()["scrape_configs"]} - {"grafana"}
        for job in jobs | {"alloy", "postgres-health"}:
            self.assertIn(f'job_name = "{job}"', config)
        self.assertNotIn('job_name = "grafana"', config)
        self.assertIn('cert_file = "/etc/prom-certs/cert-chain.pem"', config)
        self.assertIn('bearer_token_file = "/var/run/secrets/kubernetes.io/serviceaccount/token"', config)
        self.assertIn('scrape_fallback_protocol = "PrometheusText0.0.4"', config)
        self.assertNotIn('target_label = "__scrape_interval__"', config)
        self.assertIn('honor_timestamps = false', config)
        self.assertIn('regex = "scrape_.*"', config)
        self.assertIn('up;.*|', config)
        self.assertIn('sys.env("GRAFANA_CLOUD_METRICS_TOKEN")', config)
        self.assertEqual(config.count('prometheus.remote_write "cloud"'), 1)

    def test_free_tier_allowlists_and_cadence_contracts(self):
        relabel_by_job = inventory.cloud_relabel_rules_by_job()
        # Cloud drops heavy canary histograms, Kiali TCP bytes, _sum, and scrape_*.
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "istio_request_duration_milliseconds_bucket", "reporter": "destination"},
            relabel_by_job["istio-proxy"],
        ))
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "istio_tcp_sent_bytes_total", "reporter": "source"},
            relabel_by_job["istio-proxy"],
        ))
        self.assertTrue(inventory.simulate_relabel(
            {"__name__": "istio_requests_total", "reporter": "source"},
            relabel_by_job["istio-proxy"],
        ))
        self.assertTrue(inventory.simulate_relabel(
            {"__name__": "up"}, relabel_by_job["istio-proxy"]
        ))
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "scrape_samples_scraped"}, relabel_by_job["istio-proxy"]
        ))
        # App services keep count/bucket + up, drop _sum and /actuator/prometheus.
        for svc in ("query-service", "command-service", "auth-service"):
            self.assertTrue(inventory.simulate_relabel(
                {"__name__": "http_server_requests_seconds_count", "uri": "/query/dashboard"},
                relabel_by_job[svc],
            ))
            self.assertTrue(inventory.simulate_relabel(
                {"__name__": "http_server_requests_seconds_bucket", "uri": "/query/dashboard", "le": "+Inf"},
                relabel_by_job[svc],
            ))
            self.assertFalse(inventory.simulate_relabel(
                {"__name__": "http_server_requests_seconds_sum", "uri": "/query/dashboard"},
                relabel_by_job[svc],
            ))
            self.assertFalse(inventory.simulate_relabel(
                {"__name__": "http_server_requests_seconds_count", "uri": "/actuator/prometheus"},
                relabel_by_job[svc],
            ))
        # Laptop keeps 15s cadence, idle CPU mode, and all thermal/NVMe metrics; drops non-idle CPU modes.
        config = (render.CLOUD / "config.alloy").read_text()
        self.assertIn('job_name = "laptop"\n  scrape_interval = "15s"', config)
        for job_60s in ("auth-service", "command-service", "query-service", "kubelet-cadvisor", "coredns"):
            self.assertRegex(config, rf'job_name = "{job_60s}"[^}}]+scrape_interval = "60s"')
        self.assertTrue(inventory.simulate_relabel(
            {"__name__": "node_cpu_seconds_total", "mode": "idle"}, relabel_by_job["laptop"]
        ))
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "node_cpu_seconds_total", "mode": "user"}, relabel_by_job["laptop"]
        ))
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "container_network_receive_bytes_total", "namespace": "pfa", "pod": "x"},
            relabel_by_job["kubelet-cadvisor"],
        ))

    def test_machine_checked_alert_dependency_inventory(self):
        entries = inventory.verify_inventory()
        self.assertEqual(len(entries), 55)

    def test_no_alloy_pvc_and_cutover_preserves_canary(self):
        alloy = yaml.safe_load((render.CLOUD / "alloy.yaml").read_text())
        pod = alloy["spec"]["template"]["spec"]
        self.assertEqual(pod["serviceAccountName"], "prometheus")
        self.assertEqual(alloy["spec"]["strategy"]["type"], "Recreate")
        self.assertTrue(all("persistentVolumeClaim" not in volume for volume in pod["volumes"]))
        self.assertEqual(next(v for v in pod["volumes"] if v["name"] == "wal")["emptyDir"]["medium"], "Memory")
        local = yaml.safe_load((render.CUTOVER / "canary-prometheus.yml").read_text())
        source = render.load_prometheus()
        local_jobs = {j["job_name"]: j for j in local["scrape_configs"]}
        expected_jobs = ({j["job_name"] for j in source["scrape_configs"]} - {"grafana"}) | {
            "postgres-health", "prometheus"
        }
        self.assertEqual(set(local_jobs), expected_jobs)
        # Local canary config still preserves 5s canary override and 4s timeout.
        local_istio = local_jobs["istio-proxy"]
        self.assertTrue(any(r.get("replacement") == "5s" for r in local_istio["relabel_configs"]))
        self.assertTrue(any(r.get("replacement") == "4s" for r in local_istio["relabel_configs"]))
        # Unified Prometheus remote_write filters out local-only Istio histograms and scrape_*.
        self.assertEqual(len(local["remote_write"]), 1)
        rw = local["remote_write"][0]
        self.assertEqual(rw["basic_auth"]["password_file"], "/etc/grafana-cloud/token")
        rw_relabel = rw["write_relabel_configs"]
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "istio_request_duration_milliseconds_bucket", "job": "istio-proxy", "reporter": "destination"},
            rw_relabel,
        ))
        self.assertFalse(inventory.simulate_relabel(
            {"__name__": "istio_requests_total", "job": "istio-proxy", "reporter": "destination"},
            rw_relabel,
        ))
        self.assertTrue(inventory.simulate_relabel(
            {"__name__": "istio_requests_total", "job": "istio-proxy", "reporter": "source"},
            rw_relabel,
        ))
        pro, grafana, victorialogs = yaml.safe_load_all((render.CUTOVER / "workloads.yaml").read_text())
        self.assertEqual(grafana["spec"]["replicas"], 0)
        self.assertEqual(victorialogs["spec"]["replicas"], 0)
        self.assertEqual(victorialogs["kind"], "StatefulSet")
        self.assertEqual(pro["spec"]["replicas"], 1)
        self.assertEqual(pro["spec"]["selector"], {"matchLabels": {"app": "prometheus"}})
        pod = pro["spec"]["template"]["spec"]
        self.assertEqual([c["name"] for c in pod["containers"]], ["prometheus", "workload-state", "postgres-exporter"])
        self.assertEqual([c["name"] for c in pod["initContainers"]], ["render-prometheus-config"])
        self.assertTrue(all("persistentVolumeClaim" not in v for v in pod["volumes"]))
        self.assertIn("--config.file=/run/prometheus/prometheus.yml", pod["containers"][0]["args"])
        self.assertIn("--storage.tsdb.retention.time=2h", pod["containers"][0]["args"])
        self.assertIn("--storage.tsdb.max-block-chunk-segment-size=16MB", pod["containers"][0]["args"])

    def test_network_paths(self):
        for path in ("k8s/apps/network-policies.yaml", "k8s/apps/istio-egress.yaml",
                     "k8s/system/network-policies.yaml"):
            policies = list(yaml.safe_load_all((ROOT / path).read_text()))
            self.assertTrue(any(
                p.get("podSelector", {}).get("matchLabels", {}).get("app") == "alloy"
                for policy in policies for rule in policy["spec"].get("ingress", [])
                for p in rule.get("from", [])
            ), path)
        policy = yaml.safe_load((render.CLOUD / "network-policy.yaml").read_text())["spec"]
        self.assertEqual(policy["ingress"], [])
        egress_apps = {
            peer["podSelector"]["matchLabels"]["app"]
            for rule in policy["egress"]
            for peer in rule.get("to", [])
            if "podSelector" in peer and "app" in peer["podSelector"].get("matchLabels", {})
        }
        for target in ("edge-router", "auth-service", "command-service", "query-service",
                       "ocr-service", "rabbitmq", "postgres-primary", "laptop-metrics", "vector"):
            self.assertIn(target, egress_apps)
        external = [r for r in policy["egress"] if any(p.get("ipBlock", {}).get("cidr") == "0.0.0.0/0"
                                                     for p in r["to"])]
        self.assertEqual(external[0]["ports"], [{"port": 443, "protocol": "TCP"}])

    def test_dashboards_preserve_uids_and_no_missing_datasource(self):
        dashboards = list(import_cloud.dashboards("cloud-metrics"))
        self.assertEqual({d["uid"] for d in dashboards},
                         {json.loads(p.read_text())["uid"] for p in
                          (import_cloud.ROOT / "dashboards").glob("*.json")})
        data = json.dumps(dashboards)
        self.assertNotIn("prometheus-ds", data)
        self.assertNotIn("postgres-ds", data)
        self.assertNotIn("victorialogs-ds", data)
        self.assertNotIn("rawSql", data)
        self.assertIn("pfa_postgres_connections_percent", data)
        self.assertIn("cloud-metrics", data)
        self.assertIn("not available", data)
        with_logs = json.dumps(list(import_cloud.dashboards("cloud-metrics", "private-logs")))
        self.assertIn("private-logs", with_logs)
        self.assertNotIn("victorialogs-ds", with_logs)
        with_loki = list(import_cloud.dashboards("cloud-metrics", loki_uid="cloud-loki"))
        loki_json = json.dumps(with_loki)
        self.assertIn("cloud-loki", loki_json)
        self.assertNotIn("victorialogs-ds", loki_json)
        self.assertNotIn("not available", loki_json)
        self.assertIn("count_over_time", loki_json)
        self.assertIn("LokiVariableQueryEditor-VariableQuery", loki_json)
        # Ensure Loki queries include a non-empty matcher and don't escape allValue=".*" via :regex.
        self.assertIn('namespace=~\\".+\\"', loki_json)
        self.assertNotIn("${service:regex}", loki_json)
        self.assertNotIn("${level:regex}", loki_json)
        # Ensure Postgres relabel normalizes integrations/postgres -> postgres-health.
        alloy_cfg = (render.CLOUD / "config.alloy").read_text()
        self.assertIn('replacement = "postgres-health"', alloy_cfg)
        with self.assertRaises(ValueError):
            list(import_cloud.dashboards("cloud-metrics", "private-logs", "cloud-loki"))

    def test_optional_cloud_logs_redaction_bounded_labels_and_ram_only(self):
        cfg = yaml.safe_load((render.CLOUD_LOGS / "vector.yaml").read_text())
        sink = cfg["sinks"]["grafana_cloud_loki"]
        self.assertEqual(sink["type"], "loki")
        self.assertEqual(sink["inputs"], ["mask_pii"])
        self.assertEqual(set(sink["labels"]), {"service", "level", "namespace", "container"})
        self.assertNotIn("pod", sink["labels"])
        self.assertNotIn("trace_id", sink["labels"])
        self.assertIn("${GRAFANA_CLOUD_LOKI_TOKEN}", sink["auth"]["password"])
        self.assertIn("vector-cloud-logs", cfg["transforms"]["exclude_self"]["condition"])
        ds = yaml.safe_load((render.CLOUD_LOGS / "vector-cloud-logs.yaml").read_text())
        vols = {v["name"]: v for v in ds["spec"]["template"]["spec"]["volumes"]}
        self.assertEqual(vols["data"]["emptyDir"]["medium"], "Memory")
        self.assertEqual(vols["tmp"]["emptyDir"]["medium"], "Memory")
        np = yaml.safe_load((render.CLOUD_LOGS / "network-policy.yaml").read_text())["spec"]
        self.assertEqual(np["ingress"], [])
        external = [r for r in np["egress"] if any(p.get("ipBlock", {}).get("cidr") == "0.0.0.0/0" for p in r["to"])]
        self.assertEqual(external[0]["ports"], [{"port": 443, "protocol": "TCP"}])
        # Cutover Vector config combines Cloud Loki + pfa_log_errors_total exporter in one RAM-only pod.
        cut_cfg = yaml.safe_load((render.CLOUD_LOGS_CUTOVER / "vector.yaml").read_text())
        self.assertEqual(set(cut_cfg["sinks"]), {"grafana_cloud_loki", "prometheus_exporter"})
        self.assertEqual(cut_cfg["sinks"]["prometheus_exporter"]["inputs"], ["error_metrics", "loki_metrics"])
        self.assertEqual(cut_cfg["sinks"]["grafana_cloud_loki"]["inputs"], ["mask_pii", "heartbeat_labels"])
        self.assertEqual(cut_cfg["sources"]["loki_heartbeat"]["interval"], 60)
        self.assertIn("vector-heartbeat", cut_cfg["transforms"]["heartbeat_labels"]["source"])
        cut_ds = yaml.safe_load((render.CLOUD_LOGS_CUTOVER / "workloads.yaml").read_text())
        cut_vols = {v["name"]: v for v in cut_ds["spec"]["template"]["spec"]["volumes"]}
        self.assertEqual(cut_vols["data"]["emptyDir"]["medium"], "Memory")
        self.assertEqual(cut_vols["tmp"]["emptyDir"]["medium"], "Memory")

    def test_alerts_preserve_rule_uids_and_thresholds(self):
        original = yaml.safe_load((import_cloud.ROOT / "provisioning/alerting/rules.yml").read_text())
        rules = {r["uid"]: r for g in original["groups"] for r in g["rules"]}
        result = {r["uid"]: r for g in import_cloud.alerts("cloud-metrics") for r in g["rules"]}
        self.assertEqual(set(result), set(rules) | inventory.REQUIRED_CLOUD_UIDS)
        for uid, rule in rules.items():
            new = result[uid]
            for key in ("title", "condition", "noDataState", "execErrState", "for", "labels", "annotations"):
                self.assertEqual(rule[key], new[key], uid)
            self.assertTrue(new["isPaused"])
            self.assertTrue(all(x["datasourceUid"] in ("cloud-metrics", "__expr__") for x in new["data"]))
            self.assertNotIn("postgres-ds", json.dumps(new))
        for uid in ("pfa-pg-lag", "pfa-pg-replica", "pfa-pg-connections"):
            self.assertIn("pfa_postgres_", result[uid]["data"][0]["model"]["expr"])
        self.assertTrue(all(not r["isPaused"] for g in import_cloud.alerts("cloud-metrics", active=True)
                            for r in g["rules"]))

    def test_loki_alerts_use_the_correct_datasource(self):
        groups = import_cloud.alerts("cloud-metrics", active=True, loki_uid="cloud-logs")
        rules = {r["uid"]: r for g in groups for r in g["rules"] if g["title"] == "cloud-collector"}
        for uid in ("pfa-cloud-loki-missing", "pfa-cloud-logs-volume-low"):
            query = rules[uid]["data"][0]
            self.assertEqual(query["datasourceUid"], "cloud-logs")
            self.assertEqual(query["model"]["queryType"], "instant")
        for suffix in ("errors", "drops", "monitor-missing"):
            query = rules["pfa-cloud-loki-" + suffix]["data"][0]
            self.assertEqual(query["datasourceUid"], "cloud-metrics")
            self.assertIn('component_id="grafana_cloud_loki"', query["model"]["expr"])
        self.assertEqual(rules["pfa-cloud-loki-missing"]["noDataState"], "Alerting")

    def test_apply_refuses_to_repause_live_alert_without_flag(self):
        class FakeGrafana(import_cloud.Grafana):
            def __init__(self):
                pass

            def request(self, method, path, obj=None, missing=False):
                if path.startswith("/api/datasources/uid/"):
                    return {"type": "prometheus"}
                if path == "/api/folders/" + import_cloud.FOLDER_UID:
                    return {"uid": import_cloud.FOLDER_UID, "title": import_cloud.FOLDER_TITLE}
                if path.startswith("/api/dashboards/uid/"):
                    return None
                if "/rule-groups/" in path:
                    return None
                if path.startswith("/api/v1/provisioning/alert-rules/"):
                    return {
                        "folderUID": import_cloud.FOLDER_UID,
                        "ruleGroup": "cloud-collector",
                        "isPaused": False,
                    }
                return {}

        groups = [g for g in import_cloud.alerts("cloud-metrics", active=False) if g["title"] == "cloud-collector"]
        with self.assertRaisesRegex(ValueError, "Refusing to re-pause live alert"):
            FakeGrafana().apply([], groups, "cloud-metrics", None, allow_pause=False)
        # Explicitly passing allow_pause=True succeeds.
        FakeGrafana().apply([], groups, "cloud-metrics", None, allow_pause=True)

    def test_cloud_url_rejects_non_cloud_and_credentials(self):
        for url in ("http://example.grafana.net", "https://grafana.net.evil.test",
                    "https://user:pass@stack.grafana.net", "https://stack.grafana.net/redirect"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                import_cloud.Grafana(url, "placeholder")


if __name__ == "__main__":
    unittest.main()
