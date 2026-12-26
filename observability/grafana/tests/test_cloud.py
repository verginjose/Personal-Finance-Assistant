"""Static contracts for the opt-in cloud monitoring migration."""
import json
from pathlib import Path
import sys
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "observability/grafana/cloud"))
import import_cloud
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
        self.assertIn('target_label = "__scrape_interval__"', config)
        self.assertIn('honor_timestamps = false', config)
        self.assertIn('(up|scrape_.*);.*|', config)
        self.assertIn('sys.env("GRAFANA_CLOUD_METRICS_TOKEN")', config)
        self.assertEqual(config.count('prometheus.remote_write "cloud"'), 1)

    def test_no_alloy_pvc_and_cutover_preserves_canary(self):
        alloy = yaml.safe_load((render.CLOUD / "alloy.yaml").read_text())
        pod = alloy["spec"]["template"]["spec"]
        self.assertEqual(pod["serviceAccountName"], "prometheus")
        self.assertEqual(alloy["spec"]["strategy"]["type"], "Recreate")
        self.assertTrue(all("persistentVolumeClaim" not in volume for volume in pod["volumes"]))
        self.assertEqual(next(v for v in pod["volumes"] if v["name"] == "wal")["emptyDir"]["medium"], "Memory")
        local = yaml.safe_load((render.CUTOVER / "canary-prometheus.yml").read_text())
        source = render.load_prometheus()
        self.assertEqual(local["scrape_configs"], [j for j in source["scrape_configs"]
                                                  if j["job_name"] in {"istio-proxy", "argo-rollouts"}])
        pro, grafana = yaml.safe_load_all((render.CUTOVER / "workloads.yaml").read_text())
        self.assertEqual(grafana["spec"]["replicas"], 0)
        self.assertEqual(pro["spec"]["replicas"], 1)
        self.assertEqual(pro["spec"]["selector"], {"matchLabels": {"app": "prometheus"}})
        pod = pro["spec"]["template"]["spec"]
        self.assertEqual([c["name"] for c in pod["containers"]], ["prometheus"])
        self.assertTrue(all("persistentVolumeClaim" not in v for v in pod["volumes"]))
        self.assertIn("--storage.tsdb.retention.time=2h", pod["containers"][0]["args"])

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

    def test_alerts_preserve_rule_uids_and_thresholds(self):
        original = yaml.safe_load((import_cloud.ROOT / "provisioning/alerting/rules.yml").read_text())
        rules = {r["uid"]: r for g in original["groups"] for r in g["rules"]}
        result = {r["uid"]: r for g in import_cloud.alerts("cloud-metrics") for r in g["rules"]}
        self.assertEqual(set(result), set(rules) | {"pfa-cloud-collector-missing"})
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

    def test_cloud_url_rejects_non_cloud_and_credentials(self):
        for url in ("http://example.grafana.net", "https://grafana.net.evil.test",
                    "https://user:pass@stack.grafana.net", "https://stack.grafana.net/redirect"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                import_cloud.Grafana(url, "placeholder")


if __name__ == "__main__":
    unittest.main()
