import base64
from contextlib import redirect_stdout
import importlib.util
import io
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import yaml


K8S = Path(__file__).resolve().parents[2]
SOURCE = K8S / "synthetic/check.py"
spec = importlib.util.spec_from_file_location("synthetic", SOURCE)
probe = importlib.util.module_from_spec(spec)
with patch.dict(os.environ, SEED="dummy-test-seed"):
    spec.loader.exec_module(probe)


class SyntheticTests(unittest.TestCase):
    def test_rendered_fixtures(self):
        cm = yaml.safe_load((K8S / "apps/synthetic-script.yaml").read_text())
        self.assertEqual(cm["data"]["check.py"], SOURCE.read_text())
        routes_spec = importlib.util.spec_from_file_location("routes", SOURCE.with_name("routes.py"))
        routes = importlib.util.module_from_spec(routes_spec)
        routes_spec.loader.exec_module(routes)
        self.assertEqual(cm["data"]["routes.txt"].splitlines(), routes.routes())
        self.assertEqual(set(routes.routes()), probe.EXPECTED)
        self.assertIn("DELETE /api/command/notifications", probe.EXPECTED)
        self.assertIn("GET /api/query/goals/:id/transactions", probe.EXPECTED)
        self.assertEqual(base64.b64decode(cm["binaryData"]["receipt.png"]),
                         SOURCE.with_name("receipt.png").read_bytes())

    def test_image_slots_allow_delayed_starts(self):
        for delay in range(3):
            slots = [(h, m) for h in range(24) for m in range(1, 60, 3)
                     if probe.image_slot(probe.NOW.replace(hour=h, minute=m) + probe.dt.timedelta(minutes=delay))]
            self.assertEqual(slots, [(hour, 40) for hour in range(24)])

    def test_two_journeys_keep_failures_and_check_coverage_separately(self):
        calls = []

        def journey(image):
            calls.append((probe.RUN, image))
            if len(calls) == 1:
                raise probe.CheckError("first pass")
            probe.COVERED.add("route")

        with patch.object(probe, "main", journey), patch.object(probe, "RUN", ""), \
             patch.object(probe, "EXPECTED", {"route"}), patch.object(probe, "COVERED", set()), \
             patch.object(probe, "FAILURES", []), redirect_stdout(io.StringIO()):
            probe.run_journeys(full=True)
            self.assertEqual([image for _, image in calls], [True, False])
            self.assertNotEqual(calls[0][0], calls[1][0])
            self.assertEqual(probe.FAILURES, ["journey", "route"])

    def test_schedule_is_bounded(self):
        cron, = [d["spec"] for d in yaml.safe_load_all((K8S / "apps/synthetic.yaml").read_text())
                 if d["kind"] == "CronJob"]
        self.assertEqual(cron["schedule"], "1-59/3 * * * *")
        self.assertEqual(cron["concurrencyPolicy"], "Forbid")
        job = cron["jobTemplate"]["spec"]
        self.assertLess(job["activeDeadlineSeconds"], 180)
        pod = job["template"]["spec"]
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertEqual(pod["containers"][0]["resources"]["limits"]["memory"], "48Mi")
        labels = job["template"]["metadata"]["labels"]
        self.assertEqual(labels["app"], "synthetic")
        self.assertEqual(labels["app.kubernetes.io/part-of"], "personal-finance-assistant")

    def test_all_cronjobs_expire_finished_jobs_quickly(self):
        found = {}
        for path in sorted(K8S.rglob("*.yaml")):
            try:
                docs = list(yaml.safe_load_all(path.read_text()))
            except yaml.YAMLError:
                continue
            for doc in docs:
                if isinstance(doc, dict) and doc.get("kind") == "CronJob":
                    name = doc["metadata"]["name"]
                    ttl = doc["spec"]["jobTemplate"]["spec"].get("ttlSecondsAfterFinished")
                    found[name] = ttl
                    with self.subTest(cronjob=name, path=str(path.relative_to(K8S))):
                        self.assertIsInstance(ttl, int)
                        self.assertGreater(ttl, 0)
                        self.assertLessEqual(ttl, 180)
        self.assertTrue({"synthetic", "buildkit-prune", "registry-gc"}.issubset(found), found)

    def test_latency_and_redaction(self):
        with redirect_stdout(io.StringIO()) as output, patch.object(probe, "FAILURES", []):
            probe.record("/api/command/delete/123?userId=secret", "DELETE", 200, 200)
            self.assertFalse(probe.FAILURES)
            probe.record("/api/command/delete/123?userId=secret", "DELETE", 200, 201)
            self.assertEqual(len(probe.FAILURES), 1)
            self.assertNotIn("secret", output.getvalue())
            self.assertNotIn("123", output.getvalue())

    def test_bad_totals_and_pages_fail(self):
        with self.assertRaises(probe.CheckError):
            probe.verify_read("summary", dict(totalIncome=10, totalExpense=4, netBalance=7))
        with self.assertRaises(probe.CheckError):
            probe.verify_read("entries", dict(content=[], numberOfElements=1, totalElements=1))

    def test_stale_read_must_recover_twice(self):
        with patch.object(probe.time, "sleep"), redirect_stdout(io.StringIO()):
            values = iter([True, False, True, True])
            probe.eventually("test", lambda: next(values))
            self.assertEqual(list(values), [])
            with self.assertRaises(probe.CheckError):
                probe.eventually("test", lambda: False)
