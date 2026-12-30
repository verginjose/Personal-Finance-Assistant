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
    def test_machine_checked_alert_dependency_inventory(self):
        entries = inventory.verify_inventory()
        self.assertEqual(len(entries), 53)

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
        with self.assertRaises(ValueError):
            list(import_cloud.dashboards("cloud-metrics", "private-logs", "cloud-loki"))

    def test_optional_cloud_logs_redaction_bounded_labels_and_ram_only(self):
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
        for uid in ("pfa-cloud-loki-missing",):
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
