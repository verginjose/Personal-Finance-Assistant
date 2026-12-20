"""HTTP regressions against a local Command and disposable PostgreSQL fixture."""

import concurrent.futures
import csv
import json
import os
import random
import subprocess
import time
import unittest
import uuid
from decimal import Decimal
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

BASE = os.environ.get("VARAVU_TEST_COMMAND", "")
PG = os.environ.get("VARAVU_TEST_PG_CONTAINER", "")
QUERY = os.environ.get("VARAVU_TEST_QUERY", "")
QUERY_PG = os.environ.get("VARAVU_TEST_QUERY_PG_CONTAINER", "")


@unittest.skipUnless(BASE and PG, "requires disposable Command and PostgreSQL")
class LedgerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for endpoint in filter(None, (BASE, QUERY)):
            url = urlsplit(endpoint)
            if url.scheme != "http" or url.hostname != "127.0.0.1":
                raise ValueError("Test endpoints must use local HTTP")

    def sql(self, statement, container=PG):
        return subprocess.check_output(
            ["docker", "exec", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
             "-U", "postgres", "-d", "varavu_test", "-c", statement],
            text=True,
            timeout=15,
        ).strip()

    def request(self, method, path, actor, data=None, base=BASE, headers=None, prefix=None):
        if prefix is None:
            prefix = "/query" if base == QUERY else "/command"
        request = Request(
            base + prefix + path,
            method=method,
            headers={"X-User-Id": actor, "Content-Type": "application/json", **(headers or {})},
            data=json.dumps(data).encode() if data is not None else None,
        )
        try:
            response = urlopen(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            body = response.read()
            return response.status, json.loads(body) if body else None

    def group(self, size=2, currency="INR"):
        users = [str(uuid.uuid4()) for _ in range(size)]
        group = int(self.sql(
            "INSERT INTO groups.expense_groups (name,created_by,currency)"
            f" VALUES ('Synthetic test','{users[0]}','{currency}') RETURNING id"
        ))
        for index, user in enumerate(users):
            role = "ADMIN" if index == 0 else "MEMBER"
            self.sql(
                "INSERT INTO groups.group_members (group_id,user_id,name,status,role)"
                f" VALUES ({group},'{user}','Test member','ACCEPTED','{role}')"
            )
        return group, users

    def create_group_expense(self, group, payer, **overrides):
        return self.request("POST", f"/groups/{group}/expenses", payer, {
            "description": "Synthetic expense",
            "amount": "100.00",
            "paidBy": payer,
            **overrides,
        })

    def wait_for_fanout(self, expense, count):
        query = (
            "SELECT l.user_id, l.transaction_entry_id FROM groups.expense_transaction_links l "
            f"WHERE l.shared_expense_id={expense} AND EXISTS (SELECT 1 FROM finance.outbox_events "
            f"WHERE entity_id={expense} AND event_type='FANOUT' AND status='PROCESSED') ORDER BY l.user_id"
        )
        for _ in range(40):
            links = self.sql(query).splitlines()
            if len(links) == count:
                return [line.split("|") for line in links]
            time.sleep(0.15)
        self.fail(f"fanout did not finish for synthetic expense {expense}")

    def patch(self, user, entry_id, amount="70.00"):
        return self.request("PATCH", f"/entries/{entry_id}/amount?userId={user}", user, {"amount": amount})

    def snapshot_projection(self, expense, users):
        actors = ",".join(f"'{user}'" for user in users)
        return (
            self.sql(f"SELECT * FROM groups.shared_expenses WHERE id={expense}"),
            self.sql(f"SELECT * FROM groups.expense_splits WHERE shared_expense_id={expense} ORDER BY id"),
            self.sql(f"SELECT * FROM groups.expense_transaction_links WHERE shared_expense_id={expense} ORDER BY user_id"),
            self.sql(f"SELECT * FROM finance.transaction_entries WHERE user_id IN ({actors}) ORDER BY id"),
            self.sql(f"SELECT id,entity_id,event_type FROM finance.outbox_events WHERE user_id IN ({actors}) ORDER BY id"),
        )

    def test_offline_planning_replays_without_duplicate_rows_or_contributions(self):
        actor, other = [str(uuid.uuid4()) for _ in range(2)]

        def replay(owner, key, body):
            return self.request("POST", "/planning/replay", owner, body,
                                headers={"X-Idempotency-Key": f"varavu-planning:{key}"})

        create = {"type": "create_goal", "body": {
            "userId": actor, "name": "Synthetic goal", "targetAmount": "500.00", "currency": "INR",
        }}
        key = uuid.uuid4()
        status, goal = replay(actor, key, create)
        self.assertEqual(status, 201)
        self.assertEqual(replay(actor, key, create), (201, goal))
        self.assertEqual(replay(other, uuid.uuid4(), create)[0], 403)
        target = goal["id"]
        contribute = {"type": "contribute", "goal": target, "body": {"amount": "20.25", "currency": "INR"}}
        key = uuid.uuid4()
        self.assertEqual(replay(other, uuid.uuid4(), contribute)[0], 403)
        status, updated = replay(actor, key, contribute)
        self.assertEqual((status, updated["savedAmount"]), (200, 20.25))
        self.assertEqual(replay(actor, key, contribute), (200, updated))
        self.assertEqual(replay(actor, key, {**contribute, "body": {"amount": "30"}})[0], 409)
        self.assertEqual(self.sql(f"SELECT count(*) FROM finance.transaction_goal_allocations WHERE goal_id={target}"), "1")

        budget = {"type": "create_budget", "body": {
            "userId": actor, "expenseCategory": "GROCERIES", "budgetAmount": "1250.00",
            "currency": "INR", "period": "MONTHLY",
        }}
        key = uuid.uuid4()
        status, saved = replay(actor, key, budget)
        self.assertEqual(status, 201)
        self.assertEqual(replay(actor, key, budget), (201, saved))
        self.assertEqual(replay(actor, uuid.uuid4(), budget)[0], 409)

    def test_offline_amount_patch_checks_version_and_replays_original_ack(self):
        actor = str(uuid.uuid4())
        status, entry = self.request("POST", "/create", actor, {
            "userId": actor, "name": "Synthetic amount edit", "amount": "13.00",
            "currency": "INR", "type": "EXPENSE", "category": "GROCERIES",
        }, headers={"X-Idempotency-Key": f"varavu-offline:create:{uuid.uuid4()}"})
        self.assertEqual(status, 201)
        path = f"/entries/{entry['id']}/amount?userId={actor}"
        key = {"X-Idempotency-Key": f"varavu-offline:amount:{uuid.uuid4()}"}
        body = {"amount": "13.25"}
        self.assertEqual(self.request("PATCH", path, actor, body, headers=key)[0], 400)
        headers = {**key, "X-Entry-Version": entry["offlineAppliedVersion"]}
        status, result = self.request("PATCH", path, actor, body, headers=headers)
        self.assertEqual(status, 200)
        self.assertEqual(result["amount"], 13.25)
        self.assertEqual(result["name"], entry["name"])
        self.assertEqual(self.request("PATCH", path, actor, body, headers=headers), (status, result))
        stale = {**headers, "X-Idempotency-Key": f"varavu-offline:amount:{uuid.uuid4()}"}
        self.assertEqual(self.request("PATCH", path, actor, {"amount": "99"}, headers=stale)[0], 409)

    def test_observed_notification_mutation_is_scoped_and_replayable(self):
        actor, other = [str(uuid.uuid4()) for _ in range(2)]

        def notification(owner):
            return int(self.sql(
                "INSERT INTO finance.notifications (user_id,message)"
                f" VALUES ('{owner}','Synthetic notification') RETURNING id"
            ))

        def mutate(action, ids, suffix):
            return self.request(
                "PATCH", "/notifications", actor, {"action": action, "ids": ids},
                headers={"X-Idempotency-Key": f"varavu-notifications:{actor}:{suffix}"},
                prefix="",
            )

        observed, foreign, later = notification(actor), notification(other), notification(actor)
        status, inbox = self.request("GET", "/notifications", actor, prefix="")
        self.assertEqual((status, inbox["observedMutationProtocol"]), (200, 1))
        self.assertEqual(mutate("read", [observed, foreign], "read"), (200, {"affected": 1}))
        self.assertEqual(mutate("read", [foreign, observed], "read"), (200, {"affected": 1}))
        self.assertEqual(mutate("read", [later], "read")[0], 409)
        unread = self.sql(
            f"SELECT id FROM finance.notifications WHERE id IN ({observed},{foreign},{later})"
            " AND read_at IS NULL ORDER BY id"
        )
        self.assertEqual(unread.splitlines(), [str(foreign), str(later)])

        self.assertEqual(mutate("clear", [observed, foreign], "clear"), (200, {"affected": 1}))
        self.assertEqual(mutate("clear", [observed, foreign], "clear"), (200, {"affected": 1}))
        self.assertEqual(mutate("clear", [later], "clear")[0], 409)
        remaining = self.sql(
            f"SELECT id FROM finance.notifications WHERE id IN ({observed},{foreign},{later}) ORDER BY id"
        )
        self.assertEqual(remaining.splitlines(), [str(foreign), str(later)])

    def test_group_projection_is_read_only_from_personal_ledger(self):
        group, users = self.group()
        status, expense = self.create_group_expense(group, users[0])
        self.assertEqual(status, 201, expense)
        links = self.wait_for_fanout(expense["id"], 2)
        before = self.snapshot_projection(expense["id"], users)
        responses = [self.patch(owner, entry_id) for owner, entry_id in links]
        self.assertEqual(self.snapshot_projection(expense["id"], users), before)
        for status, error in responses:
            self.assertEqual(status, 400)
            self.assertIn("managed by a group expense", error["message"])

    def test_personal_amount_patch_and_atomic_bulk_delete(self):
        group, users = self.group()
        owner = users[0]
        status, expense = self.create_group_expense(group, owner)
        self.assertEqual(status, 201, expense)
        links = dict(self.wait_for_fanout(expense["id"], 2))
        entry_id = int(self.sql(
            "INSERT INTO finance.transaction_entries (user_id,name,amount,type,category,currency,created_at,recurring)"
            f" VALUES ('{owner}','Personal fixture',10,'EXPENSE','OTHERS','INR',now(),false) RETURNING id"
        ))
        status, result = self.patch(owner, entry_id, "15.00")
        self.assertEqual(status, 200, result)
        self.assertEqual(self.sql(f"SELECT amount FROM finance.transaction_entries WHERE id={entry_id}"), "15.00")

        before = self.snapshot_projection(expense["id"], users)
        status, error = self.request(
            "DELETE", f"/delete/{links[owner]}?userId={owner}", owner
        )
        self.assertEqual(status, 400, error)
        status, error = self.request(
            "POST", f"/delete/bulk?userId={owner}", owner, [entry_id, int(links[owner])]
        )
        self.assertEqual(status, 400, error)
        self.assertEqual(self.snapshot_projection(expense["id"], users), before)

    def test_group_category_edit_and_personal_patch_can_race_safely(self):
        group, users = self.group()
        status, expense = self.create_group_expense(group, users[0])
        self.assertEqual(status, 201, expense)
        links = dict(self.wait_for_fanout(expense["id"], 2))
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            edit = pool.submit(
                self.request, "PUT", f"/groups/{group}/expenses/{expense['id']}",
                users[0], {"expenseCategory": "GROCERIES"}
            )
            patch = pool.submit(self.patch, users[1], links[users[1]])
            self.assertEqual(edit.result()[0], 200)
            self.assertEqual(patch.result()[0], 400)
        self.assertEqual(self.sql(
            "SELECT amount,category FROM finance.transaction_entries "
            f"WHERE id IN ({','.join(links.values())}) ORDER BY id"
        ), "50.00|GROCERIES\n50.00|GROCERIES")

    def test_invalid_split_details_roll_back_expense(self):
        group, users = self.group(3)
        actor = users[0]
        def entry(user, value):
            return {"userId": user, "value": value}

        outsider = str(uuid.uuid4())
        invalid = [
            ("EXACT", [entry(actor, "40"), entry(actor, "60")]),
            ("EXACT", [entry(actor, "100"), entry(outsider, "0")]),
            ("EXACT", [entry(actor, "101"), entry(users[1], "-1")]),
            ("EXACT", [entry(actor, "100"), entry(users[1], "no amount")]),
            ("EXACT", [entry(actor, "100"), {"userId": users[1]}]),
            ("EXACT", [entry(actor, "100"), {"value": 0}]),
            ("EXACT", [entry(actor, "100.001")]),
            ("EXACT", [entry(actor, "1e2")]),
            ("EXACT", [entry(actor, "999999999999999999999999999999999")]),
            ("EXACT", []),
            ("PERCENTAGE", None),
            ("PERCENTAGE", [entry(actor, "100.001")]),
            ("SETTLEMENT", []),
            ("EQUAL", [entry(actor, "100")]),
        ]
        for split_type, details in invalid:
            with self.subTest(split_type=split_type, details=details):
                status, result = self.create_group_expense(
                    group, actor, splitType=split_type, splitDetails=details
                )
                self.assertEqual(status, 400, result)
        self.assertEqual(self.sql(
            f"SELECT count(*) FROM groups.shared_expenses WHERE group_id={group}"
        ), "0")
        self.assertEqual(self.sql(
            f"SELECT count(*) FROM finance.outbox_events WHERE user_id='{actor}'"
        ), "0")

    def test_split_conservation_and_rounding(self):
        group, users = self.group(3)
        actor = users[0]
        test_cases = [
            ("100.00", "EQUAL", None, ["33.34", "33.33", "33.33"]),
            ("0.01", "EQUAL", None, ["0.01", "0", "0"]),
            ("100.00", "PERCENTAGE", ["33.33", "33.33", "33.34"], ["33.33", "33.33", "33.34"]),
            ("0.01", "PERCENTAGE", ["0", "50", "50"], ["0", "0.01", "0"]),
            ("100.00", "EXACT", ["100.00"], ["100.00", "0", "0"]),
            ("9999999999.99", "PERCENTAGE", ["1.00", "33.33", "65.67"], None),
        ]
        rng = random.Random(231)
        for _ in range(12):
            amount = str(Decimal(rng.randint(1, 999999999999)).scaleb(-2))
            first, second = sorted(rng.choices(range(10001), k=2))
            parts = [str(Decimal(n).scaleb(-2)) for n in (first, second - first, 10000 - second)]
            test_cases.append((amount, "PERCENTAGE", parts, None))

        for amount, split_type, details, expected in test_cases:
            with self.subTest(amount=amount, split_type=split_type):
                status, result = self.create_group_expense(
                    group, actor, amount=amount, splitType=split_type, splitDetails=(
                        [{"userId": user, "value": value} for user, value in zip(users, details)]
                        if details is not None else None
                    )
                )
                self.assertEqual(status, 201, result)
                rows = self.sql(
                    "SELECT user_id, amount FROM groups.expense_splits "
                    f"WHERE shared_expense_id={result['id']} ORDER BY id"
                )
                shares = [(user, Decimal(value)) for user, value in
                          (row.split("|") for row in rows.splitlines())]
                self.assertEqual([user for user, _ in shares], users)
                values = [value for _, value in shares]
                self.assertTrue(all(value >= 0 for value in values))
                self.assertEqual(sum(values), Decimal(amount))
                if expected is not None:
                    self.assertEqual(values, list(map(Decimal, expected)))

    def test_equal_split_can_choose_participants(self):
        group, users = self.group(3)
        actor = users[0]
        status, expense = self.create_group_expense(
            group, actor, splitType="EQUAL", participants=[users[0], users[2]]
        )
        self.assertEqual(status, 201, expense)
        rows = self.sql(
            "SELECT user_id, amount FROM groups.expense_splits "
            f"WHERE shared_expense_id={expense['id']} ORDER BY id"
        )
        shares = [(user, Decimal(value)) for user, value in
                  (row.split("|") for row in rows.splitlines())]
        self.assertEqual([user for user, _ in shares], users)
        self.assertEqual([value for _, value in shares],
                         [Decimal("50.00"), Decimal("0"), Decimal("50.00")])

        status, result = self.create_group_expense(
            group, actor, splitType="EQUAL", participants=[str(uuid.uuid4())]
        )
        self.assertEqual(status, 400, result)
        status, result = self.create_group_expense(
            group, actor, splitType="PERCENTAGE", participants=[actor],
            splitDetails=[{"userId": actor, "value": "100"}],
        )
        self.assertEqual(status, 400, result)

    def test_group_amount_rejects_precision_and_overflow_before_storage(self):
        group, users = self.group()
        for amount in ("0.009", "10000000000.00", "1e2"):
            with self.subTest(amount=amount):
                status, result = self.create_group_expense(group, users[0], amount=amount)
                self.assertEqual(status, 400, result)
        self.assertEqual(self.sql(
            f"SELECT count(*) FROM groups.shared_expenses WHERE group_id={group}"
        ), "0")

    def test_accepted_expense_creator_payer_and_admin_permissions(self):
        group, users = self.group(4)
        admin, creator, payer, viewer = users
        status, expense = self.create_group_expense(
            group, creator, paidBy=payer,
            splitType="EXACT",
            splitDetails=[{"userId": payer, "value": "100.00"}],
        )
        self.assertEqual(status, 201, expense)
        self.assertEqual(expense["createdBy"], creator)
        self.wait_for_fanout(expense["id"], 1)
        path = f"/groups/{group}/expenses/{expense['id']}"
        for member in (viewer, str(uuid.uuid4())):
            self.assertEqual(self.request("PUT", path, member, {"expenseCategory": "GROCERIES"})[0], 403)
            self.assertEqual(self.request("DELETE", path, member)[0], 403)
        for member, category in zip((creator, payer, admin), ("GROCERIES", "RENT", "WATER")):
            with self.subTest(member=member):
                self.assertEqual(self.request("PUT", path, member, {"expenseCategory": category})[0], 200)
        self.assertEqual(self.request("DELETE", path, creator)[0], 200)

    def test_private_receipt_and_writes_require_accepted_membership(self):
        group, users = self.group(3)
        admin, invited, peer = users
        receipt = f"/api/storage/receipts/{admin}/synthetic-receipt.png"
        status, expense = self.create_group_expense(
            group, admin, receiptUrl=receipt, splitType="EXACT",
            splitDetails=[{"userId": admin, "value": "100.00"}],
        )
        self.assertEqual(status, 201, expense)
        self.wait_for_fanout(expense["id"], 1)
        path = f"/groups/{group}/expenses/{expense['id']}"
        storage = "/internal/storage-access?" + urlencode({"url": receipt})
        settle = f"/groups/{group}/settle?" + urlencode({"fromUserId": invited, "toUserId": admin})
        self.assertEqual(self.request("GET", storage, peer, prefix="")[0], 204)
        for membership in ("PENDING", "REJECTED"):
            self.sql(f"UPDATE groups.group_members SET status='{membership}', role='ADMIN' WHERE user_id='{invited}'")
            self.assertEqual(self.create_group_expense(group, invited)[0], 403)
            self.assertEqual(self.create_group_expense(group, admin, paidBy=invited)[0], 403)
            self.assertEqual(self.request("PUT", path, invited, {"expenseCategory": "GROCERIES"})[0], 403)
            self.assertEqual(self.request("DELETE", path, invited)[0], 403)
            self.assertEqual(self.request("POST", settle, invited, headers={"X-Idempotency-Key": str(uuid.uuid4())})[0], 403)
            self.assertEqual(self.request("GET", storage, invited, prefix="")[0], 404)
        self.assertEqual(self.request("DELETE", f"/groups/{group}/members/{peer}?settle=false", admin)[0], 200)
        self.assertEqual(self.request("GET", storage, peer, prefix="")[0], 404)
        self.assertEqual(self.create_group_expense(group, peer)[0], 403)

    def test_waiting_mutation_observes_membership_change_after_group_lock(self):
        group, users = self.group()
        admin, member = users
        with subprocess.Popen(
            ["docker", "exec", "-i", PG, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
             "-U", "postgres", "-d", "varavu_test"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as revocation, concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            try:
                revocation.stdin.write(
                    f"BEGIN; SELECT id FROM groups.expense_groups WHERE id={group} FOR UPDATE;\n"
                )
                revocation.stdin.flush()
                self.assertEqual(revocation.stdout.readline().strip(), str(group))
                mutation = pool.submit(self.create_group_expense, group, member)
                for _ in range(35):
                    blocked = self.sql(
                        "SELECT count(*) FROM pg_stat_activity "
                        "WHERE wait_event_type='Lock' AND query LIKE '%expense_groups%FOR UPDATE%'"
                    )
                    if blocked != "0":
                        break
                    time.sleep(0.05)
                self.assertNotEqual(blocked, "0", "write should wait at the group lock")
                revocation.stdin.write(f"DELETE FROM groups.group_members WHERE user_id='{member}'; COMMIT;\n")
                revocation.stdin.close()
                self.assertEqual(revocation.wait(timeout=5), 0)
                self.assertEqual(mutation.result(timeout=10)[0], 403)
                self.assertEqual(self.create_group_expense(group, admin)[0], 201)
            finally:
                if revocation.poll() is None:
                    revocation.terminate()

    @unittest.skipUnless(QUERY and QUERY_PG, "requires local Query with a deliberately stale read database")
    def test_group_queries_use_primary_membership_after_removal(self):
        group, users = self.group()
        admin, peer = users
        self.sql(
            f"INSERT INTO groups.expense_groups (id,name,created_by,currency) OVERRIDING SYSTEM VALUE"
            f" VALUES ({group},'Stale replica','{admin}','INR')",
            container=QUERY_PG,
        )
        self.sql(
            "INSERT INTO groups.group_members (group_id,user_id,name,status,role)"
            f" VALUES ({group},'{peer}','Test member','ACCEPTED','MEMBER')",
            container=QUERY_PG,
        )
        path = f"/groups/{group}/expenses"
        self.assertEqual(self.request("GET", path, peer, base=QUERY)[0], 200)
        self.assertEqual(self.request("DELETE", f"/groups/{group}/members/{peer}?settle=false", admin)[0], 200)
        self.assertEqual(self.request("GET", path, peer, base=QUERY)[0], 403)
        status, catalog = self.request("GET", "/groups", peer, base=QUERY)
        self.assertEqual(status, 200)
        self.assertNotIn(group, [entry["id"] for entry in catalog])

    def test_group_expenses_use_the_group_currency(self):
        group, users = self.group(currency="USD")
        owner = users[0]
        status, expense = self.create_group_expense(group, owner)
        self.assertEqual(status, 201, expense)
        self.assertEqual(expense["currency"], "USD")
        self.assertEqual(self.create_group_expense(group, owner, currency="INR")[0], 400)
        self.assertEqual(self.create_group_expense(group, owner, currency="JPY")[0], 400)
        self.assertEqual(self.request(
            "PUT", f"/groups/{group}", owner, {"name": "Synthetic test", "currency": "EUR"}
        )[0], 409)
        self.assertEqual(self.sql(f"SELECT DISTINCT currency FROM groups.shared_expenses WHERE group_id={group}"), "USD")

    def test_optimal_plan_settles_only_one_confirmed_payment_at_a_time(self):
        group, (a, b, c, d, e) = self.group(size=5)
        for payer, debtor, amount in [(c, a, "70"), (d, b, "60"), (e, a, "30")]:
            status, result = self.create_group_expense(
                group, payer, amount=amount, splitType="EXACT",
                splitDetails=[{"userId": debtor, "value": amount}],
            )
            self.assertEqual(status, 201, result)
        path = f"/groups/{group}/settle-plan"
        headers = {"X-Idempotency-Key": str(uuid.uuid4())}
        body = {"currency": "INR", "all": True, "payments": [
            {"fromUserId": a, "toUserId": c, "amount": "70.00"},
            {"fromUserId": a, "toUserId": e, "amount": "30.00"},
        ]}
        if QUERY:
            status, group_data = self.request("GET", f"/groups/{group}/balances?consistency=primary", a, base=QUERY)
            self.assertEqual(status, 200, group_data)
            self.assertCountEqual(
                [(p["fromUserId"], p["toUserId"], p["amount"]) for p in group_data["simplifiedDebts"]],
                [(a, c, 70), (a, e, 30), (b, d, 60)],
            )

        def submit(actor=a):
            return self.request("POST", path, actor, body, headers=headers)

        self.assertEqual(submit()[0], 400)
        body["all"] = False
        self.assertEqual(submit()[0], 400)
        body["payments"].pop()
        self.assertEqual(submit(b)[0], 403)
        body["payments"][0]["amount"] = "71"
        self.assertEqual(submit()[0], 409)
        self.assertEqual(self.sql(
            f"SELECT count(*) FROM groups.shared_expenses WHERE group_id={group} AND split_type='SETTLEMENT'"
        ), "0")
        body["payments"][0]["amount"] = "70"
        result = submit()
        self.assertEqual(result[0], 200, result)
        self.assertEqual(len(result[1]["settlementIds"]), 1)
        self.assertEqual(submit(), result)
        headers["X-Idempotency-Key"] = str(uuid.uuid4())
        self.assertEqual(submit()[0], 409)
        self.assertEqual(self.sql(
            f"SELECT count(*), sum(amount) FROM groups.shared_expenses WHERE group_id={group} AND split_type='SETTLEMENT'"
        ), "1|70.00")
        if QUERY:
            status, group_data = self.request("GET", f"/groups/{group}/balances?consistency=primary", a, base=QUERY)
            self.assertEqual(status, 200, group_data)
            self.assertCountEqual(
                [(p["fromUserId"], p["toUserId"], p["amount"]) for p in group_data["simplifiedDebts"]],
                [(a, e, 30), (b, d, 60)],
            )

    def test_parallel_settlement_and_key_replay_after_new_expense(self):
        group, users = self.group()
        owner, debtor = users
        self.assertEqual(self.create_group_expense(group, owner)[0], 201)
        path = f"/groups/{group}/settle?" + urlencode({"fromUserId": debtor, "toUserId": owner})
        key = {"X-Idempotency-Key": str(uuid.uuid4())}
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            calls = [pool.submit(self.request, "POST", path, debtor, headers=key) for _ in range(2)]
            concurrent_call = pool.submit(
                self.request, "POST", path, owner, headers={"X-Idempotency-Key": str(uuid.uuid4())}
            )
            first, second = (call.result() for call in calls)
            self.assertEqual(concurrent_call.result()[0], 200)
        self.assertEqual(first, second)
        self.assertEqual(first[0], 200)
        self.assertEqual(self.sql(
            f"SELECT count(*), sum(amount) FROM groups.shared_expenses WHERE group_id={group} AND split_type='SETTLEMENT'"
        ), "1|50.00")
        self.assertEqual(self.sql(f"""
            SELECT sum(change) FROM (
                SELECT paid_by AS user_id, amount AS change
                FROM groups.shared_expenses WHERE group_id={group}
                UNION ALL
                SELECT s.user_id, -s.amount FROM groups.expense_splits s
                JOIN groups.shared_expenses e ON e.id=s.shared_expense_id WHERE e.group_id={group}
            ) movement GROUP BY user_id ORDER BY user_id
        """), "0.00\n0.00")
        self.assertEqual(self.create_group_expense(group, owner)[0], 201)
        self.assertEqual(self.request("POST", path, debtor, headers=key), first)
        self.assertEqual(self.sql(
            f"SELECT count(*), sum(amount) FROM groups.shared_expenses WHERE group_id={group} AND split_type='SETTLEMENT'"
        ), "1|50.00")
        self.assertEqual(self.request("POST", path, debtor)[0], 400)
        reverse = f"/groups/{group}/settle?" + urlencode({"fromUserId": owner, "toUserId": debtor})
        self.assertEqual(self.request("POST", reverse, debtor, headers=key)[0], 409)

    def test_legacy_mixed_currency_is_reported_without_mutating_expenses(self):
        group, users = self.group(currency="USD")
        payer, debtor = users
        status, expense = self.create_group_expense(group, payer)
        self.assertEqual(status, 201, expense)
        self.wait_for_fanout(expense["id"], 2)
        self.sql(f"UPDATE groups.shared_expenses SET currency='INR' WHERE id={expense['id']}")
        before = self.snapshot_projection(expense["id"], users)
        self.assertEqual(self.create_group_expense(group, payer)[0], 409)
        settle = f"/groups/{group}/settle?" + urlencode({"fromUserId": debtor, "toUserId": payer})
        self.assertEqual(self.request(
            "POST", settle, debtor, headers={"X-Idempotency-Key": str(uuid.uuid4())}
        )[0], 409)
        if QUERY:
            status, details = self.request("GET", f"/groups/{group}", debtor, base=QUERY)
            self.assertEqual(status, 200, details)
            self.assertTrue(details["currencyConflict"])
            self.assertIsNone(details["currentUserNetBalance"])
            self.assertEqual(self.request("GET", f"/groups/{group}/balances", debtor, base=QUERY)[0], 409)
        self.assertEqual(self.snapshot_projection(expense["id"], users), before)


    def test_entry_idempotency_is_bound_to_operation_resource_and_payload(self):
        owner, peer = (str(uuid.uuid4()) for _ in range(2))
        body = {"userId": owner, "name": "Synthetic personal entry", "type": "EXPENSE",
                "category": "OTHERS", "amount": "10.00", "currency": "INR"}
        key = {"X-Idempotency-Key": str(uuid.uuid4())}
        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            calls = [pool.submit(self.request, "POST", "/create", owner, body, headers=key)
                     for _ in range(50)]
            replies = [call.result() for call in calls]
        result = replies[0]
        self.assertEqual(result[0], 201, result)
        self.assertTrue(all(reply == result for reply in replies))
        entry_id = result[1]["id"]
        self.assertEqual(self.sql(f"SELECT count(*) FROM finance.transaction_entries WHERE user_id='{owner}'"), "1")
        self.assertEqual(self.request("POST", "/create", owner, {**body, "amount": "20.00"}, headers=key)[0], 409)
        self.assertEqual(self.request("PUT", "/update", owner, {**body, "id": entry_id}, headers=key)[0], 409)
        self.assertEqual(self.request("DELETE", f"/delete/{entry_id}?userId={owner}", owner, headers=key)[0], 409)
        peer_result = self.request("POST", "/create", peer, {**body, "userId": peer}, headers=key)
        self.assertEqual(peer_result[0], 201, peer_result)
        self.assertNotEqual(peer_result[1]["id"], entry_id)
        self.assertEqual(self.patch(owner, entry_id)[0], 200)
        self.assertEqual(self.request("POST", "/create", owner, body, headers=key), result)
        self.assertEqual(self.request("DELETE", f"/delete/{entry_id}?userId={owner}", owner)[0], 200)
        self.assertEqual(self.request("POST", "/create", owner, body, headers=key), result)

    def test_bulk_mutations_and_offline_window_have_durable_outcomes(self):
        owner = str(uuid.uuid4())
        body = {"userId": owner, "name": "Synthetic entry", "type": "EXPENSE",
                "category": "OTHERS", "amount": "10.00", "currency": "INR"}
        create_key = {"X-Idempotency-Key": str(uuid.uuid4())}
        batch = [body, {**body, "name": "Synthetic second entry"}]
        response = self.request("POST", "/create/bulk", owner, batch, headers=create_key)
        self.assertEqual(response[0], 201, response)
        self.assertEqual(self.request("POST", "/create/bulk", owner, batch, headers=create_key), response)
        ids = [entry["id"] for entry in response[1]]
        delete_key = {"X-Idempotency-Key": str(uuid.uuid4())}
        path = f"/delete/bulk?userId={owner}"
        removed = self.request("POST", path, owner, ids, headers=delete_key)
        self.assertEqual(removed[0], 200, removed)
        self.assertEqual(self.request("POST", path, owner, ids, headers=delete_key), removed)
        self.assertEqual(self.request("POST", path, owner, ids[:1], headers=delete_key)[0], 409)

        offline_key = f"varavu-offline:create:{uuid.uuid4()}"
        headers = {"X-Idempotency-Key": offline_key}
        original = self.request("POST", "/create", owner, body, headers=headers)
        self.assertEqual(original[0], 201, original)
        self.sql(f"UPDATE finance.idempotency_records SET created_at=now() - interval '6 days', expires_at=now() + interval '24 days' "
                 f"WHERE user_id='{owner}' AND idempotency_key='{offline_key}'")
        self.assertEqual(self.request("POST", "/create", owner, body, headers=headers), original)
        self.sql(f"UPDATE finance.idempotency_records SET expires_at=now() - interval '1 day' "
                 f"WHERE user_id='{owner}' AND idempotency_key='{offline_key}'")
        self.assertEqual(self.request("POST", "/create", owner, body, headers=headers)[0], 409)
        self.assertEqual(self.sql(f"SELECT count(*) FROM finance.transaction_entries WHERE user_id='{owner}'"), "3")


    def test_receipt_confirmation_key_is_bound_to_destination(self):
        group, users = self.group()
        owner = users[0]
        key = {"X-Idempotency-Key": f"ocr-confirm:{uuid.uuid4()}"}
        payload = {"description": "Synthetic OCR confirmation", "amount": "30.00", "paidBy": owner}
        path = f"/groups/{group}/expenses"
        result = self.request("POST", path, owner, payload, headers=key)
        self.assertEqual(result[0], 201, result)
        self.wait_for_fanout(result[1]["id"], 2)
        self.assertEqual(self.request("POST", path, owner, payload, headers=key), result)
        self.assertEqual(self.request("POST", path, owner, {**payload, "amount": "40.00"}, headers=key)[0], 409)
        personal = {"name": "Synthetic OCR confirmation", "userId": owner, "amount": "30.00",
                    "type": "EXPENSE", "category": "OTHERS", "currency": "INR"}
        self.assertEqual(self.request("POST", "/create", owner, personal, headers=key)[0], 409)
        delete = f"{path}/{result[1]['id']}"
        delete_key = {"X-Idempotency-Key": str(uuid.uuid4())}
        removed = self.request("DELETE", delete, owner, headers=delete_key)
        self.assertEqual(removed[0], 200, removed)
        self.assertEqual(self.request("DELETE", delete, owner, headers=delete_key), removed)
        self.assertEqual(self.request("POST", path, owner, payload, headers=key), result)


    def test_splitwise_import_replays_the_initial_result(self):
        group, users = self.group()
        owner, peer = users
        csv = ("Date,Description,Category,Cost,Currency,Alex,Sam\n"
               "2026-06-01,Synthetic dinner,Dining out,30.50,INR,10.00,-10.00\n")
        body = {"csv": csv, "memberIds": users}
        key = {"X-Idempotency-Key": str(uuid.uuid4())}
        path = f"/groups/{group}/splitwise/import"
        result = self.request("POST", path, owner, body, headers=key)
        self.assertEqual(result, (200, {"alreadyImported": False, "imported": 1, "skipped": 0}))
        self.assertEqual(self.request("POST", path, owner, body, headers=key), result)
        self.assertEqual(self.request("POST", path, owner, {**body, "memberIds": [peer, owner]}, headers=key)[0], 409)
        self.assertEqual(self.sql(f"SELECT count(*) FROM groups.shared_expenses WHERE group_id={group}"), "1")


    def test_splitwise_admin_can_import_payment_between_other_members(self):
        group, users = self.group(size=3)
        admin, sender, recipient = users
        path = f"/groups/{group}"
        counterparties = urlencode({"fromUserId": sender, "toUserId": recipient})
        manual = self.request(
            "POST", f"{path}/settle?{counterparties}", admin,
            headers={"X-Idempotency-Key": str(uuid.uuid4())},
        )
        self.assertEqual(manual[0], 403, manual)

        csv = ("Date,Description,Category,Cost,Currency,Alex,Sam,Casey\n"
               "2026-06-01,Synthetic payment,Payment,10.00,INR,0.00,10.00,-10.00\n")
        body = {"csv": csv, "memberIds": users}
        status, result = self.request(
            "POST", f"{path}/splitwise/import", admin, body,
            headers={"X-Idempotency-Key": str(uuid.uuid4())},
        )
        self.assertEqual(status, 200, result)
        self.assertEqual(result["imported"], 1)
        self.assertEqual(self.sql(
            "SELECT e.paid_by, s.user_id, s.amount FROM groups.shared_expenses e "
            "JOIN groups.expense_splits s ON s.shared_expense_id=e.id "
            f"WHERE e.group_id={group} AND s.amount>0"
        ), f"{sender}|{recipient}|10.00")


    def test_splitwise_delete_releases_only_one_matching_row(self):
        group, users = self.group()
        owner = users[0]
        path = f"/groups/{group}"
        repeated = "2026-06-01,Synthetic dinner,Dining out,30.50,INR,10.00,-10.00\n"
        distinct = "2026-06-02,Synthetic taxi,Taxi,12.00,INR,6.00,-6.00\n"
        csv = "Date,Description,Category,Cost,Currency,Alex,Sam\n" + repeated * 2 + distinct
        body = {"csv": csv, "memberIds": users}

        def import_csv():
            return self.request(
                "POST", f"{path}/splitwise/import", owner, body,
                headers={"X-Idempotency-Key": str(uuid.uuid4())},
            )

        self.assertEqual(import_csv(), (200, {"alreadyImported": False, "imported": 3, "skipped": 0}))
        id_to_delete = self.sql(
            f"SELECT min(id) FROM groups.shared_expenses WHERE group_id={group}"
        )
        delete_key = {"X-Idempotency-Key": str(uuid.uuid4())}
        for _ in range(2):
            removed = self.request("DELETE", f"{path}/expenses/{id_to_delete}", owner, headers=delete_key)
            self.assertEqual(removed[0], 200, removed)
        status, preview = self.request("POST", f"{path}/splitwise/preview", owner, {"csv": csv})
        self.assertEqual(status, 200, preview)
        self.assertEqual(preview["newRows"], 1)
        self.assertEqual(import_csv(), (200, {"alreadyImported": False, "imported": 1, "skipped": 2}))
        self.assertEqual(import_csv(), (200, {"alreadyImported": True, "imported": 0, "skipped": 3}))

        taxi = self.sql(
            f"SELECT id FROM groups.shared_expenses WHERE group_id={group} AND description='Synthetic taxi'"
        )
        removed = self.request(
            "DELETE", f"{path}/expenses/{taxi}", owner,
            headers={"X-Idempotency-Key": str(uuid.uuid4())},
        )
        self.assertEqual(removed[0], 200, removed)
        self.assertEqual(import_csv(), (200, {"alreadyImported": False, "imported": 1, "skipped": 2}))

    def test_splitwise_reimport_adds_only_new_rows(self):
        group, users = self.group()
        owner = users[0]
        path = f"/groups/{group}/splitwise/import"
        body = {"memberIds": users}
        first = ("Date,Description,Category,Cost,Currency,Alex,Sam\n"
                 "2026-06-01,Synthetic dinner,Dining out,30.50,INR,10.00,-10.00\n"
                 "2026-06-02,Synthetic taxi,Cab,12.00,INR,6.00,-6.00\n")
        second = first + "2026-06-03,Synthetic coffee,Coffee and snacks,4.00,INR,2.00,-2.00\n"
        result = self.request("POST", path, owner, {**body, "csv": first},
                              headers={"X-Idempotency-Key": str(uuid.uuid4())})
        self.assertEqual(result, (200, {"alreadyImported": False, "imported": 2, "skipped": 0}))
        result = self.request("POST", path, owner, {**body, "csv": second},
                              headers={"X-Idempotency-Key": str(uuid.uuid4())})
        self.assertEqual(result, (200, {"alreadyImported": False, "imported": 1, "skipped": 2}))
        repeated = self.request("POST", path, owner, {**body, "csv": second},
                                headers={"X-Idempotency-Key": str(uuid.uuid4())})
        self.assertEqual(repeated, (200, {"alreadyImported": True, "imported": 0, "skipped": 3}))
        third = second + "\n2026-06-04,Total balance, , ,INR,0.00,0.00\n"
        result = self.request("POST", path, owner, {**body, "csv": third},
                              headers={"X-Idempotency-Key": str(uuid.uuid4())})
        self.assertEqual(result, (200, {"alreadyImported": True, "imported": 0, "skipped": 3}))
        self.assertEqual(self.sql(f"SELECT count(*) FROM groups.shared_expenses WHERE group_id={group}"), "3")


    def test_personal_amount_precision_and_currency_match_the_ledger_contract(self):
        owner = str(uuid.uuid4())
        data = {"userId": owner, "name": "Synthetic amount", "type": "EXPENSE",
                "category": "OTHERS", "amount": "0.10", "currency": "INR"}
        for amount in ("1e2", "NaN", "0.009", "10000000000.00", "+1.00", "1_0.00"):
            with self.subTest(amount=amount):
                self.assertEqual(self.request("POST", "/create", owner, {**data, "amount": amount})[0], 400)
        for currency in ("JPY", "KWD", "ZZZ", "12!"):
            with self.subTest(currency=currency):
                self.assertEqual(self.request("POST", "/create", owner, {**data, "currency": currency})[0], 400)
        for amount, expected in ((0.1, "0.10"), ("0.2", "0.20")):
            status, entry = self.request("POST", "/create", owner, {**data, "amount": amount})
            self.assertEqual(status, 201, entry)
            self.assertEqual(entry["amountDecimal"], expected)
        self.assertEqual(self.sql(f"SELECT count(*), sum(amount) FROM finance.transaction_entries WHERE user_id='{owner}'"),
                         "2|0.30")


    @unittest.skipUnless(QUERY and QUERY_PG, "requires local Query and its disposable read database")
    def test_reports_and_export_keep_native_currency_and_accounting_treatment(self):
        owner = str(uuid.uuid4())
        self.sql(
            "INSERT INTO auth.users (id,email,username,password,role,default_currency) "
            f"VALUES ('{owner}','{owner}@example.test','fixture-{owner[:8]}','synthetic','USER','USD')",
            container=QUERY_PG,
        )
        facts = [
            ("100.00", "INCOME", "SALARY", "STANDARD", "USD"),
            ("30.00", "EXPENSE", "GROCERIES", "STANDARD", "USD"),
            ("4.25", "INCOME", "GROCERIES", "REFUND", "USD"),
            ("0.75", "INCOME", "GROCERIES", "REIMBURSEMENT", "USD"),
            ("5.00", "EXPENSE", "RESTAURANTS", "STANDARD", "USD"),
            ("17.00", "EXPENSE", "SETTLEMENT", "STANDARD", "USD"),
            ("80.00", "EXPENSE", "OWN_ACCOUNT_TRANSFER", "TRANSFER", "USD"),
            ("20.00", "EXPENSE", "MUTUAL_FUNDS_SIP", "INVESTMENT", "USD"),
            ("10.00", "EXPENSE", "GOAL", "STANDARD", "USD"),
            ("0.10", "EXPENSE", "GROCERIES", "STANDARD", "INR"),
            ("0.20", "EXPENSE", "GROCERIES", "STANDARD", "INR"),
            ("2.00", "INCOME", "SALARY", "STANDARD", "INR"),
        ]
        for amount, kind, category, treatment, currency in facts:
            self.sql(
                "INSERT INTO finance.transaction_entries "
                "(user_id,name,amount,type,category,transaction_kind,currency,created_at,recurring) "
                f"VALUES ('{owner}','Synthetic report',{amount},'{kind}','{category}','{treatment}','{currency}',now(),false)",
                container=QUERY_PG,
            )
        status, summary = self.request("GET", f"/summary?userId={owner}", owner, base=QUERY)
        self.assertEqual(status, 200, summary)
        self.assertEqual((summary["currency"], summary["totalIncome"], summary["totalExpense"], summary["netBalance"]),
                         ("USD", 100, 30, 70))
        self.assertEqual([row["currency"] for row in summary["byCurrency"]], ["USD", "INR"])
        self.assertEqual(summary["byCurrency"][1]["totalExpense"], "0.30")
        status, chosen = self.request("GET", f"/summary?currency=INR&userId={owner}", owner, base=QUERY)
        self.assertEqual(status, 200, chosen)
        self.assertEqual((chosen["currency"], chosen["netBalance"]), ("INR", 1.7))

        for route in ("category-pie-chart", "timeline-chart", "comprehensive"):
            url = f"{QUERY}/query/analytics/{route}?currency=USD&userId={owner}"
            with urlopen(Request(url, headers={"X-User-Id": owner}), timeout=10) as response:
                chart = json.load(response)
            self.assertEqual(chart["currency"], "USD")
            if route == "category-pie-chart":
                self.assertEqual(dict(zip(chart["labels"], chart["datasets"][0]["data"])),
                                 {"GROCERIES": 25, "RESTAURANTS": 5})
            if route == "comprehensive":
                self.assertEqual(chart["totalExpense"], 30)

        with urlopen(Request(f"{QUERY}/query/entries/export?userId={owner}", headers={"X-User-Id": owner}), timeout=10) as response:
            rows = list(csv.DictReader(response.read().decode().splitlines()))
        expected = sorted((Decimal(amount), kind, category, treatment, currency)
                          for amount, kind, category, treatment, currency in facts)
        actual = sorted((Decimal(row["amount"]), row["type"], row["category"], row["transactionKind"], row["currency"])
                        for row in rows)
        self.assertEqual(actual, expected)

    def test_goal_and_budget_do_not_combine_currencies(self):
        owner = str(uuid.uuid4())
        status, goal = self.request("POST", "/goals", owner, {
            "userId": owner, "name": "Synthetic goal", "targetAmount": "200.00", "currency": "USD",
        })
        self.assertIn(status, (200, 201), goal)
        path = f"/goals/{goal['id']}/contribute?userId={owner}"
        self.assertEqual(self.request("PATCH", path, owner, {"amount": "10.00", "currency": "INR"})[0], 400)
        status, result = self.request("PATCH", path, owner, {"amount": "0.10"})
        self.assertEqual(status, 200, result)
        status, result = self.request("PATCH", path, owner, {"amount": "0.20"})
        self.assertEqual(status, 200, result)
        self.assertEqual(self.sql(f"SELECT saved_amount FROM finance.savings_goals WHERE id={goal['id']}"), "0.30")

        data = {"userId": owner, "name": "Synthetic spending", "type": "EXPENSE",
                "category": "GROCERIES", "amount": "10.00", "currency": "USD"}
        self.assertEqual(self.request("POST", "/create", owner, data)[0], 201)
        self.assertEqual(self.request("POST", "/create", owner, {**data, "currency": "INR"})[0], 201)
        status, budget = self.request("POST", "/budgets", owner, {
            "userId": owner, "expenseCategory": "GROCERIES", "budgetAmount": "100.00", "currency": "USD",
        })
        self.assertIn(status, (200, 201), budget)
        self.assertEqual(budget["spentAmount"], 10)


    def test_every_supported_currency_accepts_an_exact_maximum_personal_amount(self):
        owner = str(uuid.uuid4())
        for currency in ("INR", "USD", "EUR", "GBP", "AED", "AUD", "CAD", "CHF", "CNY", "SGD",
                         "HKD", "NZD", "SEK", "ZAR", "BRL", "MXN", "THB", "MYR", "PHP"):
            with self.subTest(currency=currency):
                status, entry = self.request("POST", "/create", owner, {
                    "userId": owner, "name": "Synthetic maximum", "type": "EXPENSE",
                    "category": "OTHERS", "amount": "9999999999.99", "currency": currency,
                })
                self.assertEqual(status, 201, entry)
                self.assertEqual((entry["currency"], entry["amountDecimal"]), (currency, "9999999999.99"))


    def test_concurrent_recoveries_keep_the_original_expense_cap(self):
        owner = str(uuid.uuid4())
        data = {"userId": owner, "name": "Synthetic original", "type": "EXPENSE",
                "category": "GROCERIES", "amount": "10.00", "currency": "USD"}
        status, expense = self.request("POST", "/create", owner, data)
        self.assertEqual(status, 201, expense)
        original = expense["id"]
        payload = {**data, "type": "INCOME", "amount": "6.00", "originalTransactionId": original}
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            expected = [pool.submit(self.request, "POST", "/create", owner, {
                **payload, "transactionKind": treatment,
            }) for treatment in ("REFUND", "REIMBURSEMENT")]
            self.assertEqual(sorted(response.result()[0] for response in expected), [201, 400])
        self.assertEqual(self.sql(
            f"SELECT sum(amount) FROM finance.transaction_entries WHERE original_transaction_id={original}"
        ), "6.00")
        self.assertEqual(self.patch(owner, original, "7.00")[0], 400)


    def test_offline_timestamp_and_version_contract(self):
        owner = str(uuid.uuid4())
        body = {"userId": owner, "name": "Offline at midnight", "type": "EXPENSE",
                "category": "OTHERS", "amount": "0.10", "currency": "INR",
                "createdAt": "2026-12-04T23:58:00+05:30"}
        key = {"X-Idempotency-Key": f"varavu-offline:create:{uuid.uuid4()}"}
        status, first = self.request("POST", "/create", owner, body, headers=key)
        self.assertEqual(status, 201, first)
        self.assertEqual(first["createdAt"], "2026-12-04T18:28:00Z")
        self.assertEqual(self.request("POST", "/create", owner, body, headers=key), (status, first))
        version = first["updatedAt"]
        update = {"X-Idempotency-Key": f"varavu-offline:update:{uuid.uuid4()}", "X-Entry-Version": version}
        payload = {**body, "id": first["id"], "name": "Device A"}
        status, edited = self.request("PUT", "/update", owner, payload, headers=update)
        self.assertEqual(status, 200, edited)
        self.assertEqual(edited["createdAt"], first["createdAt"])
        self.assertEqual(self.request("PUT", "/update", owner, payload, headers=update), (status, edited))
        stale = {**update, "X-Idempotency-Key": f"varavu-offline:update:{uuid.uuid4()}"}
        self.assertEqual(self.request("PUT", "/update", owner, {**payload, "name": "Device B"}, headers=stale)[0], 409)
        # An inaccurate device clock is allowed as the selected financial date,
        # but never supersedes the server-owned version precondition.
        self.assertEqual(self.request("PUT", "/update", owner, {**payload, "createdAt": "2099-01-01T00:00:00Z"}, headers=stale)[0], 409)
        self.assertEqual(self.request("PUT", "/update", owner, {**payload, "createdAt": "invalid"})[0], 400)
        self.assertEqual(self.sql(f"SELECT created_at FROM finance.transaction_entries WHERE id={first['id']}"), "2026-12-04 18:28:00")
        # Older versionless clients keep their arrival-order contract.
        self.assertEqual(self.request("PUT", "/update", owner, {**payload, "name": "Old app"})[0], 200)
        deletion = f"/delete/{first['id']}?userId={owner}"
        self.assertEqual(self.request("DELETE", deletion, owner)[0], 200)
        self.assertEqual(self.request("DELETE", deletion, owner)[0], 200)
        peer = str(uuid.uuid4())
        self.assertEqual(self.request("DELETE", f"/delete/{first['id']}?userId={peer}", peer)[0], 403)

    def test_group_revision_expiry_and_intended_date(self):
        group, users = self.group()
        owner = users[0]
        body = {"description": "Backdated offline expense", "amount": "30.00", "paidBy": owner,
                "expenseDate": "2026-12-04T23:58:00+05:30"}
        path = f"/groups/{group}/expenses"
        key = f"varavu-group:create:{uuid.uuid4()}"
        headers = {"X-Idempotency-Key": key}
        original = self.request("POST", path, owner, body, headers=headers)
        self.assertEqual(original[0], 201, original)
        expense = original[1]
        self.assertEqual(expense["expenseDate"], "2026-12-04T18:28:00Z")
        self.wait_for_fanout(expense["id"], 2)
        self.assertEqual(self.sql("SELECT DISTINCT t.created_at FROM finance.transaction_entries t "
                                 "JOIN groups.expense_transaction_links l ON l.transaction_entry_id=t.id "
                                 f"WHERE l.shared_expense_id={expense['id']}"), "2026-12-04 18:28:00")
        self.assertEqual(self.sql(f"SELECT expires_at-created_at FROM finance.idempotency_records WHERE idempotency_key='{key}'"), "30 days")
        resource = f"{path}/{expense['id']}"
        versioned = {"X-Idempotency-Key": f"varavu-group:update:{uuid.uuid4()}", "X-Expense-Revision": str(expense["revision"])}
        edited = self.request("PUT", resource, owner, {**body, "description": "Device A"}, headers=versioned)
        self.assertEqual(edited[0], 200, edited)
        self.assertEqual(edited[1]["revision"], expense["revision"] + 1)
        self.assertEqual(self.request("PUT", resource, owner, {**body, "description": "Device A"}, headers=versioned), edited)
        stale = {**versioned, "X-Idempotency-Key": f"varavu-group:update:{uuid.uuid4()}"}
        self.assertEqual(self.request("PUT", resource, owner, {**body, "description": "Device B"}, headers=stale)[0], 409)
        # Expired responses keep deduplication tombstones, even after outcome cleanup.
        self.sql(f"UPDATE finance.idempotency_records SET expires_at=now()-interval '1 day',response=NULL WHERE idempotency_key='{key}'")
        self.assertEqual(self.request("POST", path, owner, body, headers=headers)[0], 409)
        self.assertEqual(self.sql(f"SELECT count(*) FROM groups.shared_expenses WHERE group_id={group}"), "1")
        delete = {"X-Idempotency-Key": f"varavu-group:delete:{uuid.uuid4()}", "X-Expense-Revision": str(edited[1]["revision"])}
        removed = self.request("DELETE", resource, owner, headers=delete)
        self.assertEqual(removed[0], 200, removed)
        self.assertEqual(self.request("DELETE", resource, owner, headers=delete), removed)

    @unittest.skipUnless(QUERY, "requires disposable Query")
    def test_primary_snapshot_rejects_same_count_changes_and_is_scoped(self):
        owner, peer = str(uuid.uuid4()), str(uuid.uuid4())
        self.sql("INSERT INTO finance.transaction_entries(user_id,name,amount,type,currency,created_at,recurring) "
                 f"SELECT '{owner}','Snapshot fixture',1,'EXPENSE','INR','2026-12-04',false FROM generate_series(1,201)")
        path = f"/ledger/snapshot?userId={owner}"
        status, first = self.request("GET", path, owner, base=QUERY)
        self.assertEqual(status, 200, first)
        self.assertEqual(len(first["content"]), 200)
        self.assertIsNotNone(first["next"])
        # Read database is intentionally stale and empty for this account.
        self.assertEqual(self.request("GET", f"/entries?userId={owner}", owner, base=QUERY)[1]["content"], [])
        self.sql(f"UPDATE finance.transaction_entries SET deleted_at=now() WHERE id={first['content'][0]['id']}")
        self.sql("INSERT INTO finance.transaction_entries(user_id,name,amount,type,currency,created_at,recurring) "
                 f"VALUES('{owner}','Late backdated insert',1,'EXPENSE','INR','2025-01-01',false)")
        continuation = path + '&' + urlencode({"after": first["next"], "snapshot": first["snapshot"]})
        self.assertEqual(self.request("GET", continuation, owner, base=QUERY)[0], 409)
        self.assertEqual(self.request("GET", f"/ledger/snapshot?userId={peer}", peer, base=QUERY)[1]["content"], [])
        self.assertEqual(self.request("GET", path, peer, base=QUERY)[0], 403)

    @unittest.skipUnless(QUERY, "requires disposable Query")
    def test_primary_date_boundaries_reports_and_export(self):
        owner = str(uuid.uuid4())
        for amount, stamp in [("0.10", "2026-12-04T23:58:00+05:30"), ("0.20", "2026-12-04T18:29:59.999999Z"), ("5.00", "2026-12-04T18:30:00Z")]:
            status, row = self.request("POST", "/create", owner, {"userId": owner,"name":"Date fixture","amount":amount,"type":"EXPENSE","category":"OTHERS","currency":"INR","createdAt":stamp})
            self.assertEqual(status,201,row)
        params = urlencode({"userId":owner,"startDate":"2026-12-04","endDate":"2026-12-04","tzOffsetMinutes":330,"consistency":"primary"})
        status, summary = self.request("GET", "/summary?"+params, owner, base=QUERY)
        self.assertEqual(status,200,summary)
        self.assertEqual(Decimal(str(summary["totalExpense"])),Decimal("0.30"))
        status, rows = self.request("GET", "/entries?"+params, owner, base=QUERY)
        self.assertEqual(status,200,rows)
        self.assertEqual(rows["totalElements"],2)
        with urlopen(Request(f"{QUERY}/query/entries/export?userId={owner}&consistency=primary",headers={"X-User-Id":owner}),timeout=10) as response:
            rows=list(csv.DictReader(response.read().decode().splitlines()))
        self.assertIn("2026-12-04T18:28:00Z",[row["createdAt"] for row in rows])




if __name__ == "__main__":
    unittest.main()
