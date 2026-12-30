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

        def journey(image, job):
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

    def test_three_failed_attempts_fail_job_and_second_journey_still_runs(self):
        calls = []

        def journey(image, job):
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

    def test_exclusive_run_rejects_overlap_and_releases_after_error(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(probe, "RECEIPTS_DIR", Path(tmp)):
            with self.assertRaises(probe.CheckError):
                with probe.exclusive_run():
                    with self.assertRaisesRegex(SystemExit, "already running"):
                        with probe.exclusive_run():
                            self.fail("overlapping run admitted")
                    raise probe.CheckError("aborted")
            with probe.exclusive_run():
                pass

    def test_auth_probes_run_once_across_retries_and_keep_failures(self):
        for rate_limited in (False, True):
            calls = []
            attempts = []

            class Client:
                email = name = password = "dummy"

                def call(self, path, **kwargs):
                    calls.append(path)
                    if path.endswith("/status"):
                        probe.COVERED.add("GET " + path)
                        return {"enabled": True}
                    if rate_limited and path == "/api/auth/register":
                        raise probe.CheckError("unexpected HTTP 429")
                    probe.COVERED.add("POST " + path)

            def journey(image, job):
                job.auth_once(Client())
                attempts.append(set(probe.COVERED))
                if len(attempts) == 1:
                    probe.FAILURES.append("transient")

            with patch.object(probe, "main", journey), patch.object(probe, "RUN", ""), \
                 patch.object(probe, "EXPECTED", probe.AUTH_ROUTES), patch.object(probe, "COVERED", set()), \
                 patch.object(probe, "FAILURES", []), patch.object(probe.time, "sleep"), \
                 redirect_stdout(io.StringIO()):
                probe.run_journeys()
                self.assertEqual(len(calls), 8)
                self.assertEqual(len(set(calls)), 8)
                self.assertEqual(attempts, [attempts[0]] * 3)
                if rate_limited:
                    self.assertNotIn("POST /api/auth/register", attempts[-1])
                    self.assertIn("duplicate registration", probe.FAILURES)
                else:
                    self.assertEqual(attempts[-1], probe.AUTH_ROUTES)
                    self.assertEqual(probe.FAILURES, [])

    def test_benchmark_failures_do_not_mask_fixture_errors_or_count_as_coverage(self):
        client = probe.Client("test")
        job = probe.JobChecks()
        with patch.object(probe, "FAILURES", []), patch.object(probe, "COVERED", set()), \
             patch.object(probe, "TIMINGS", []), patch.object(probe, "OCR_WARM_MIN", 1), \
             patch.object(probe, "OCR_WARM_MAX", 1), redirect_stdout(io.StringIO()) as output, \
             patch.object(probe, "list_receipt_images", return_value=[SOURCE.with_name("receipt.png")]), \
             patch.object(probe, "submit_and_wait", side_effect=[
                 (1, {"amount": 10}), probe.CheckError("statement processing failed"),
                 (1, {"amount": 10}), (1, {"amount": 99}),
             ]) as submit:
            probe.statement(client, False, True, job)
            self.assertIn("WARN ocr sample", output.getvalue())
            self.assertIn("warm_count=0", output.getvalue())
            self.assertFalse(client.benchmark)
            probe.record("/api/command/notifications", "GET", 200, 999, benchmark=True)
            self.assertEqual(probe.COVERED, set())
            self.assertEqual(probe.FAILURES, [])
            probe.statement(client, False, True, job)
            with self.assertRaisesRegex(probe.CheckError, "parsed amount mismatch"):
                probe.statement(client, False, True, job)
            self.assertEqual(submit.call_count, 4)

    def test_large_log_bodies_are_summarized_and_auth_tokens_hidden(self):
        with patch.object(probe, "TIMINGS", []), patch.object(probe, "COVERED", set()), \
             redirect_stdout(io.StringIO()) as output:
            probe.record("/api/query/entries/export", "GET", 200, 30,
                         req_body="é" * 9000, res_body="a" * 487799)
            probe.record("/api/auth/login", "POST", 200, 30, res_body="private-token")
            probe.record("/api/command/notifications/stream?ticket=private-ticket", "GET", 200, 30)
        text = output.getvalue()
        self.assertIn("status=200", text)
        self.assertIn("req=<omitted 18000B> res=<omitted 487799B>", text)
        self.assertNotIn("private-", text)
        self.assertLess(len(text), 1024)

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
                client.close.assert_called_once_with()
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
            client.close.assert_called_once_with()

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
                        "payload": json.dumps({"receiptId": self.last_id, "data": {"amount": "10" if self.last_id == "r-1" else "12.34"}}),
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
                probe.statement(client, False, image=True, job=probe.JobChecks())
                self.assertEqual(probe.FAILURES, [])
        self.assertEqual(client.uploads[0], "receipt.png")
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
            probe.statement(client, False, image=True, job=probe.JobChecks())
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

    def test_homepage_timing_is_informational(self):
        with redirect_stdout(io.StringIO()) as output, patch.object(probe, "FAILURES", []), \
             patch.object(probe, "COVERED", set()), patch.object(probe, "TIMINGS", []):
            probe.record("/", "GET", 200, 2798.7)
            self.assertEqual(output.getvalue().strip(),
                             "HTTP GET http://edge-router.pfa.svc.cluster.local:8080/ status=200 ms=2798.7")
            self.assertEqual(probe.TIMINGS, [2798.7])
            self.assertIn("GET /", probe.COVERED)
            self.assertFalse(probe.FAILURES)
            probe.record("/manifest.webmanifest", "GET", 200, 201)
            self.assertEqual(probe.FAILURES, ["slow /manifest.webmanifest"])

    def test_latency_and_full_url_logging(self):
        with redirect_stdout(io.StringIO()) as output, patch.object(probe, "FAILURES", []):
            probe.record("/api/command/delete/123?userId=secret", "DELETE", 200, 200)
            self.assertFalse(probe.FAILURES)
            probe.record("/api/command/delete/123?userId=secret", "DELETE", 200, 201)
            self.assertEqual(len(probe.FAILURES), 1)
            self.assertIn("http://edge-router.pfa.svc.cluster.local:8080/api/command/delete/123?userId=secret",
                          output.getvalue())

    def test_bad_totals_and_pages_fail(self):
        with self.assertRaises(probe.CheckError):
            probe.verify_read("summary", dict(totalIncome=10, totalExpense=4, netBalance=7))
        with self.assertRaises(probe.CheckError):
            probe.verify_read("entries", dict(content=[], numberOfElements=1, totalElements=1))

    def test_public_target_and_dns_and_network_policy(self):
        self.assertEqual(probe.TARGET, "http://edge-router.pfa.svc.cluster.local.:8080")
        self.assertEqual(probe.PUBLIC_TARGET, "https://verginjose.cloud")
        self.assertEqual(probe.PUBLIC_BUDGET_MS, 1500)
        self.assertEqual(probe.budget("/api/query/groups/1/expenses"), 200)
        self.assertEqual(probe._parse_target("https://verginjose.cloud"), ("https", "verginjose.cloud", 443))
        self.assertEqual(probe._parse_target("http://edge-router.pfa.svc.cluster.local.:8080"),
                         ("http", "edge-router.pfa.svc.cluster.local.", 8080))

        docs = list(yaml.safe_load_all((K8S / "apps/cluster-test.yaml").read_text()))
        netpol, = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "cluster-test-client"]
        self.assertEqual(netpol["spec"]["egress"], [
            {"to": [{"podSelector": {"matchLabels": {"app": "edge-router"}}}],
             "ports": [{"protocol": "TCP", "port": 8080}]},
            {"to": [{"ipBlock": {"cidr": "0.0.0.0/0"}}],
             "ports": [{"protocol": "TCP", "port": 443}]},
        ])
        cron, = [d["spec"] for d in docs if d["kind"] == "CronJob"]
        self.assertEqual(cron["jobTemplate"]["spec"]["template"]["spec"]["dnsConfig"],
                         {"options": [{"name": "ndots", "value": "1"}]})

        template = yaml.safe_load((K8S / "apps/canary-analysis.yaml").read_text())
        metric, = [metric for metric in template["spec"]["metrics"] if "job" in metric["provider"]]
        canary_pod = metric["provider"]["job"]["spec"]["template"]["spec"]
        self.assertEqual(canary_pod["dnsConfig"], {"options": [{"name": "ndots", "value": "1"}]})
        env = {item["name"]: item for item in canary_pod["containers"][0]["env"]}
        self.assertEqual(env["TARGET_URL"]["value"], "http://edge-router.pfa.svc.cluster.local.:8080")

    def test_client_keep_alive_pool_retry_and_stream_isolation(self):
        class FakeResponse:
            def __init__(self, body=b'{"ok": true}', status=200, will_close=False, headers=None):
                self._body = io.BytesIO(body)
                self.status = status
                self.will_close = will_close
                self._headers = headers or {}
                self._closed = False

            def getheader(self, name, default=""):
                return self._headers.get(name, default)

            def read(self, amt=-1):
                data = self._body.read(amt)
                if len(data) < amt or amt == -1:
                    self._closed = True
                return data

            def readline(self, limit=-1):
                return self._body.readline(limit)

            def isclosed(self):
                return self._closed

            def close(self):
                self._closed = True

        class FakeConnection:
            def __init__(self, behaviors):
                self.behaviors = behaviors
                self.requests = []
                self.closed = False

            def request(self, method, path, body, headers):
                self.requests.append((method, path, headers))

            def getresponse(self):
                action = self.behaviors.pop(0)
                if isinstance(action, Exception):
                    raise action
                return action

            def close(self):
                self.closed = True

        created = []
        plan = [
            [FakeResponse(), probe.http.client.RemoteDisconnected("closed")],
            [FakeResponse(), FakeResponse()],
        ]

        def fake_https(host, port, timeout=6, context=None):
            self.assertEqual((host, port, timeout), ("verginjose.cloud", 443, 6))
            conn = FakeConnection(plan.pop(0))
            created.append(conn)
            return conn

        client = probe.Client("pool-test")
        try:
            with patch.object(probe, "TARGET", "https://verginjose.cloud"), \
                 patch.object(probe.http.client, "HTTPSConnection", side_effect=fake_https), \
                 patch.object(probe, "FAILURES", []), \
                 patch.object(probe, "TIMINGS", []), \
                 redirect_stdout(io.StringIO()):
                # 1st call opens conn[0] and returns it to pool.
                self.assertEqual(client.call("/api/query/health"), {"ok": True})
                self.assertEqual(len(created), 1)
                self.assertEqual(len(client._pool), 1)

                # 2nd call reuses conn[0], hits RemoteDisconnected, retries once on conn[1].
                self.assertEqual(client.call("/api/query/health"), {"ok": True})
                self.assertEqual(len(created), 2)
                self.assertTrue(created[0].closed)
                self.assertEqual(len(client._pool), 1)

                # 3rd call reuses conn[1] without opening a new socket.
                self.assertEqual(client.call("/api/query/health"), {"ok": True})
                self.assertEqual(len(created), 2)
                self.assertEqual(len(client._pool), 1)
        finally:
            client.close()
        self.assertTrue(created[1].closed)
        self.assertEqual(len(client._pool), 0)

    def test_client_closes_will_close_and_stream_connections(self):
        class FakeResponse:
            def __init__(self, body=b'{"ok": true}', status=200, will_close=False, headers=None):
                self._body = io.BytesIO(body)
                self.status = status
                self.will_close = will_close
                self._headers = headers or {}
                self._closed = False

            def getheader(self, name, default=""):
                return self._headers.get(name, default)

            def read(self, amt=-1):
                data = self._body.read(amt)
                if len(data) < amt or amt == -1:
                    self._closed = True
                return data

            def readline(self, limit=-1):
                return self._body.readline(limit)

            def isclosed(self):
                return self._closed

            def close(self):
                self._closed = True

        class FakeConnection:
            def __init__(self, resp):
                self.resp = resp
                self.closed = False
                self.headers = None

            def request(self, method, path, body, headers):
                self.headers = headers

            def getresponse(self):
                return self.resp

            def close(self):
                self.closed = True

        created = []
        responses = [
            FakeResponse(will_close=True),
            FakeResponse(body=b"event: ping\n\n", headers={"Content-Type": "text/event-stream"}),
        ]

        def fake_https(host, port, timeout=6, context=None):
            conn = FakeConnection(responses.pop(0))
            created.append(conn)
            return conn

        client = probe.Client("close-test")
        try:
            with patch.object(probe, "TARGET", "https://verginjose.cloud"), \
                 patch.object(probe.http.client, "HTTPSConnection", side_effect=fake_https), \
                 patch.object(probe, "FAILURES", []), \
                 patch.object(probe, "TIMINGS", []), \
                 redirect_stdout(io.StringIO()):
                self.assertEqual(client.call("/api/query/health"), {"ok": True})
                self.assertTrue(created[0].closed)
                self.assertEqual(created[0].headers["Connection"], "keep-alive")
                self.assertEqual(len(client._pool), 0)

                client.call("/api/command/notifications/stream?ticket=abc", stream=True)
                self.assertTrue(created[1].closed)
                self.assertEqual(created[1].headers["Connection"], "close")
                self.assertEqual(len(client._pool), 0)
        finally:
            client.close()

    def test_prometheus_scrapes_coredns_with_matching_network_policy(self):
        root = K8S.parent
        prom_source = yaml.safe_load((root / "observability/prometheus/prometheus.yml").read_text())
        prom_cm = yaml.safe_load((K8S / "config/infra/prometheus-config.yaml").read_text())
        prom_rendered = yaml.safe_load(prom_cm["data"]["prometheus.yml"])
        source_job = next(j for j in prom_source["scrape_configs"] if j["job_name"] == "coredns")
        rendered_job = next(j for j in prom_rendered["scrape_configs"] if j["job_name"] == "coredns")
        self.assertEqual(source_job, rendered_job)
        self.assertEqual(source_job["static_configs"],
                         [{"targets": ["kube-dns.kube-system.svc.cluster.local:9153"]}])

        policies = {d["metadata"]["name"]: d["spec"]
                    for d in yaml.safe_load_all((K8S / "apps/network-policies.yaml").read_text())}
        egress = policies["prometheus-ingress"]["egress"]
        self.assertTrue(any(
            any(
                target.get("namespaceSelector", {}).get("matchLabels", {})
                .get("kubernetes.io/metadata.name") == "kube-system"
                and target.get("podSelector", {}).get("matchLabels", {})
                .get("k8s-app") == "kube-dns"
                for target in rule.get("to", [])
            )
            and any(p == {"protocol": "TCP", "port": 9153} for p in rule.get("ports", []))
            for rule in egress
        ))

        coredns_cm = yaml.safe_load((K8S / "infrastructure/coredns-custom.yaml").read_text())
        self.assertEqual(coredns_cm["data"]["forward.override"].strip(), "forward . 1.1.1.1 8.8.8.8")
        server_block = coredns_cm["data"]["tailscale-nxdomain.server"]
        self.assertIn("tail2d69d0.ts.net:53", server_block)
        self.assertIn("prometheus :9153", server_block)
        self.assertIn("rcode NXDOMAIN", server_block)

    def test_external_egress_workloads_avoid_ndots5_and_brevo_dns_polling(self):
        brevo_docs = list(yaml.safe_load_all((K8S / "optional/brevo-egress/proxy.yaml").read_text()))
        service_entry = next(d for d in brevo_docs if d["kind"] == "ServiceEntry")
        self.assertEqual(service_entry["metadata"]["name"], "brevo-api")
        self.assertEqual(service_entry["spec"]["resolution"], "NONE")

        expected_dns = {"options": [{"name": "ndots", "value": "1"}]}
        for rel, kind in [
            ("optional/brevo-egress/proxy.yaml", "Deployment"),
            ("a1/optional/cloudflared.yaml", "Deployment"),
            ("system/vector.yaml", "DaemonSet"),
            ("ci/runner.yaml", "Deployment"),
            ("optional/grafana-cloud/alloy.yaml", "Deployment"),
        ]:
            docs = list(yaml.safe_load_all((K8S / rel).read_text()))
            workload = next(d for d in docs if d["kind"] == kind)
            template = workload["spec"]["template"]
            self.assertEqual(template["spec"]["dnsConfig"], expected_dns, rel)

    def test_public_edge_uses_public_target_and_1500ms_budget(self):
        with patch.object(probe, "Client") as client_type, \
             patch.object(probe, "FAILURES", []), \
             redirect_stdout(io.StringIO()):
            pub = client_type.return_value
            pub.call.side_effect = [b"<html>Varavu</html>", {"status": "UP"}]
            probe.public_edge()
            client_type.assert_called_once_with("public", target=probe.PUBLIC_TARGET)
            self.assertEqual(pub.call.call_args_list[0].args, ("/",))
            self.assertEqual(pub.call.call_args_list[0].kwargs, {"raw": True, "track_coverage": False})
            self.assertEqual(pub.call.call_args_list[1].args, ("/api/query/health",))
            self.assertEqual(pub.call.call_args_list[1].kwargs,
                             {"limit_ms": 1500, "track_coverage": False})
            pub.close.assert_called_once_with()

        with patch.object(probe, "FAILURES", []), \
             patch.object(probe, "COVERED", set()), \
             patch.object(probe, "TIMINGS", []), \
             redirect_stdout(io.StringIO()) as output:
            probe.record("/api/query/health", "GET", 200, 500.0,
                         limit_override=1500, track_coverage=False, target=probe.PUBLIC_TARGET)
            self.assertIn("WARN GET https://verginjose.cloud/api/query/health status=200 ms=500.0 limit_ms=1500",
                          output.getvalue())
            self.assertEqual(probe.FAILURES, [])
            self.assertEqual(probe.COVERED, set())
            probe.record("/api/query/health", "GET", 200, 1501.0,
                         limit_override=1500, track_coverage=False, target=probe.PUBLIC_TARGET)
            self.assertEqual(probe.FAILURES, ["slow /api/query/health"])
            self.assertEqual(probe.COVERED, set())

    def test_client_logs_full_request_and_response_bodies(self):
        class FakeResponse:
            def __init__(self, body, status=200):
                self._body = io.BytesIO(body)
                self.status = status
                self.will_close = True
                self._closed = False

            def getheader(self, name, default=""):
                return ""

            def read(self, amt=-1):
                data = self._body.read(amt)
                if len(data) < amt or amt == -1:
                    self._closed = True
                return data

            def isclosed(self):
                return self._closed

            def close(self):
                self._closed = True

        class FakeConnection:
            def __init__(self, resp):
                self.resp = resp

            def request(self, method, path, body, headers):
                pass

            def getresponse(self):
                return self.resp

            def close(self):
                pass

        png = b"\x89PNG\r\n\x1a\n1234"
        responses = [
            FakeResponse(b'{"id": 42, "amount": 10}', status=201),
            FakeResponse(b'{"error": "boom"}', status=500),
            FakeResponse(png, status=200),
            FakeResponse(b'{"ok": true}', status=200),
            FakeResponse(b'{"error": "Unauthorized"}', status=401),
            FakeResponse(b'{"error": "Unauthorized"}', status=401),
            FakeResponse(b'{"ok": true}', status=200),
        ]
        client = probe.Client("payload-log-test", target="https://verginjose.cloud")
        try:
            with patch.object(probe.http.client, "HTTPSConnection",
                              side_effect=lambda *a, **kw: FakeConnection(responses.pop(0))), \
                 patch.object(probe, "LAST_WRITE", 0), \
                 patch.object(probe, "FAILURES", []), \
                 patch.object(probe, "TIMINGS", []), \
                 redirect_stdout(io.StringIO()) as output:
                self.assertEqual(client.call("/api/command/create", {"amount": 10}),
                                 {"id": 42, "amount": 10})
                with self.assertRaises(probe.CheckError):
                    client.call("/api/query/groups/9/expenses")
                self.assertEqual(client.call("/api/storage/pic.png", raw=True), png)
                self.assertEqual(client.call("/api/auth/login",
                                             secret_data={"email": "a@example.invalid", "password": "pw"}),
                                 {"ok": True})
                self.assertEqual(client.call("/api/auth/me", expected=(401, 403)), 401)
                self.assertIsNone(client.call("/api/auth/me", allow_missing=True))
                self.assertEqual(client.call("/api/command/groups/1/expenses/2", method="PUT",
                                             data={"amount": 5}, expected=(200, 404)), 200)
        finally:
            client.close()

        lines = output.getvalue().splitlines()
        self.assertTrue(lines[0].startswith("HTTP "), lines[0])
        self.assertIn("https://verginjose.cloud/api/command/create", lines[0])
        self.assertIn('req={"amount": 10}', lines[0])
        self.assertIn('res={"id": 42, "amount": 10}', lines[0])
        self.assertNotIn("expected=true", lines[0])
        self.assertTrue(lines[1].startswith("ERROR "), lines[1])
        self.assertIn("status=500", lines[1])
        self.assertNotIn("expected=true", lines[1])
        self.assertIn('res={"error": "boom"}', lines[1])
        self.assertTrue(lines[2].startswith("HTTP "), lines[2])
        self.assertIn(f"res=<binary {len(png)}B>", lines[2])
        self.assertTrue(lines[3].startswith("HTTP "), lines[3])
        self.assertIn("req=<auth-body>", lines[3])
        self.assertNotIn("pw", lines[3])
        self.assertTrue(lines[4].startswith("HTTP "), lines[4])
        self.assertIn("status=401 expected=true", lines[4])
        self.assertIn('res={"error": "Unauthorized"}', lines[4])
        self.assertTrue(lines[5].startswith("HTTP "), lines[5])
        self.assertIn("status=401 expected=true", lines[5])
        self.assertIn('res={"error": "Unauthorized"}', lines[5])
        self.assertTrue(lines[6].startswith("HTTP "), lines[6])
        self.assertIn("status=200", lines[6])
        self.assertNotIn("expected=true", lines[6])

    def test_stale_read_must_recover_twice(self):
        with patch.object(probe.time, "sleep"), redirect_stdout(io.StringIO()):
            values = iter([True, False, True, True])
            probe.eventually("test", lambda: next(values))
            self.assertEqual(list(values), [])
            with self.assertRaises(probe.CheckError):
                probe.eventually("test", lambda: False)
