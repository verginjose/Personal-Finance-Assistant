"""Offline checks for the staged workload and its aggregate verdict."""
import json
import random
import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import run_load_test as runner
import load_scenarios as scenarios


class LoadTest(unittest.IsolatedAsyncioTestCase):
    def test_expenses_are_deleted_by_their_creators(self):
        owners = {i: SimpleNamespace(headers=lambda i=i: {"owner": i}) for i in range(7)}
        group = scenarios.GroupState(0, list(owners.values()))
        group.group_id = 1
        group.expense_owners = owners

        def request(phase, path, method, headers):
            self.assertEqual(method, "DELETE")
            self.assertEqual(int(path.split("/")[-1]), headers["owner"])
            return 200, {}, {}

        scenarios.stage_group_deletes(SimpleNamespace(request=request), group,
                                      SimpleNamespace(status=lambda *args: None),
                                      None, random.Random(11))
        self.assertEqual(group.deleted, 5)
        self.assertEqual(len(group.expense_owners), 2)

    async def test_ocr_requires_a_matching_success_and_data(self):
        @asynccontextmanager
        async def get(url, headers, timeout):
            items = [
                {"payload": json.dumps({"receiptId": "a", "data": {"amount": 20}}),
                 "createdAt": "2026-01-01T00:00:01Z", "status": "SUCCESS"},
                {"payload": {"receiptId": "b"}, "status": "SUCCESS"},
                {"payload": {"receiptId": "other"}, "status": "FAILED"},
            ]
            yield SimpleNamespace(raise_for_status=lambda: None,
                                  json=AsyncMock(return_value={"items": items}))

        client = SimpleNamespace(base="", session=SimpleNamespace(get=get), timeout=1)
        result = await runner.check_receipts(client, [("a", "token", 1767225600),
                                                      ("b", "token", 1767225600)])
        self.assertEqual(result["completed"], 1)
        self.assertEqual(result["failed"], 1)
        self.assertEqual(result["p95_ms"], 1000)
        self.assertNotIn("token", json.dumps(result))

    async def test_background_and_scenario_both_affect_stage_verdict(self):
        args = runner.parse_args(["--out", "unused", "--ocr-rps", "0"])
        for status, passed, verdict in [(201, True, "PASS"), (429, True, "FAIL"),
                                        (201, False, "FAIL"), (0, True, "FAIL")]:
            stats = runner.Stats()
            stats.record("write", status, 42)
            stats.scheduled_seconds = 1
            with patch.object(runner, "run_stage", AsyncMock(return_value=stats)), \
                 patch.object(scenarios, "run", return_value={"passed": passed}):
                result = await runner.exercise(None, [], 100, [], args)
            self.assertEqual(result["verdict"], verdict)
            self.assertEqual(result["endpoints"]["write"]["mean"], 42)
            self.assertNotIn("password", json.dumps(result))

    def test_ocr_rps_accepts_up_to_five_and_last_flag_wins(self):
        args = runner.parse_args([
            "--stages", "100,200,300,400", "--ocr-rps", "1",
            "--stages", "100", "--ocr-rps", "5", "--out", "unused",
        ])
        self.assertEqual(args.stages, [100])
        self.assertEqual(args.ocr_rps, 5)
        with self.assertRaises(SystemExit):
            runner.parse_args(["--ocr-rps", "6", "--out", "unused"])
