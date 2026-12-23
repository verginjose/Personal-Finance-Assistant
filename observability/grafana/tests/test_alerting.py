"""Regression checks for provisioned Grafana production alert rules."""
from pathlib import Path
import re
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[3]


def read(path):
    return (ROOT / path).read_text()


class AlertingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw_rules = read("observability/grafana/provisioning/alerting/rules.yml")
        cls.rules_doc = yaml.safe_load(cls.raw_rules)
        cls.cm_doc = yaml.safe_load(read("k8s/config/infra/grafana-alerting.yaml"))
        cls.grafana_docs = list(yaml.safe_load_all(read("k8s/infrastructure/grafana.yaml")))
        cls.prom_doc = yaml.safe_load(read("observability/prometheus/prometheus.yml"))

    def all_rules(self):
        for group in self.rules_doc.get("groups", []):
            for rule in group.get("rules", []):
                yield group, rule

    def test_configmap_is_synchronized_with_source_rules(self):
        self.assertEqual(self.cm_doc["kind"], "ConfigMap")
        self.assertEqual(self.cm_doc["metadata"]["name"], "grafana-alerting")
        self.assertEqual(self.cm_doc["metadata"]["namespace"], "pfa")
        self.assertEqual(
            yaml.safe_load(self.cm_doc["data"]["rules.yml"]),
            self.rules_doc,
        )

    def test_grafana_deployment_mounts_alerting_configmap(self):
        deployment = next(d for d in self.grafana_docs if d["kind"] == "Deployment")
        pod_spec = deployment["spec"]["template"]["spec"]
        container, = pod_spec["containers"]

        mounts = {m["name"]: m for m in container["volumeMounts"]}
        self.assertIn("alerting", mounts)
        self.assertEqual(mounts["alerting"]["mountPath"], "/etc/grafana/provisioning/alerting")
        self.assertTrue(mounts["alerting"]["readOnly"])

        volumes = {v["name"]: v for v in pod_spec["volumes"]}
        self.assertIn("alerting", volumes)
        self.assertEqual(volumes["alerting"]["configMap"]["name"], "grafana-alerting")

    def test_rules_do_not_overwrite_ui_contact_points_or_policies(self):
        self.assertEqual(self.rules_doc.get("apiVersion"), 1)
        self.assertNotIn("contactPoints", self.rules_doc)
        self.assertNotIn("policies", self.rules_doc)

    def test_rule_schema_uids_and_categories(self):
        uids = set()
        categories = set()
        for group, rule in self.all_rules():
            with self.subTest(group=group["name"], rule=rule["title"]):
                uid = rule["uid"]
                self.assertLessEqual(len(uid), 40)
                self.assertRegex(uid, r"^[a-zA-Z0-9_-]+$")
                self.assertNotIn(uid, uids)
                uids.add(uid)

                ref_ids = {item["refId"] for item in rule["data"]}
                self.assertIn(rule["condition"], ref_ids)

                source, = [item for item in rule["data"] if item["refId"] == "A"]
                if uid in {"pfa-pg-replica", "pfa-pg-lag", "pfa-pg-connections"}:
                    self.assertEqual(source["datasourceUid"], "postgres-ds")
                    self.assertEqual(source["model"]["format"], "table")
                    self.assertIn("FROM pg_stat_", source["model"]["rawSql"])
                else:
                    self.assertEqual(source["datasourceUid"], "prometheus-ds")
                    self.assertTrue(source["model"].get("instant"))
                    self.assertTrue(source["model"].get("expr"))

                self.assertIn("summary", rule.get("annotations", {}))
                self.assertIn(rule.get("labels", {}).get("severity"), {"warning", "critical"})
                categories.add(rule["labels"]["category"])
                self.assertFalse(rule.get("isPaused", False))

        self.assertTrue(
            {"availability", "http-5xx", "http-4xx", "logs", "latency", "pods", "laptop"}
            .issubset(categories)
        )
        self.assertIn("pfa-app-pod-count-low", uids)
        self.assertIn("pfa-infra-pod-count-low", uids)

    def test_metrics_alert_requires_ready_workloads(self):
        rules = {r["uid"]: r for _, r in self.all_rules()}
        expr = rules["pfa-target-down"]["data"][0]["model"]["expr"]
        self.assertIn("and on(job)", expr)
        for kind, desired in (("deployment", "kube_deployment_spec_replicas"),
                              ("statefulset", "kube_statefulset_replicas")):
            self.assertIn(f"kube_{kind}_status_replicas_ready", expr)
            self.assertIn(f">= ({desired}", expr)
            self.assertIn(f'"job", "$1", "{kind}"', expr)
        for job in self.prom_doc["scrape_configs"]:
            self.assertIn('absent(up{job="' + job["job_name"] + '"})', expr)

        for uid in ("pfa-app-pod-count-low", "pfa-infra-pod-count-low"):
            rule = rules[uid]
            self.assertIn('and on() (up{job="workload-state"} == 1)',
                          rule["data"][0]["model"]["expr"])
            self.assertEqual(rule["noDataState"], "OK")
            self.assertIn("pod availability low", rule["title"])
            self.assertIn("$values.A.Value", rule["annotations"]["description"])
        restart = rules["pfa-pod-restarts"]["annotations"]
        self.assertIn("$labels.namespace", restart["summary"])
        self.assertIn("$labels.pod", restart["summary"])
        self.assertIn("15 minutes", restart["description"])

    def test_api_notifications_identify_the_affected_route_or_service(self):
        for _, rule in self.all_rules():
            summary = rule["annotations"]["summary"]
            if rule["uid"].startswith("pfa-gateway-"):
                self.assertIn("edge-router", summary)
            elif rule["uid"].startswith("pfa-service-"):
                self.assertIn("$labels.job", summary)
            elif rule["uid"] == "pfa-web-down":
                self.assertIn("$labels.path", summary)
                self.assertIn("command-service", rule["annotations"]["description"])
                self.assertIn("query-service", rule["annotations"]["description"])

    def test_startup_gaps_are_reported_by_the_sampling_rule(self):
        rules = {r["uid"]: r for _, r in self.all_rules()}
        for uid in ("pfa-redis-evictions", "pfa-outbox-stalled"):
            self.assertEqual(rules[uid]["noDataState"], "OK")
        sampling = rules["pfa-dependency-samples"]
        self.assertEqual(sampling["for"], "2m")
        expr = sampling["data"][0]["model"]["expr"]
        self.assertIn("pfa_redis_sample_ok", expr)
        self.assertIn("outbox_oldest_eligible_age_seconds", expr)
        self.assertIn("or vector(0)", expr)
        self.assertEqual(rules["pfa-backup-overdue"]["noDataState"], "Alerting")

    def test_mesh_alerts_and_scrape_budget(self):
        jobs = {j["job_name"]: j for j in self.prom_doc["scrape_configs"]}
        proxy = jobs["istio-proxy"]
        self.assertEqual(proxy["scrape_interval"], "30s")
        keep, = proxy["metric_relabel_configs"]
        self.assertEqual(keep["source_labels"], ["__name__", "reporter"])
        for metric in ("istio_requests_total;source", "istio_requests_total;destination",
                       "istio_tcp_sent_bytes_total;source",
                       "istio_request_duration_milliseconds_bucket;destination"):
            self.assertRegex(metric, "^(" + keep["regex"] + ")$")
        for metric in ("istio_response_bytes_bucket;source", "istio_request_bytes_bucket;destination",
                       "istio_request_duration_milliseconds_bucket;source"):
            self.assertIsNone(re.fullmatch(keep["regex"], metric))
        rules = {r["uid"]: r["data"][0]["model"].get("expr") for _, r in self.all_rules()}
        self.assertIn('reporter="source"', rules["pfa-istio-routing"])
        self.assertIn("UC", rules["pfa-istio-routing"])
        self.assertIn('unless on(pod) up{job="istio-proxy"}', rules["pfa-istio-missing"])
        self.assertIn("laptop_website_up", rules["pfa-web-down"])

    def test_cadvisor_keeps_dashboard_and_alert_metrics(self):
        job = next(j for j in self.prom_doc["scrape_configs"] if j["job_name"] == "kubelet-cadvisor")
        keep = next(rule for rule in job["metric_relabel_configs"] if rule["source_labels"] == ["__name__"])
        sources = [self.raw_rules, read("k8s/RUNBOOK.md")]
        for dashboard in ("pods", "postgres-debug", "redis-debug"):
            sources.append(read(f"observability/grafana/dashboards/{dashboard}.json"))
        for metric in set(re.findall(r"\bcontainer_\w+(?=\{)", "\n".join(sources))):
            self.assertTrue(re.fullmatch(keep["regex"], metric), metric)

    def test_laptop_alert_metrics_survive_prometheus_relabeling(self):
        laptop_job = next(j for j in self.prom_doc["scrape_configs"] if j["job_name"] == "laptop")
        keep, = laptop_job["metric_relabel_configs"]
        self.assertEqual(keep["action"], "keep")

        for group, rule in self.all_rules():
            if rule["labels"]["category"] != "laptop":
                continue
            expr = next(i["model"]["expr"] for i in rule["data"] if i["datasourceUid"] == "prometheus-ds")
            metrics = re.findall(r"\b(node_\w+|laptop_\w+)\{", expr)
            self.assertTrue(metrics, rule["title"])
            for metric in metrics:
                with self.subTest(rule=rule["title"], metric=metric):
                    self.assertTrue(re.fullmatch(keep["regex"], metric), metric)

    def test_laptop_temperature_alerts_use_70_warning_and_80_critical(self):
        rules = {r["uid"]: r for _, r in self.all_rules()}
        expected = [
            ("pfa-laptop-cpu-temp-warn", "warning", 70),
            ("pfa-laptop-cpu-temp", "critical", 80),
            ("pfa-laptop-gpu-temp-warn", "warning", 70),
            ("pfa-laptop-gpu-temp", "critical", 80),
            ("pfa-laptop-nvme-temp-warn", "warning", 70),
            ("pfa-laptop-nvme-temp", "critical", 80),
            ("pfa-laptop-ram-temp", "warning", 70),
            ("pfa-laptop-ram-temp-critical", "critical", 80),
        ]
        for uid, severity, threshold in expected:
            with self.subTest(uid=uid):
                rule = rules[uid]
                self.assertEqual(rule["labels"]["severity"], severity)
                evaluator = rule["data"][1]["model"]["conditions"][0]["evaluator"]
                self.assertEqual(evaluator, {"params": [threshold], "type": "gt"})


if __name__ == "__main__":
    unittest.main()
