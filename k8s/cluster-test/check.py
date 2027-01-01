"""Bounded Cluster Test checks. Summarizes large synthetic payloads before logging."""
import base64
import datetime as dt
import fcntl
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import random
import re
import resource
import ssl
import threading
from concurrent.futures import ThreadPoolExecutor
import sys
import time
import uuid
from contextlib import ExitStack, contextmanager
from http.cookies import SimpleCookie
from urllib.parse import urlsplit

START = time.monotonic()
NOW = dt.datetime.now(dt.timezone(dt.timedelta(hours=5, minutes=30)))
DAY = NOW.date()
RUN = uuid.uuid4().hex[:10]
SEED = os.environ["SEED"].encode()
TARGET = os.environ.get("TARGET_URL", "http://edge-router.pfa.svc.cluster.local.:8080")
PUBLIC_TARGET = os.environ.get("PUBLIC_TARGET_URL", "https://verginjose.cloud")
PUBLIC_BUDGET_MS = 1500
TIMINGS = []
COVERED = set()
EXPECTED = set(Path(__file__).with_name("routes.txt").read_text().splitlines())
LAST_WRITE = 0
LOCK = threading.Lock()
RECEIPTS_DIR = Path(os.environ.get("RECEIPTS_DIR", "/receipts"))
IMAGE_MIMES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
OCR_WARM_MIN = int(os.environ.get("OCR_WARM_MIN", "10"))
OCR_WARM_MAX = int(os.environ.get("OCR_WARM_MAX", "20"))
JOURNEY_ATTEMPTS = 3
RECOVERY_POST_PROBES = {
    "POST /api/auth/register/otp",
    "POST /api/auth/password/forgot",
    "POST /api/auth/password/verify-otp",
    "POST /api/auth/password/reset",
    "POST /api/auth/recovery/enroll",
    "POST /api/auth/recovery/verify",
}


def budget(path):
    if path.startswith("/api/query/") and time.monotonic() - LAST_WRITE < 1:
        return 500  # Replica WAL wait on read-after-write requests.
    if path.startswith(("/api/auth/login", "/api/auth/register", "/api/auth/change-password", "/api/auth/password/", "/api/auth/recovery/")):
        return 1500
    if path.startswith(("/api/storage/", "/api/bill/", "/api/receipt/", "/api/profile/",
                        "/api/command/notifications/stream")):
        return 1000
    if path.startswith("/api/query/analytics/") or path.startswith("/api/query/entries/export"):
        return 500
    return 200


def _parse_target(target):
    parsed = urlsplit(target if "://" in target else "http://" + target)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError(f"unsupported TARGET_URL scheme or host: {scheme!r}")
    port = parsed.port or (443 if scheme == "https" else 80)
    return scheme, parsed.hostname, port


def _target_origin(target):
    scheme, host, port = _parse_target(target)
    default_port = 443 if scheme == "https" else 80
    host = host.rstrip(".")
    return f"{scheme}://{host}" if port == default_port else f"{scheme}://{host}:{port}"


def _format_payload(payload):
    if not payload:
        return None
    if isinstance(payload, bytes):
        if payload.startswith((b"\x89PNG", b"\xff\xd8", b"RIFF")):
            return f"<binary {len(payload)}B>"
        try:
            text = payload.decode("utf-8")
        except UnicodeDecodeError:
            return f"<binary {len(payload)}B>"
    else:
        text = str(payload)
    return text.replace("\r", "").replace("\n", "\\n")


def log_body(text):
    # A single oversized JSON entry can cause Loki to reject the Vector push.
    size = len(text.encode("utf-8"))
    return text if size <= 16 * 1024 else f"<omitted {size}B>"


def record(path, method, status, elapsed, limit_override=None, track_coverage=True, target=None,
           req_body=None, res_body=None, expected_non_2xx=False, failed=False, benchmark=False):
    route = path.split("?")[0]
    if route.startswith("/api/storage/"):
        route = "/api/storage/:object"
    route = re.sub(r"/(?:[0-9]+|[0-9a-f-]{36})(?=/|$)", "/:id", route)
    if method == "GET" and route == "/":
        limit = None
    elif limit_override is not None:
        limit = limit_override
    else:
        limit = budget(path)
    slow = limit is not None and elapsed > limit
    url = _target_origin(target or TARGET) + path
    url = re.sub(r"([?&]ticket=)[^&]*", r"\1[REDACTED]", url)
    if route in {"/api/auth/login", "/api/auth/refresh", "/api/auth/stream-ticket"} and res_body:
        res_body = "<auth-body>"
    extra = ""
    if req_body is not None:
        extra += f" req={log_body(req_body)}"
    if res_body is not None:
        extra += f" res={log_body(res_body)}"
    with LOCK:
        TIMINGS.append(elapsed)
        if track_coverage and not benchmark:
            signature = method + " " + route
            if (200 <= status < 300 or (signature == "POST /api/auth/register" and status == 400)
                    or (signature == "POST /api/bill/batch-process/:id" and status == 415
                        and expected_non_2xx and not failed)
                    or (signature in RECOVERY_POST_PROBES and expected_non_2xx and not failed)):
                COVERED.add(signature)
        if slow and not benchmark:
            FAILURES.append("slow " + route)
        level = "ERROR" if failed else "SLOW" if slow else "WARN" if limit is not None and elapsed > 200 else "HTTP"
        if benchmark and (slow or failed):
            level = "WARN"
        expected_tag = " expected=true" if expected_non_2xx else ""
        suffix = "" if limit is None else f" limit_ms={limit}"
        print(level, method, url, f"status={status}{expected_tag} ms={elapsed:.1f}{suffix}{extra}")

FAILURES = []


class CheckError(Exception):
    pass


def require(ok, message):
    if not ok:
        raise CheckError(message)


def check(label, action, *args):
    previous = len(FAILURES)
    try:
        action(*args)
        print("PASS" if previous == len(FAILURES) else "FAILED STEP", label)
    except Exception as exc:
        FAILURES.append(label)
        print("FAIL", label, str(exc) if isinstance(exc, CheckError) else type(exc).__name__)


class UploadLimited(CheckError):
    def __init__(self, delay):
        super().__init__("HTTP 429")
        self.delay = max(1, int(delay)) if delay and delay.isdigit() else 1


class Client:
    def __init__(self, slot, target=None):
        self.name = "probe_" + hmac.digest(SEED, slot.encode(), "sha256").hex()[:12]
        self.email = self.name + "@example.invalid"
        self.password = hmac.digest(SEED, self.email.encode(), "sha256").hex()
        self.alternate = hmac.digest(SEED, (self.email + "-rotate").encode(), "sha256").hex()
        self.token = self.refresh = ""
        self.benchmark = False
        self._target = target
        self._pool = []
        self._pool_lock = threading.Lock()
        self._closed = False
        self._ssl_context = ssl.create_default_context()

    def _open_connection(self):
        scheme, host, port = _parse_target(self._target or TARGET)
        if scheme == "https":
            return http.client.HTTPSConnection(host, port, timeout=6, context=self._ssl_context)
        return http.client.HTTPConnection(host, port, timeout=6)

    def _acquire(self, stream):
        if stream:
            return self._open_connection(), False
        with self._pool_lock:
            if self._pool:
                return self._pool.pop(), True
        return self._open_connection(), False

    def _release(self, connection):
        with self._pool_lock:
            if not self._closed:
                self._pool.append(connection)
                return
        connection.close()

    def close(self):
        with self._pool_lock:
            self._closed = True
            connections = self._pool
            self._pool = []
        for connection in connections:
            connection.close()

    def call(self, path, data=None, method=None, key=None, raw=False, upload=None,
             allow_missing=False, stream=False, expected=None, limit_ms=None, track_coverage=True,
             secret_data=None):
        global LAST_WRITE
        headers = {
            "Host": "verginjose.cloud",
            "User-Agent": "VaravuClusterTest/1",
            "Connection": "close" if stream else "keep-alive",
        }
        if self.token and not stream:
            headers["Authorization"] = "Bearer " + self.token
        if key:
            headers["X-Idempotency-Key"] = key
        body = None
        req_log = None
        res_log = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            req_log = json.dumps(data)
            body = req_log.encode()
        elif secret_data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(secret_data).encode()
            req_log = "<auth-body>"
        if upload:
            name, mime, content = upload
            headers["Content-Type"] = "multipart/form-data; boundary=probe"
            req_log = _format_payload(content) if mime.startswith("text/") else f"<upload {mime} {len(content)}B>"
            body = (f'--probe\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                    f'Content-Type: {mime}\r\n\r\n').encode() + content + b"\r\n--probe--\r\n"
        method = method or ("POST" if body else "GET")
        status = 0
        expected_non_2xx = False
        failed = True
        response = None
        reusable = False
        connection, reused = self._acquire(stream)
        start = time.monotonic()
        try:
            for attempt in (0, 1):
                try:
                    connection.request(method, path, body, headers)
                    response = connection.getresponse()
                    break
                except (http.client.RemoteDisconnected, http.client.CannotSendRequest,
                        http.client.BadStatusLine, BrokenPipeError, ConnectionResetError):
                    connection.close()
                    if not reused or attempt == 1 or (self.benchmark and upload):
                        raise
                    connection = self._open_connection()
                    reused = False
            status = response.status
            if expected is not None:
                body_preview = response.read(65537)
                res_log = _format_payload(body_preview)
                reusable = (not stream and len(body_preview) <= 65536
                            and not response.will_close and response.isclosed())
                if status in expected:
                    failed = False
                    expected_non_2xx = not (200 <= status < 300)
                require(status in expected, f"unexpected HTTP {status}")
                return status
            if allow_missing and status == 401:
                body_preview = response.read(65537)
                res_log = _format_payload(body_preview)
                reusable = (not stream and len(body_preview) <= 65536
                            and not response.will_close and response.isclosed())
                failed = False
                expected_non_2xx = True
                return None
            if status == 429 and self.benchmark and upload:
                response.read(65536)
                raise UploadLimited(response.getheader("Retry-After"))
            if not (200 <= status < 300):
                res_log = _format_payload(response.read(65536))
                require(False, f"HTTP {status}")
            failed = False
            if stream:
                require("text/event-stream" in response.getheader("Content-Type", ""), "expected SSE")
                first_line = response.readline(1024)
                res_log = _format_payload(first_line)
                require(first_line.strip() == b"event: ping", "missing initial SSE ping")
                response.close()
                return
            cookies = SimpleCookie(response.getheader("Set-Cookie", ""))
            if "pfa_refresh" in cookies:
                self.refresh = cookies["pfa_refresh"].value
            content = response.read(1048577)
            res_log = None if self.benchmark else _format_payload(content)
            require(len(content) <= 1048576, "response exceeds 1 MiB")
            reusable = not response.will_close and response.isclosed()
            if method != "GET" and path.startswith("/api/command/"):
                LAST_WRITE = time.monotonic()
            if status == 204 or (method == "DELETE" and not content and
                                 path.startswith(("/api/command/goals/", "/api/command/budgets/",
                                                  "/api/command/subscriptions/"))):
                require(not content, "unexpected 204 body")
                return None
            require(content, "empty response")
            if raw:
                return content
            result = json.loads(content)
            require(isinstance(result, (list, dict)), "expected JSON object or array")
            if isinstance(result, dict) and "message" in result:
                require(result["message"], "missing acknowledgement")
            return result
        finally:
            if reusable:
                self._release(connection)
            else:
                connection.close()
            record(path, method, status, (time.monotonic() - start) * 1000,
                   limit_override=limit_ms, track_coverage=track_coverage,
                   target=self._target or TARGET, req_body=req_log, res_body=res_log,
                   expected_non_2xx=expected_non_2xx, failed=failed, benchmark=self.benchmark)

    def login(self):
        credentials = dict(email=self.email, password=self.password)
        result = self.call("/api/auth/login", secret_data=credentials, allow_missing=True)
        if result is None:
            # Also recover if a run stopped mid-password check.
            result = self.call("/api/auth/login", secret_data=dict(credentials, password=self.alternate),
                               allow_missing=True)
            if result is not None:
                self.password, self.alternate = self.alternate, self.password
        if result is None:
            self.call("/api/auth/register",
                      secret_data=dict(credentials, username=self.name, defaultCurrency="INR"))
            result = self.call("/api/auth/login", secret_data=credentials)
        self.uid = str(uuid.UUID(result["userId"]))
        self.token = result["token"]
        require(result["email"] == self.email and result["role"] == "USER" and self.refresh,
                "unexpected login identity or missing cookie")

    def logout(self):
        response = self.call("/api/auth/logout", secret_data={"refreshToken": self.refresh})
        require(response["message"] == "Logged out successfully", "logout acknowledgement")
        self.call("/api/auth/me", expected=(401, 403))

    def query(self, path, raw=False):
        value = self.call("/api/query/" + path + ("&" if "?" in path else "?") +
                         "userId=" + self.uid, raw=raw)

        if not raw:
            verify_read(path.split("?")[0], value)
        return value

    def write(self, path, data=None, method="POST", key=None):
        return self.call("/api/command/" + path, data, method, key)

    def delete(self, path):
        self.call("/api/command/" + path + "?userId=" + self.uid, method="DELETE")


def password_cycle(c):
    for _ in range(2):
        c.call("/api/auth/change-password",
               secret_data=dict(currentPassword=c.password, newPassword=c.alternate))
        c.password, c.alternate = c.alternate, c.password
        c.token = c.refresh = ""
        c.login()


def session(c):
    refreshed = c.call("/api/auth/refresh", secret_data={"refreshToken": c.refresh})
    require(refreshed["userId"] == c.uid, "refresh changed identity")
    c.token = refreshed["token"]
    require(c.call("/api/auth/me")["email"] == c.email, "identity mismatch")
    ticket = c.call("/api/auth/stream-ticket", {})["ticket"]
    c.call("/api/command/notifications/stream?ticket=" + ticket, stream=True)


def directory(c):
    c.call("/api/auth/profile", {"username": c.name, "defaultCurrency": "INR"}, "PUT")
    for result in (c.call("/api/auth/users/" + c.uid),
                   c.call("/api/auth/users/bulk", [c.uid])):
        require(c.uid in str(result), "user lookup mismatch")
    hits = c.call("/api/auth/users/search?q=" + c.name)
    require(any(user["userId"] == c.uid for user in hits), "directory search")


def entry(c, income=False):
    return dict(userId=c.uid, name="Probe" + RUN, amount=10, currency="INR",
                type="INCOME" if income else "EXPENSE", category="SALARY" if income else "GROCERIES",
                createdAt=NOW.strftime("%Y-%m-%dT%H:%M:%S"))


def ledger(c):
    key = str(uuid.uuid4())
    # OCI cleanup removes expired synthetic entries directly in PostgreSQL.
    # Refresh the baseline before testing cached reads through each mutation.
    before = c.query("summary?consistency=primary")
    check("summary baseline", verify_summary, c, before, 0)
    body = entry(c)
    eid = int(c.write("create", body, key=key)["id"])
    try:
        require(c.write("create", body, key=key)["id"] == eid, "duplicate entry")
        check("summary after 10", verify_summary, c, before, 10)
        updated = c.write("update", dict(body, id=eid, amount=11), "PUT")
        require(updated["amount"] == 11, "update amount")
        check("summary after 11", verify_summary, c, before, 11)
        c.write(f"entries/{eid}/amount?userId={c.uid}", {"amount": 12}, "PATCH")
        value = c.query(f"entries/{eid}?consistency=primary")
        require(float(value["amount"]) == 12, "amount mismatch")
        check("summary after 12", verify_summary, c, before, 12)
        for _ in range(6):
            if body["name"] in str(c.query("search?q=" + body["name"])):
                break
            time.sleep(0.5)
        else:
            raise CheckError("entry missing from search")
        require(body["name"].encode() in c.query("entries/export?consistency=primary", raw=True),
                "entry missing from CSV")
    finally:
        c.delete(f"delete/{eid}")
    check("summary baseline", verify_summary, c, before, 0)
    eventually("search deletion", lambda: not c.query("search?q=" + body["name"])["content"])


def bulk(c):
    # Do not match the separate goal contribution or a preceding ledger scenario.
    marker = "Batch" + RUN
    rows = c.write("create/bulk", [dict(entry(c, income), name=marker) for income in (False, True)])
    ids = [int(r["id"]) for r in rows]
    try:
        require(sorted(item["type"] for item in rows) == ["EXPENSE", "INCOME"], "bulk types")
        require({int(row["id"]) for row in c.query("search?q=" + marker + "&consistency=primary")["content"]} == set(ids),
                "bulk IDs missing after create")
    finally:
        result = c.write("delete/bulk?userId=" + c.uid, ids)
    require(result["count"] == len(ids), "bulk delete count")
    eventually("bulk deletion", lambda: not c.query("search?q=" + marker)["content"])
    require(len(ids) == 2, "bulk count mismatch")


def planning(c):
    goal = dict(userId=c.uid, name="Probe" + RUN, targetAmount=100, currency="INR",
                deadline=str(DAY + dt.timedelta(days=60)))
    with ExitStack() as cleanup:
        gid = int(c.write("goals", goal)["id"])
        cleanup.callback(c.delete, f"goals/{gid}")
        path = f"goals/{gid}/contribute?userId={c.uid}"
        result = c.write(path, {"amount": 2}, "PATCH")
        require(float(result["savedAmount"]) == 2, "contribution mismatch")
        history = c.query(f"goals/{gid}/transactions?consistency=primary")
        require(len(history["content"]) == 1, "goal allocation count")
        allocation = history["content"][0]
        require(float(allocation["amount"]) == 2 and allocation["name"].endswith(goal["name"]),
                "goal allocation value")
        cleanup.callback(c.delete, "delete/" + str(int(allocation["id"])))
        c.query(f"analytics/goals/{gid}/forecast?consistency=primary")
        budget = dict(userId=c.uid, expenseCategory="GROCERIES", budgetAmount=1000,
                      period="MONTHLY", currency="INR")
        result = c.write("budgets", budget)
        bid = int(result.get("budgetId") or result["id"])
        cleanup.callback(c.delete, f"budgets/{bid}")
        require("GROCERIES" in str(c.query("budgets?consistency=primary")), "budget missing")
        require(any(row["id"] == gid and row["savedAmount"] == 2
                    for row in c.query("goals?consistency=primary")), "saved goal value")
        key = "varavu-planning:" + str(uuid.uuid4())
        request = dict(type="create_goal", body=dict(goal, name="Offline" + RUN))
        replay = c.write("planning/replay", request, key=key)
        cleanup.callback(c.delete, "goals/" + str(int(replay["id"])))
        require(c.write("planning/replay", request, key=key) == replay, "offline replay mismatch")
    eventually("goal deletion", lambda: not any(row["id"] in (gid, replay["id"])
                                               for row in c.query("goals")))
    eventually("budget deletion", lambda: not any(row.get("budgetId", row.get("id")) == bid
                                                 for row in c.query("budgets")))


def recurring(c):
    body = dict(entry(c), recurring=True, recurringPeriod="MONTHLY")
    eid = int(c.write("create", body)["id"])
    try:
        require(body["name"] in str(c.query("recurring?consistency=primary")), "recurring entry missing")
        rows = c.query("subscriptions?consistency=primary")
        subscription = next(row for row in rows if row["name"] == body["name"])
        path = "subscriptions/" + str(int(subscription["id"]))
        try:
            updated = c.write(path + "?userId=" + c.uid,
                              {"name": body["name"], "amount": 11, "period": "MONTHLY"}, "PUT")
            require(updated["amount"] == 11 and updated["period"] == "MONTHLY", "subscription value")
        finally:
            c.delete(path + "/deactivate")
    finally:
        c.delete(f"delete/{eid}")


def inbox(c):
    path = "notifications"
    changes = c.call("/api/command/notifications/changes?limit=1")
    require(isinstance(changes.get("events"), list), "change feed format")
    rows = c.call("/api/command/" + path)["items"]
    if rows:
        ids = [int(row["id"]) for row in rows]
        c.write(f"{path}/{ids[0]}/read")
        c.write(path + "/read-all")
        for action in ("read", "clear"):
            c.write(path, dict(action=action, ids=ids), "PATCH",
                    f"varavu-notifications:{c.uid}:{uuid.uuid4()}")


    result = c.write(path, method="DELETE")
    require(result["removed"] >= 0 and not c.call("/api/command/notifications")["items"],
            "inbox clear failed")


def verify_read(route, value):
    if route in ("goals", "budgets", "subscriptions", "recurring", "groups", "groups/friends",
                 "groups/shared-people", "analytics/budgets/trends") or route.endswith(("/members", "/spending")) and route != "groups/members":
        require(isinstance(value, list), "expected list")
    elif route in ("summary", "analytics/comprehensive"):
        net = "netBalance" if route == "summary" else "netAmount"
        require(abs(value["totalIncome"] - value["totalExpense"] - value[net]) < 0.005, "invalid totals")
    elif route.endswith("-chart"):
        require(isinstance(value["labels"], list) and isinstance(value["datasets"], list), "chart format")
    elif route == "analytics/ai-insights":
        require("insights" in value and "summary" in value, "missing insights")
    elif route == "dashboard":
        require("summary" in value and "recentEntries" in value, "invalid dashboard")
    elif route == "ledger/snapshot":
        require("snapshot" in value and isinstance(value["content"], list), "invalid snapshot")
    elif route == "entries" or route == "search" or route.endswith(("/expenses", "/activity")) or route.startswith(("analytics/transaction-", "analytics/transactions/")):
        require(len(value["content"]) == value["numberOfElements"] <= value["totalElements"], "page count")
    elif route.endswith("/balances"):
        require(value["groupId"] == int(route.split("/")[1]), "balance group")
    elif route.endswith("/forecast"):
        require(value["goalId"] == int(route.split("/")[2]), "wrong forecast")
    elif re.fullmatch(r"groups/[0-9]+/expenses/[0-9]+", route):
        require(value["id"] == int(route.split("/")[3]), "wrong expense")
    elif route != "groups/members" and re.fullmatch(r"(groups|entries)/[0-9]+", route):
        require(value["id"] == int(route.split("/")[1]), "wrong record")


def eventually(label, probe):
    # Require two consecutive correct reads, including one after the cache refills.
    successes = 0
    for delay in (0, 0.1, 0.2, 0.4, 0.8, 1.6, 2):
        time.sleep(delay)
        try:
            ready = probe()
        except CheckError as error:
            if label != "warm empty group" or str(error) != "HTTP 403":
                raise
            ready = False
        if not ready:
            print("RETRY", label)
        successes = successes + 1 if ready else 0
        if successes == 2:
            print("PASS", label)
            return
    raise CheckError("stale " + label)


def verify_summary(c, before, delta):
    def matches():
        s = c.query("summary")
        return (s["totalExpense"] == before["totalExpense"] + delta
                and s["totalIncome"] == before["totalIncome"]
                and s["totalCount"] == before["totalCount"] + int(delta != 0))
    eventually(f"summary delta={delta}", matches)


def parallel(left, right):
    start = threading.Barrier(2, timeout=3)

    def run(action):
        start.wait()
        return action()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(run, fn) for fn in (left, right)]
        return [f.result(timeout=10) for f in futures]


def race_expenses(c, peer, path):
    expenses = path + "/expenses"
    live = {}

    def add(actor, amount, key=None):
        body = dict(description="Race" + RUN, amount=amount, splitType="EQUAL", currency="INR",
                    paidBy=actor.uid, expenseCategory="GROCERIES")
        result = actor.write(expenses, body, key=key)
        eid = int(result["id"])
        with LOCK:
            live[eid] = actor
        require(float(result["amount"]) == amount, "expense create amount")
        return eid

    def remove(actor, eid, key=None):
        result = actor.write(f"{expenses}/{eid}", method="DELETE", key=key)
        with LOCK:
            live.pop(eid, None)
        require(result["message"] == "Expense deleted successfully", "delete acknowledgement")
        return result

    def verify(stage, amounts, debt):
        def matches():
            for viewer in (c, peer):
                balance = viewer.query(path + "/balances")
                debts = balance["simplifiedDebts"]
                rows = viewer.query(expenses)["content"]
                if {row["id"]: row["amount"] for row in rows} != amounts:
                    return False
                if balance["totalSpend"] != sum(amounts.values()) or len(debts) != int(debt != 0):
                    return False
                if debt:
                    debtor, creditor = (peer, c) if debt > 0 else (c, peer)
                    if (debts[0]["fromUserId"], debts[0]["toUserId"], debts[0]["amount"]) != (
                            debtor.uid, creditor.uid, abs(debt)):
                        return False
            return True

        check(stage + " cached views", eventually, stage, matches)
        primary = c.query(expenses + "?consistency=primary")["content"]
        require({r["id"]: r["amount"] for r in primary} == amounts, "primary expense mismatch")

    try:
        verify("warm empty group", {}, 0)
        a, b = parallel(lambda: add(c, 20), lambda: add(peer, 12))
        verify("simultaneous writes", {a: 20, b: 12}, 4)
        _, d = parallel(lambda: remove(c, a), lambda: add(peer, 8))
        verify("write vs delete", {b: 12, d: 8}, -10)
        parallel(lambda: remove(peer, b), lambda: remove(peer, d))
        verify("simultaneous deletes", {}, 0)
        key = str(uuid.uuid4())
        x, y = parallel(lambda: add(c, 24, key), lambda: add(c, 24, key))
        require(x == y, "idempotent write duplicated")
        conflicting = dict(description="Race" + RUN, amount=25, splitType="EQUAL",
                           currency="INR", paidBy=c.uid, expenseCategory="GROCERIES")
        c.call("/api/command/" + expenses, conflicting, key=key, expected=(409,))
        verify("duplicate write", {x: 24}, 12)
        key = str(uuid.uuid4())
        results = parallel(lambda: remove(c, x, key), lambda: remove(c, x, key))
        require(results[0] == results[1], "delete replay mismatch")
        verify("duplicate delete", {}, 0)
        c.call("/api/command/" + expenses + "/" + str(x), method="DELETE", expected=(404,))
        # A concurrent edit may win first or observe the deletion. The row must stay gone.
        z = add(c, 18)
        edit = dict(description="Race" + RUN, amount=16, splitType="EQUAL", currency="INR",
                    paidBy=c.uid, expenseCategory="GROCERIES")
        parallel(lambda: c.call("/api/command/" + expenses + "/" + str(z),
                                edit, "PUT", expected=(200, 404)), lambda: remove(c, z))
        verify("edit vs delete", {}, 0)
    finally:
        for eid, actor in list(live.items()):
            check("expense cleanup", remove, actor, eid)


def group(c, peer):
    data = dict(name="Probe" + RUN, createdBy=c.uid, currency="INR")
    path = "groups/" + str(int(c.write("groups", data)["id"]))
    with ExitStack() as cleanup:
        cleanup.callback(c.delete, path)
        c.write(path, dict(data, description="Cluster Test"), "PUT")
        member = path + "/members/" + peer.uid
        for decision in ("reject", "accept"):
            c.write(path + "/members", dict(userId=peer.uid, name=peer.name))
            peer.write(member + "/" + decision)
        for flag in ("true", "false"):
            c.write(member + "/admin?admin=" + flag, method="PUT")
        c.query("groups/members?groupIds=" + path.split("/")[1])
        check("concurrency", race_expenses, c, peer, path)
        for suffix in ("", "/members", "/activity", "/expenses", "/spending"):
            c.query(path + suffix + "?consistency=primary")
        expense = dict(amount=20, paidBy=c.uid, description="Probe", currency="INR",
                       splitType="EQUAL", expenseCategory="GROCERIES")
        expenses = path + "/expenses"
        item = expenses + "/" + str(int(c.write(expenses, expense)["id"]))
        with ExitStack() as remove:
            remove.callback(c.delete, item)
            c.write(item, dict(expense, amount=24), "PUT")
            fetched = c.query(item + "?consistency=primary")
            require(float(fetched["amount"]) == 24, "single expense read mismatch")
            debts = c.query(path + "/balances?consistency=primary")["simplifiedDebts"]
            require(len(debts) == 1 and float(debts[0]["amount"]) == 12, "incorrect split")
        csv = ("Date,Description,Category,Cost,Currency,Alex,Sam\n"
               f"{DAY},Probe,Dining out,20.00,INR,10.00,-10.00\n")
        c.write(path + "/splitwise/preview", dict(csv=csv))
        imported = c.write(path + "/splitwise/import", dict(csv=csv, memberIds=[c.uid, peer.uid]),
                           key=str(uuid.uuid4()))
        require(imported["imported"] == 1, "split import")
        payment = dict(fromUserId=peer.uid, toUserId=c.uid, amount="10.00")
        peer.write(path + "/settle-plan", dict(currency="INR", all=False, payments=[payment]),
                   key=str(uuid.uuid4()))
        c.write(expenses, expense)
        peer.write(path + f"/settle?fromUserId={peer.uid}&toUserId={c.uid}", key=str(uuid.uuid4()))
        check("settlement eviction", eventually, "settlement",
              lambda: not c.query(path + "/balances")["simplifiedDebts"])
        for flag in ("true", "false"):
            c.write(path + "/archive?archive=" + flag, method="PUT")
        c.delete(member)
        peer.call("/api/query/" + path + "/balances?userId=" + peer.uid, expected=(403, 404))
    eventually("group deletion", lambda: not any(g["id"] == int(path.split("/")[1])
                                                for g in c.query("groups")))


def friends(c, peer):
    result = c.write("groups/friends", dict(userId=peer.uid))
    # Direct friendships have no delete API. Reuse one pair across runs.
    path = "groups/" + str(int(result["id"]))
    if result["created"]:
        peer.write(path + "/members/" + peer.uid + "/accept")
    require(any(row["id"] == result["id"] and row["currentUserStatus"] == "ACCEPTED"
                for row in peer.query("groups/friends?consistency=primary")), "friend missing")


def homepage(c):
    require(b"Varavu" in c.call("/", raw=True), "frontend")
    require(c.call("/manifest.webmanifest")["name"] == "Varavu", "manifest")
    require(b"addEventListener" in c.call("/service-worker.js", raw=True), "service worker")


def reports(c):
    dates = f"&startDate={DAY - dt.timedelta(days=7)}&endDate={DAY}"
    for path in ("dashboard", "entries?page=0&size=10", "summary", "ledger/snapshot", "subscriptions",
                 "goals", "budgets", "recurring", "groups", "groups/friends", "groups/shared-people",
                 "analytics/category-pie-chart", "analytics/timeline-chart", "analytics/comprehensive",
                 "analytics/transaction-entries", "analytics/budgets/trends", "analytics/ai-insights",
                 "analytics/transactions/income-by-category?categoryName=SALARY" + dates,
                 "analytics/transactions/by-type?transactionType=EXPENSE" + dates):
        check(path.split("?")[0], c.query, path)


def files(c):
    # Tiny PNG fixture. The storage API normalizes images before returning them.
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
    for path in ("profile/upload", "receipt/upload/" + c.uid):
        result = c.call("/api/" + path, upload=("fixture.png", "image/png", png))
        require(result["url"].startswith("/api/storage/"), "unexpected storage path")
        image = c.call(result["url"], raw=True)
        require(image.startswith((b"\x89PNG", b"\xff\xd8", b"RIFF")), "invalid download")


RECEIPT_CASES = (("receipt.png", 10), ("1000-receipt.jpg", 56.50))


def list_receipt_images(folder=None):
    root = Path(folder) if folder is not None else RECEIPTS_DIR
    if not root.is_dir():
        return []
    reserved = {name for name, _ in RECEIPT_CASES}
    return sorted(p for p in root.iterdir() if p.is_file() and p.name not in reserved
                  and p.suffix.lower() in IMAGE_MIMES)


def percentile(values, q):
    s = sorted(values)
    return s[min(len(s) - 1, max(0, int(round(q / 100 * (len(s) - 1)))))]


def submit_and_wait(c, route, fixture, *, polls, max_seconds):
    started = time.monotonic()
    requested_at = time.time()
    upload = c.call(f"/api/bill/{route}/{c.uid}", upload=fixture)
    # Callbacks may land on a different command pod than the SSE connection.
    for delay in polls:
        time.sleep(delay)
        for row in c.call("/api/command/notifications")["items"]:
            if upload["receiptId"] in (row.get("payload") or ""):
                require(row["status"] == "SUCCESS", "statement processing failed")
                elapsed = time.monotonic() - started
                if row.get("createdAt"):
                    created = dt.datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00"))
                    elapsed = created.timestamp() - requested_at
                    require(elapsed >= 0, "negative OCR duration")
                require(elapsed <= max_seconds, "processing latency")
                return elapsed, json.loads(row["payload"])["data"]
    raise CheckError("missing completion notification")


OCR_BURSTS = (5, 10, 20)
OCR_RETRY_CONCURRENCY = 2
OCR_BURST_SECONDS = 60


def distinct_receipts(images):
    """Bound memory for 20 parallel multipart bodies on the 48 MiB test pod."""
    seen = set()
    chosen = []
    for path in random.sample(images, len(images)):
        if path.stat().st_size > 192 * 1024:
            continue
        digest = hashlib.sha256(path.read_bytes()).digest()
        if digest not in seen:
            chosen.append(path)
            seen.add(digest)
        if len(chosen) == sum(OCR_BURSTS) + OCR_WARM_MAX:
            break
    return chosen


def burst_upload(c, path, gate, deadline):
    if gate:
        gate.wait(timeout=5)
    if time.monotonic() >= deadline:
        return None
    try:
        fixture = (path.name, IMAGE_MIMES[path.suffix.lower()], path.read_bytes())
        return c.call(f"/api/bill/process/{c.uid}", upload=fixture)["receiptId"]
    except UploadLimited as exc:
        return exc
    except (CheckError, OSError, http.client.HTTPException, ValueError, KeyError):
        # Ambiguous transport errors may have published. Never replay them.
        return None


def burst_results(c, pending, start, deadline):
    durations = []
    while pending and time.monotonic() < deadline:
        rows = c.call("/api/command/notifications?size=50")["items"]
        for row in rows:
            try:
                payload = json.loads(row.get("payload") or "{}")
                rid = payload.get("receiptId")
                if rid not in pending:
                    continue
                pending.remove(rid)
                if row["status"] != "SUCCESS" or not isinstance(payload.get("data"), dict):
                    continue
                created = dt.datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00"))
                duration = created.timestamp() - start
                if 0 <= duration <= OCR_BURST_SECONDS:
                    durations.append(duration)
            except (AttributeError, KeyError, TypeError, ValueError):
                continue
        if pending:
            time.sleep(0.5)
    return durations


def ocr_burst(c, paths):
    size = len(paths)
    gate = threading.Barrier(size)
    pending = set()
    first_accepted = throttled = retries = 0
    durations = []
    started = time.monotonic()
    start = time.time()
    deadline = started + OCR_BURST_SECONDS
    try:
        # First wave measures real admission. Only explicit 429s are retryable.
        wave = paths
        for attempt in range(3):
            limited = []
            delay = 0
            width = OCR_RETRY_CONCURRENCY if attempt else size
            with ThreadPoolExecutor(max_workers=width) as pool:
                futures = [(path, pool.submit(burst_upload, c, path, gate if not attempt else None,
                                              deadline)) for path in wave]
                for path, future in futures:
                    result = future.result()
                    if isinstance(result, UploadLimited):
                        limited.append(path)
                        delay = max(delay, result.delay)
                    elif result:
                        pending.add(result)
            if not attempt:
                first_accepted = len(pending)
                throttled = len(limited)
            if not limited or attempt == 2 or time.monotonic() + delay >= deadline:
                break
            time.sleep(delay)
            wave = limited
            retries += len(wave)
        durations = burst_results(c, pending, start, deadline)
    except (CheckError, OSError, http.client.HTTPException, threading.BrokenBarrierError) as exc:
        print("WARN ocr burst", type(exc).__name__)
    total = max(durations) if len(durations) == size else time.monotonic() - started
    metrics = dict(images=size, first_accepted=first_accepted, first_429=throttled,
                   retries=retries, completed=len(durations), failed=size-len(durations),
                   seconds=round(total, 3), images_per_s=round(len(durations) / max(total, 0.001), 2),
                   p50_s=round(percentile(durations, 50), 3) if durations else None,
                   p95_s=round(percentile(durations, 95), 3) if durations else None)
    print("ocr_burst " + json.dumps(metrics, separators=(",", ":")))


def ocr_latency_batch(c, cold_elapsed):
    images = list_receipt_images()
    if not images:
        print("WARN ocr-receipts folder empty, skipping warm benchmark")
        return
    require(1 <= OCR_WARM_MIN <= OCR_WARM_MAX, "invalid ocr batch bounds")
    if len(images) >= sum(OCR_BURSTS):
        images = distinct_receipts(images)
    if len(images) >= sum(OCR_BURSTS):
        for size in OCR_BURSTS:
            ocr_burst(c, images[:size])
            images = images[size:]
    else:
        print("WARN ocr burst requires 35 distinct bounded images")
    if not images:
        return
    count = random.randint(OCR_WARM_MIN, OCR_WARM_MAX)
    chosen = random.sample(images, min(len(images), count))
    timings = []
    deadline = time.monotonic() + 60
    for path in chosen:
        if time.monotonic() >= deadline:
            print("WARN ocr benchmark time budget exhausted")
            break
        try:
            elapsed, data = submit_and_wait(
                c, "process",
                (path.name, IMAGE_MIMES[path.suffix.lower()], path.read_bytes()),
                polls=(0.2, 0.3, 0.5, 1, 1, 2, 2, 4, 4), max_seconds=15,
            )
            require(isinstance(data, dict), "invalid ocr payload")
            timings.append(elapsed)
        except CheckError as exc:
            print("WARN ocr sample", exc)
    stats = ""
    if timings:
        stats = (f" warm_p50_seconds={percentile(timings, 50):.2f}"
                 f" warm_p95_seconds={percentile(timings, 95):.2f} warm_max_seconds={max(timings):.2f}")
    print(f"processing_seconds={cold_elapsed:.2f} ocr_batch cold_seconds={cold_elapsed:.2f} "
          f"warm_count={len(timings)} warm_requested={count}{stats}")


def image_ocr(c, job=None, journey=1):
    # Cache keys use file contents. Each journey needs a distinct receipt.
    name, expected = RECEIPT_CASES[journey - 1]
    path = Path(__file__).with_name(name)
    fixture = (name, IMAGE_MIMES[path.suffix], path.read_bytes())
    elapsed, details = submit_and_wait(
        c, "process", fixture, polls=(0.5, 1, 2, 4, 6, 8, 8), max_seconds=30,
    )
    print(f"processing_seconds={elapsed:.2f}")
    require(float(details["amount"]) == expected, "parsed amount mismatch")
    if job is not None:
        job.benchmark_once(c, elapsed)


def batch_media_check(c):
    # Batch parsing requires CSV. Exercise upload validation without queuing a job.
    c.call(f"/api/bill/batch-process/{c.uid}", upload=("probe.svg", "image/svg+xml", b"<svg/>"),
           expected=(415,))


def health(c, api):
    require(c.call("/api/" + api + "/health")["status"] == "UP", "service not up")


def recovery_routes(c):
    status = c.call("/api/auth/recovery/status")
    require(isinstance(status.get("enabled"), bool), "recovery availability")
    # Invalid input must not deliver an email, use up a send or mutate a
    # probe account. Full success/replay tests run with a mock provider in CI.
    denied = (400,) if status["enabled"] else (503,)
    for path, payload in (
        ("/api/auth/register/otp", {"email": "invalid"}),
        ("/api/auth/password/forgot", {"email": "invalid"}),
        ("/api/auth/password/verify-otp", {"email": "invalid", "otp": "invalid"}),
        ("/api/auth/password/reset", {"email": "invalid"}),
        ("/api/auth/recovery/enroll", {}),
        ("/api/auth/recovery/verify", {"otp": "invalid"}),
    ):
        c.call(path, secret_data=payload, expected=denied)


# Recovery and duplicate registration share a 20-request IP bucket.
# Keep their actual coverage and failures across both journeys and retries.
AUTH_ROUTES = RECOVERY_POST_PROBES | {"GET /api/auth/recovery/status", "POST /api/auth/register"}


class JobChecks:
    def __init__(self):
        self.journey = 1
        self.auth_checked = False
        self.auth_coverage = set()
        self.auth_failures = []
        self.benchmark_started = False

    def auth_once(self, c):
        if self.auth_checked:
            return
        self.auth_checked = True
        start = len(FAILURES)
        check("recovery-routes", recovery_routes, c)
        check("duplicate registration", lambda: c.call(
            "/api/auth/register",
            secret_data=dict(email=c.email, username=c.name, password=c.password),
            expected=(400,)))
        self.auth_coverage.update(COVERED & AUTH_ROUTES)
        # These failures are permanent for this Job. Journey retries may
        # clear their own errors but cannot retry or erase these checks.
        self.auth_failures.extend(FAILURES[start:])
        del FAILURES[start:]
        for missing in sorted((EXPECTED & AUTH_ROUTES) - self.auth_coverage):
            self.auth_failures.append(missing)
            print("MISSING", missing)

    def benchmark_once(self, c, elapsed):
        if self.benchmark_started:
            return
        self.benchmark_started = True
        print(f"ocr_cold seconds={elapsed:.3f}")
        c.benchmark = True
        try:
            ocr_latency_batch(c, elapsed)
        except Exception as exc:
            print("WARN ocr benchmark stopped", type(exc).__name__)
        finally:
            c.benchmark = False


def benchmark_slot(now):
    # The scheduler starts jobs at :00 and :30, including delayed starts.
    return now.minute < 15


def public_edge():
    if not PUBLIC_TARGET:
        return
    pub = Client("public", target=PUBLIC_TARGET)
    try:
        require(b"Varavu" in pub.call("/", raw=True, track_coverage=False), "public frontend")
        result = pub.call("/api/query/health", limit_ms=PUBLIC_BUDGET_MS, track_coverage=False)
        require(result["status"] == "UP", "public query health")
    finally:
        pub.close()


def main(benchmark, job):
    c = Client("primary")
    check("public-edge", public_edge)
    for api in ("auth", "query", "query/analytics"):
        check(api, health, c, api)
    c.login()
    try:
        check("session", session, c)
        job.auth_once(c)
        check("bill", health, c, "bill")
        reports(c)
        for fn in (ledger, planning, recurring, bulk, directory):
            check(fn.__name__, fn, c)
        peer = Client("peer")
        try:
            peer.login()
        except Exception as exc:
            FAILURES.append("peer login")
            print("FAIL peer login", type(exc).__name__)
        else:
            try:
                check("friends", friends, c, peer)
                check("groups", group, c, peer)
                check("peer-inbox", inbox, peer)
            finally:
                check("peer-logout", peer.logout)
                peer.close()
        check("password-cycle", password_cycle, c)
        check("files", files, c)
        check("image-ocr", image_ocr, c, job if benchmark else None, job.journey)
        check("batch-media-check", batch_media_check, c)
        check("inbox", inbox, c)
    finally:
        check("logout", c.logout)
        c.close()


def run_journeys(full=False):
    global RUN
    job = JobChecks()
    include_benchmark = full or benchmark_slot(NOW)
    for journey in (1, 2):
        job.journey = journey
        failure_start = len(FAILURES)
        for attempt in range(1, JOURNEY_ATTEMPTS + 1):
            RUN = uuid.uuid4().hex[:10]
            COVERED.clear()
            COVERED.update(job.auth_coverage)
            print(f"journey={journey} attempt={attempt}/{JOURNEY_ATTEMPTS}")
            try:
                main(journey == 1 and include_benchmark, job)
            except Exception as exc:
                FAILURES.append("journey")
                print("FAIL journey", str(exc) if isinstance(exc, CheckError) else type(exc).__name__)
            required = EXPECTED - AUTH_ROUTES if job.auth_checked else EXPECTED
            for missing in sorted(required - COVERED):
                FAILURES.append(missing)
                print("MISSING", missing)
            print(f"public_api_coverage={len(EXPECTED & COVERED)}/{len(EXPECTED)}")
            if len(FAILURES) == failure_start or attempt == JOURNEY_ATTEMPTS:
                break
            print(f"RETRY journey={journey} failed_checks={len(FAILURES) - failure_start}")
            del FAILURES[failure_start:]
            time.sleep(10 * attempt)
    FAILURES.extend(job.auth_failures)


@contextmanager
def exclusive_run():
    # All CronJob clones mount the same local PVC, including manual Jobs.
    # Lock its directory inode without writing to the read-only mount.
    fd = os.open(RECEIPTS_DIR, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("FAIL cluster-test already running on this receipts volume")
        yield
    finally:
        os.close(fd)


if __name__ == "__main__":
    with exclusive_run():
        run_journeys("--full" in sys.argv)
    print(f"requests={len(TIMINGS)} max_ms={max(TIMINGS, default=0):.1f} seconds={time.monotonic()-START:.2f} "
          f"peak_rss_kib={resource.getrusage(resource.RUSAGE_SELF).ru_maxrss} failures={len(FAILURES)}")
    sys.exit(bool(FAILURES))
