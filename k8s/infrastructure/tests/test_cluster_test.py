import base64
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import yaml


K8S = Path(__file__).resolve().parents[2]
SOURCE = K8S / "cluster-test/check.py"
spec = importlib.util.spec_from_file_location("cluster-test", SOURCE)
probe = importlib.util.module_from_spec(spec)
with patch.dict(os.environ, SEED="dummy-test-seed"):
    spec.loader.exec_module(probe)
canary_spec = importlib.util.spec_from_file_location("canary-traffic", K8S / "apps/canary-traffic.py")
canary = importlib.util.module_from_spec(canary_spec)
with patch.dict(sys.modules, check=probe), patch.object(sys, "path", sys.path.copy()):
    canary_spec.loader.exec_module(canary)


class ClusterTestTests(unittest.TestCase):
    def test_rendered_fixtures(self):
        cm = yaml.safe_load((K8S / "apps/cluster-test-script.yaml").read_text())
        base = yaml.safe_load(SOURCE.with_name("Kustomization").read_text())
        code, = base["configMapGenerator"]
        self.assertEqual(code["name"], "cluster-test-code")
        self.assertEqual(code["files"], ["check.py"])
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
        for delay in range(12):
            slots = [(h, m) for h in range(24) for m in (0, 30)
                     if probe.image_slot(probe.NOW.replace(hour=h, minute=m) + probe.dt.timedelta(minutes=delay))]
            self.assertEqual(slots, [(hour, 0) for hour in range(24)])

    def test_only_failed_journey_retries_with_fresh_fixture_and_coverage(self):
        calls = []
        output = io.StringIO()

        def journey(image):
            calls.append((probe.RUN, image))
            if len(calls) != 1:
                probe.COVERED.add("route")

        with patch.object(probe, "main", journey), patch.object(probe, "RUN", ""), \
             patch.object(probe, "EXPECTED", {"route"}), patch.object(probe, "COVERED", set()), \
             patch.object(probe, "FAILURES", []), patch.object(probe.time, "sleep") as sleep, \
             redirect_stdout(output):
            probe.run_journeys(full=True)
            self.assertEqual([image for _, image in calls], [True, True, False])
            self.assertEqual(len({run for run, _ in calls}), 3)
            self.assertEqual(probe.FAILURES, [])
            self.assertIn("MISSING route", output.getvalue())
            self.assertIn("RETRY journey=1", output.getvalue())
            sleep.assert_called_once_with(10)

    def test_passed_ocr_is_kept_when_a_different_step_needs_a_retry(self):
        modes = []

        def journey(image):
            modes.append(image)
            probe.COVERED.add("route")
            if len(modes) == 1:
                probe.FAILURES.append("slow /api/query/groups")
            return image  # Image processing succeeded on the first attempt.

        with patch.object(probe, "main", journey), patch.object(probe, "RUN", ""), \
             patch.object(probe, "EXPECTED", {"route"}), patch.object(probe, "COVERED", set()), \
             patch.object(probe, "FAILURES", []), patch.object(probe.time, "sleep"), \
             redirect_stdout(io.StringIO()):
            probe.run_journeys(full=True)
            self.assertEqual(modes, [True, False, False])
            self.assertEqual(probe.FAILURES, [])

    def test_ocr_rejection_is_specific_and_keeps_receipt_details_private(self):
        client = unittest.mock.Mock(uid="synthetic-user")
        client.call.side_effect = [
            {"receiptId": "receipt-123"},
            {"items": [{"status": "ERROR", "payload": '{"receiptId": "receipt-123"}',
                        "message": "Failed to parse bill: Receipt has no reliable amount; private text"}]},
        ]
        with patch.object(probe.time, "sleep"), patch.object(probe, "FAILURES", []), \
             redirect_stdout(io.StringIO()) as output:
            self.assertFalse(probe.check("image-ocr", lambda: probe.submit_and_wait(
                client, "process", ("sample.png", "image/png", b"test"), polls=(0,), max_seconds=15)))
            self.assertEqual(probe.FAILURES, ["image-ocr"])
            self.assertEqual(output.getvalue().strip(), "FAIL image-ocr receipt has no reliable amount")

    def test_three_failed_attempts_fail_job_and_second_journey_still_runs(self):
        calls = []

        def journey(image):
            calls.append(image)
            probe.COVERED.add("route")
            if image:
                raise probe.CheckError("statement processing failed")

        with patch.object(probe, "main", journey), patch.object(probe, "RUN", ""), \
             patch.object(probe, "EXPECTED", {"route"}), patch.object(probe, "COVERED", set()), \
             patch.object(probe, "FAILURES", []), patch.object(probe.time, "sleep") as sleep, \
             redirect_stdout(io.StringIO()) as output:
            probe.run_journeys(full=True)
            self.assertEqual(calls, [True, True, True, False])
            self.assertEqual(probe.FAILURES, ["journey"])
            self.assertEqual(output.getvalue().count("FAIL journey statement processing failed"), 3)
            self.assertEqual([call.args for call in sleep.call_args_list], [(10,), (20,)])

    def test_schedule_is_bounded(self):
        cron, = [d["spec"] for d in yaml.safe_load_all((K8S / "apps/cluster-test.yaml").read_text())
                 if d["kind"] == "CronJob"]
        self.assertEqual(cron["schedule"], "0,30 * * * *")
        self.assertEqual(cron["concurrencyPolicy"], "Forbid")
        job = cron["jobTemplate"]["spec"]
        self.assertEqual(job["activeDeadlineSeconds"], 600)
        self.assertLess(job["activeDeadlineSeconds"] + cron["startingDeadlineSeconds"], 15 * 60)
        self.assertEqual(job["backoffLimit"], 0)
        pod = job["template"]["spec"]
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertEqual(pod["containers"][0]["resources"]["limits"]["memory"], "48Mi")
        labels = job["template"]["metadata"]["labels"]
        self.assertEqual(labels["app"], "cluster-test")
        self.assertEqual(labels["app.kubernetes.io/part-of"], "personal-finance-assistant")

    def test_canary_job_generates_only_targeted_reads(self):
        for service, path in canary.CANARY_ROUTES.items():
            with self.subTest(service=service), patch.object(canary, "Client") as client_type, \
                 patch.object(probe.time, "sleep"), redirect_stdout(io.StringIO()):
                client = client_type.return_value
                client.uid = "canary-user"
                client.call.side_effect = [502] + [200] * (canary.CANARY_REQUESTS - 1)
                canary.run_canary(service)
                client_type.assert_called_once_with("canary-" + service)
                client.login.assert_called_once_with()
                client.logout.assert_called_once_with()
                expected = path + "&userId=canary-user" if service == "query-service" else path
                self.assertEqual(client.call.call_count, canary.CANARY_REQUESTS)
                self.assertTrue(all(call.args == (expected,) for call in client.call.call_args_list))

    def test_canary_job_fails_without_successful_responses(self):
        with patch.object(canary, "Client") as client_type, patch.object(probe.time, "sleep"), \
             redirect_stdout(io.StringIO()):
            client = client_type.return_value
            client.call.return_value = 503
            with self.assertRaises(probe.CheckError):
                canary.run_canary("auth-service")
            client.logout.assert_called_once_with()

    def test_canary_job_uses_existing_frontend_access_inside_analysis_window(self):
        template = yaml.safe_load((K8S / "apps/canary-analysis.yaml").read_text())
        metric, = [metric for metric in template["spec"]["metrics"] if "job" in metric["provider"]]
        job = metric["provider"]["job"]["spec"]
        self.assertGreaterEqual(int(metric["initialDelay"][:-1]), 30)
        self.assertLess(int(metric["initialDelay"][:-1]) + job["activeDeadlineSeconds"], 270)
        self.assertEqual(metric["count"], 1)
        pod = job["template"]["spec"]
        self.assertEqual(pod["serviceAccountName"], "cluster-test")
        self.assertEqual(job["template"]["metadata"]["labels"]["app"], "cluster-test")
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertEqual(pod["containers"][0]["args"], ["{{args.service}}"])
        volume, = pod["volumes"]
        self.assertEqual(volume["name"], "checks")
        client, routes, traffic = [s["configMap"] for s in volume["projected"]["sources"]]
        self.assertEqual(client["name"], "cluster-test-code")
        self.assertEqual([item["key"] for item in routes["items"]], ["routes.txt"])
        self.assertEqual(traffic["name"], "canary-traffic")

    def test_receipts_pvc_and_ocr_cache_config(self):
        docs = list(yaml.safe_load_all((K8S / "apps/cluster-test.yaml").read_text()))
        pvc, = [d for d in docs if d["kind"] == "PersistentVolumeClaim"]
        self.assertEqual(pvc["metadata"]["name"], "synthetic-receipts")
        self.assertEqual(pvc["spec"]["accessModes"], ["ReadWriteOnce"])
        cron, = [d["spec"] for d in docs if d["kind"] == "CronJob"]
        pod = cron["jobTemplate"]["spec"]["template"]["spec"]
        mounts = {m["name"]: m for m in pod["containers"][0]["volumeMounts"]}
        self.assertEqual(mounts["receipts"], {"name": "receipts", "mountPath": "/receipts", "readOnly": True})
        volumes = {v["name"]: v for v in pod["volumes"]}
        self.assertEqual(volumes["receipts"]["persistentVolumeClaim"]["claimName"], "synthetic-receipts")

        ocr_docs = list(yaml.safe_load_all((K8S / "apps/ocr-service.yaml").read_text()))
        cm, = [d for d in ocr_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "ocr-service-config"]
        self.assertEqual(cm["data"]["OCR_CACHE_TTL_SECONDS"], "0")

    def test_hourly_ocr_runs_cold_start_and_random_warm_batch(self):
        class FakeClient:
            uid = "u1"

            def __init__(self):
                self.uploads = []
                self.last_id = None

            def call(self, path, data=None, method=None, key=None, raw=False, upload=None,
                     allow_missing=False, stream=False, expected=None):
                if path == "/api/bill/process/u1":
                    self.uploads.append(upload[0])
                    self.last_id = f"r-{len(self.uploads)}"
                    return {"receiptId": self.last_id}
                if path == "/api/command/notifications":
                    return {"items": [{
                        "status": "SUCCESS",
                        "payload": json.dumps({"receiptId": self.last_id, "data": {"amount": "12.34"}}),
                    }]}
                raise AssertionError(f"unexpected path {path}")

        client = FakeClient()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            for idx in range(1000, 1025):
                (folder / f"{idx}-receipt.jpg").write_bytes(b"\xff\xd8\xff\xe0test")
            with patch.object(probe, "RECEIPTS_DIR", folder), \
                 patch.object(probe.time, "sleep"), \
                 patch.object(probe, "FAILURES", []), \
                 redirect_stdout(io.StringIO()) as output:
                probe.statement(client, False, image=True)
                self.assertEqual(probe.FAILURES, [])
        self.assertGreaterEqual(len(client.uploads), 11)
        self.assertLessEqual(len(client.uploads), 21)
        text = output.getvalue()
        self.assertIn("processing_seconds=", text)
        self.assertIn("ocr_batch", text)
        self.assertNotIn("-receipt.jpg", text)

    def test_empty_receipts_dir_falls_back_to_bundled_png(self):
        class FakeClient:
            uid = "u1"

            def __init__(self):
                self.uploads = []

            def call(self, path, data=None, method=None, key=None, raw=False, upload=None,
                     allow_missing=False, stream=False, expected=None):
                if path == "/api/bill/process/u1":
                    self.uploads.append(upload[0])
                    return {"receiptId": "r-png"}
                if path == "/api/command/notifications":
                    return {"items": [{
                        "status": "SUCCESS",
                        "payload": json.dumps({"receiptId": "r-png", "data": {"amount": 10}}),
                    }]}
                raise AssertionError(f"unexpected path {path}")

        client = FakeClient()
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(probe, "RECEIPTS_DIR", Path(tmp)), \
             patch.object(probe.time, "sleep"), \
             patch.object(probe, "FAILURES", []), \
             redirect_stdout(io.StringIO()) as output:
            probe.statement(client, False, image=True)
            self.assertEqual(probe.FAILURES, [])
        self.assertEqual(client.uploads, ["receipt.png"])
        self.assertIn("WARN", output.getvalue())
        self.assertIn("processing_seconds=", output.getvalue())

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
        self.assertTrue({"cluster-test", "buildkit-prune", "registry-gc"}.issubset(found), found)

    def test_resolve_absolute_service_once_keep_host_and_measure_slow_dns(self):
        probe.frontend_address.cache_clear()
        self.addCleanup(probe.frontend_address.cache_clear)
        with patch.object(probe.socket, "getaddrinfo", return_value=[
                (probe.socket.AF_INET, probe.socket.SOCK_STREAM, 6, "", ("10.43.0.2", 80))]) as resolve, \
             patch.object(probe.http.client, "HTTPConnection") as connection, \
             patch.object(probe.time, "monotonic", side_effect=[0, .255, .256, .265, 1, 1, 1.001, 1.01]), \
             patch.object(probe, "COVERED", set()), patch.object(probe, "TIMINGS", []), \
             patch.object(probe, "FAILURES", []), redirect_stdout(io.StringIO()) as output:
            connection.return_value.getresponse.return_value.status = 200
            for account in ("primary", "peer"):
                probe.Client(account).call("/api/auth/me", expected=(200,))
            resolve.assert_called_once_with("frontend.pfa.svc.cluster.local.", 80, type=probe.socket.SOCK_STREAM)
            self.assertEqual(connection.call_count, 2)
            connection.assert_called_with("10.43.0.2", timeout=6)
            self.assertEqual(connection.return_value.request.call_args.args[3]["Host"], "verginjose.cloud")
            self.assertIn("dns_ms=255.0 connect_ms=1.0 http_ms=9.0", output.getvalue())
            self.assertEqual(probe.FAILURES, ["slow /api/auth/me"])

    def test_dns_error_is_counted_and_next_lookup_recovers(self):
        probe.frontend_address.cache_clear()
        self.addCleanup(probe.frontend_address.cache_clear)
        with patch.object(probe.socket, "getaddrinfo", side_effect=[
                probe.socket.gaierror(), [(2, 1, 6, "", ("10.43.0.2", 80))]]), \
             patch.object(probe, "TIMINGS", []), patch.object(probe, "FAILURES", []), \
             redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(probe.socket.gaierror):
                probe.Client("primary").call("/api/auth/me")
            self.assertIn("status=0", output.getvalue())
            self.assertEqual(len(probe.TIMINGS), 1)
            self.assertEqual(probe.frontend_address(), "10.43.0.2")

    def test_homepage_timing_is_informational(self):
        with redirect_stdout(io.StringIO()) as output, patch.object(probe, "FAILURES", []), \
             patch.object(probe, "COVERED", set()), patch.object(probe, "TIMINGS", []):
            probe.record("/", "GET", 200, 2798.7)
            self.assertEqual(output.getvalue().strip(), "HTTP GET / status=200 ms=2798.7")
            self.assertEqual(probe.TIMINGS, [2798.7])
            self.assertIn("GET /", probe.COVERED)
            self.assertFalse(probe.FAILURES)
            probe.record("/manifest.webmanifest", "GET", 200, 201)
            self.assertEqual(probe.FAILURES, ["slow /manifest.webmanifest"])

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
