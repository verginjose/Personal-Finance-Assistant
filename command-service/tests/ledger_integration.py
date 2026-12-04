"""HTTP regressions against a local Command and disposable PostgreSQL fixture."""

import concurrent.futures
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

    def request(self, method, path, actor, data=None, base=BASE):
        request = Request(
            base + "/upsert" + path,
            method=method,
            headers={"X-User-Id": actor, "Content-Type": "application/json"},
            data=json.dumps(data).encode() if data is not None else None,
        )
        try:
            response = urlopen(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            body = response.read()
            return response.status, json.loads(body) if body else None

    def group(self, size=2):
        users = [str(uuid.uuid4()) for _ in range(size)]
        group = int(self.sql(
            "INSERT INTO groups.expense_groups (name,created_by,currency)"
            f" VALUES ('Synthetic test','{users[0]}','INR') RETURNING id"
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
        storage = "/storage-access?" + urlencode({"url": receipt})
        settle = f"/groups/{group}/settle?" + urlencode({"fromUserId": invited, "toUserId": admin})
        self.assertEqual(self.request("GET", storage, peer)[0], 204)
        for membership in ("PENDING", "REJECTED"):
            self.sql(f"UPDATE groups.group_members SET status='{membership}', role='ADMIN' WHERE user_id='{invited}'")
            self.assertEqual(self.create_group_expense(group, invited)[0], 403)
            self.assertEqual(self.create_group_expense(group, admin, paidBy=invited)[0], 403)
            self.assertEqual(self.request("PUT", path, invited, {"expenseCategory": "GROCERIES"})[0], 403)
            self.assertEqual(self.request("DELETE", path, invited)[0], 403)
            self.assertEqual(self.request("POST", settle, invited)[0], 403)
            self.assertEqual(self.request("GET", storage, invited)[0], 404)
        self.assertEqual(self.request("DELETE", f"/groups/{group}/members/{peer}?settle=false", admin)[0], 200)
        self.assertEqual(self.request("GET", storage, peer)[0], 404)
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


if __name__ == "__main__":
    unittest.main()
