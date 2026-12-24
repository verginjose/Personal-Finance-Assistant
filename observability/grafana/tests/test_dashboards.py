"""Regression checks for provisioned dashboard navigation and filter contracts."""
import json
from pathlib import Path
import re
import unittest

import yaml


DASHBOARDS = Path(__file__).resolve().parents[1] / "dashboards"
RENDERED_CONFIGMAP = Path(__file__).resolve().parents[3] / "k8s/config/infra/grafana-dashboards.yaml"


def walk(panels):
    for panel in panels:
        yield panel
        yield from walk(panel.get("panels", []))


class DashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboards = {
            path.stem: json.loads(path.read_text())
            for path in DASHBOARDS.glob("*.json")
        }

    def test_navigation_resolves_to_existing_dashboard_uids(self):
        uids = {dashboard["uid"] for dashboard in self.dashboards.values()}
        for name, dashboard in self.dashboards.items():
            for link in dashboard.get("links", []):
                with self.subTest(dashboard=name, link=link["title"]):
                    self.assertIn(link["url"].split("/")[2], uids)
                    self.assertTrue(link["keepTime"])
            for panel in walk(dashboard["panels"]):
                for uid in re.findall(r"\]\(/d/([^/)]+)", panel.get("options", {}).get("content", "")):
                    self.assertIn(uid, uids)

    def test_pod_queries_apply_both_filters_when_all_pods_is_selected(self):
        dashboard = self.dashboards["pods"]
        for panel in walk(dashboard["panels"]):
            for target in panel.get("targets", []):
                # Selecting All expands Pod to .*. Each metric selector must
                # still constrain the workload group independently.
                selectors = re.findall(r"\{[^}]*namespace=[^}]*\}",
                                       target["expr"].replace("${pod:regex}", ".*")
                                       .replace("${app_group:raw}", "GROUP"))
                selected = [selector for selector in selectors if 'pod=~".*"' in selector]
                with self.subTest(panel=panel["title"], query=target["refId"]):
                    self.assertTrue(selected)
                    for selector in selected:
                        self.assertIn('pod=~"GROUP"', selector)

    def test_panel_ids_and_visible_layout_are_valid(self):
        def check_layout(panels, name):
            for i, panel in enumerate(panels):
                a = panel["gridPos"]
                self.assertGreater(a["w"], 0)
                self.assertLessEqual(a["x"] + a["w"], 24)
                for other in panels[i + 1:]:
                    b = other["gridPos"]
                    overlap = (a["x"] < b["x"] + b["w"] and b["x"] < a["x"] + a["w"]
                               and a["y"] < b["y"] + b["h"] and b["y"] < a["y"] + a["h"])
                    self.assertFalse(overlap, f'{name}: {panel["title"]} overlaps {other["title"]}')
                check_layout(panel.get("panels", []), name)

        for name, dashboard in self.dashboards.items():
            ids = [panel["id"] for panel in walk(dashboard["panels"])]
            self.assertEqual(len(ids), len(set(ids)), name)
            check_layout(dashboard["panels"], name)

    def test_only_core_dashboards_are_provisioned(self):
        self.assertEqual(
            set(self.dashboards),
            {"health", "finance-assistant", "laptop", "logs-explorer", "pods"},
        )

    def test_overview_includes_cronjob_and_cluster_test_monitoring_panels(self):
        panels = {p["title"]: p for p in walk(self.dashboards["finance-assistant"]["panels"])}
        self.assertTrue({
            "CronJobs status",
            "Cluster Test last success · age",
            "Cluster Test health",
            "Cluster Test runs (summaries & failures)",
        }.issubset(panels), panels.keys())
        self.assertNotIn("OCR job latency (p95 / p99)", panels)

        rps_exprs = [t["expr"] for t in panels["Requests per second by service"]["targets"]]
        self.assertTrue(any("http_server_requests_seconds_count" in expr for expr in rps_exprs))
        self.assertTrue(any("ocr_job_duration_seconds_count" in expr for expr in rps_exprs))

        latency_exprs = [t["expr"] for t in panels["Application handler p95 / p99 by service"]["targets"]]
        self.assertTrue(any("http_server_requests_seconds_bucket" in expr for expr in latency_exprs))
        self.assertTrue(any("ocr_job_duration_seconds_bucket" in expr for expr in latency_exprs))

        cron_pos = panels["CronJobs status"]["gridPos"]
        self.assertEqual(cron_pos["x"], 0)
        self.assertEqual(cron_pos["y"], 20)
        self.assertEqual(cron_pos["w"], 24)
        self.assertGreaterEqual(cron_pos["h"], 6)

        rendered = yaml.safe_load(RENDERED_CONFIGMAP.read_text())
        self.assertEqual(
            rendered["metadata"]["annotations"]["argocd.argoproj.io/sync-options"],
            "ServerSideApply=true,DisableClientSideApplyMigration=true",
        )
        self.assertEqual(
            json.loads(rendered["data"]["finance-assistant.json"]),
            self.dashboards["finance-assistant"],
        )

    def test_overview_includes_coredns_lookup_panels(self):
        panels = {p["title"]: p for p in walk(self.dashboards["finance-assistant"]["panels"])}
        self.assertTrue({
            "DNS lookup latency (p95 / p99)",
            "DNS lookups / sec (by rcode & upstream)",
        }.issubset(panels), panels.keys())

        latency_exprs = [t["expr"] for t in panels["DNS lookup latency (p95 / p99)"]["targets"]]
        self.assertTrue(any("coredns_dns_request_duration_seconds_bucket" in e for e in latency_exprs))
        self.assertTrue(any("coredns_proxy_request_duration_seconds_bucket" in e for e in latency_exprs))
        self.assertEqual(panels["DNS lookup latency (p95 / p99)"]["gridPos"],
                         {"x": 0, "y": 38, "w": 12, "h": 8})

        rate_exprs = [t["expr"] for t in panels["DNS lookups / sec (by rcode & upstream)"]["targets"]]
        self.assertTrue(any("coredns_dns_responses_total" in e for e in rate_exprs))
        self.assertTrue(any("coredns_cache_misses_total" in e for e in rate_exprs))
        self.assertTrue(any("coredns_proxy_request_duration_seconds_count" in e for e in rate_exprs))
        self.assertEqual(panels["DNS lookups / sec (by rcode & upstream)"]["gridPos"],
                         {"x": 12, "y": 38, "w": 12, "h": 8})


if __name__ == "__main__":
    unittest.main()
