#!/usr/bin/env python3
"""Run full application journeys alongside a staged HTTP workload."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import secrets
import statistics
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import load_scenarios
import sys
import time
import uuid
from collections import Counter, defaultdict

import aiohttp

CATEGORIES = ["GROCERIES", "RESTAURANTS", "FUEL", "CAB_AND_AUTO", "CLOTHING",
              "MEDICINES", "INTERNET", "MOVIES_AND_EVENTS"]
MERCHANTS = ["BigBasket weekly groceries", "Swiggy dinner order", "HP petrol top-up",
             "Uber ride to office", "Myntra clothing order", "Apollo Pharmacy order"]


class Stats:
    def __init__(self):
        self.status = Counter()
        self.lat = defaultdict(list)          # endpoint -> [ms]
        self.errors = Counter()               # endpoint -> transport/5xx
        self.per_sec = Counter()              # second index -> requests
        self.started = time.time()
        self.retries = 0
        self.throttled = 0
        self.abort_reason = None
        self.receipts = []

    def record(self, endpoint, status, ms, err=None):
        self.status[status] += 1
        self.lat[endpoint].append(ms)
        if err:
            self.errors[f"{endpoint}: {err}"] += 1
        if status == 429:
            self.throttled += 1
        if status >= 500 or status == 0:
            self.errors[endpoint] += 1

    def summary(self):
        out = {"status": {str(k): v for k, v in sorted(self.status.items())},
               "retries": self.retries, "throttled_429": self.throttled,
               "errors": dict(self.errors), "endpoints": {},
               "abort_reason": self.abort_reason}
        for ep, vals in self.lat.items():
            if not vals:
                continue
            vals = sorted(vals)
            def pct(p):
                return round(vals[min(len(vals) - 1, int(len(vals) * p))], 1)
            out["endpoints"][ep] = {
                "n": len(vals), "p50": pct(0.50), "p95": pct(0.95),
                "p99": pct(0.99), "max": round(vals[-1], 1),
                "mean": round(statistics.fmean(vals), 1),
            }
        return out


class Client:
    def __init__(self, base, session, timeout):
        self.base = base.rstrip("/")
        self.session = session
        self.timeout = aiohttp.ClientTimeout(total=timeout)

    async def request(self, endpoint, method, path, headers=None, json_body=None,
                      form=None, stats=None, retry=(429, 502, 503, 504)):
        url = f"{self.base}{path}"
        sent_at = time.time()
        started = time.perf_counter()
        status = 0
        err = None
        attempts = 0
        while True:
            try:
                kwargs = {"headers": headers, "timeout": self.timeout}
                if json_body is not None:
                    kwargs["json"] = json_body
                if form is not None:
                    kwargs["data"] = form
                async with self.session.request(method, url, **kwargs) as resp:
                    status = resp.status
                    payload = await resp.read()
                    if endpoint == "ocr" and status == 202:
                        receipt = json.loads(payload).get("receiptId")
                        if receipt:
                            token = headers["Authorization"].removeprefix("Bearer ")
                            stats.receipts.append((receipt, token, sent_at))
            except asyncio.TimeoutError:
                status, err = 0, "timeout"
            except aiohttp.ClientError as exc:
                status, err = 0, type(exc).__name__
            if status in retry and attempts < 2:
                if stats is not None:
                    stats.retries += 1
                attempts += 1
                await asyncio.sleep(0.25 * (2 ** attempts))
                continue
            break
        ms = (time.perf_counter() - started) * 1000.0
        if stats is not None:
            stats.record(endpoint, status, ms, err)
        return status


# ── setup ────────────────────────────────────────────────────────────────────
async def setup_user(session, base, idx, sem, txns):
    async with sem:
        client = Client(base, session, 30)
        password = secrets.token_urlsafe(32)
        # username column is varchar(30): keep the whole name short.
        tag = f"{int(time.time()) % 1000000}{uuid.uuid4().hex[:4]}"
        email = f"load.{tag}.{idx}@example.invalid"
        body = {"email": email, "username": f"ld{tag}_{idx}"[:30],
                "password": password, "role": "USER"}
        for _ in range(8):
            status = await client.request("setup", "POST", "/api/auth/register",
                                          json_body=body, stats=None)
            if status in (200, 201, 409):
                break
            await asyncio.sleep(0.6)
        data = {}
        for _ in range(8):
            async with session.post(f"{base}/api/auth/login",
                                    json={"email": email, "password": password}) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    break
                await resp.read()
                await asyncio.sleep(0.6)
        token = data.get("token")
        user_id = data.get("userId")
        if not token or not user_id:
            return None
        headers = {"Authorization": f"Bearer {token}", "X-User-Id": str(user_id)}
        rng = random.Random(idx + 7)
        for n in range(txns):
            amount = round(rng.uniform(80, 4500), 2)
            entry = {
                "userId": str(user_id),
                "name": rng.choice(MERCHANTS),
                "amount": amount,
                "type": "INCOME" if rng.random() < 0.12 else "EXPENSE",
                "category": rng.choice(CATEGORIES),
                "currency": "INR",
                "description": "load seed",
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
            await client.request("seed", "POST", "/api/command/create",
                                 headers={**headers, "X-Idempotency-Key": str(uuid.uuid4())},
                                 json_body=entry, stats=None)
        return {"id": str(user_id), "token": token}


# ── traffic ──────────────────────────────────────────────────────────────────
# (name, weight) — reads dominate, as in a real ledger.
MIX = [
    ("entries", 0.30),
    ("summary", 0.24),
    ("pie", 0.09),
    ("comprehensive", 0.05),
    ("write", 0.20),
    ("me", 0.12),
]


def pick(rng):
    r = rng.random()
    acc = 0.0
    for name, weight in MIX:
        acc += weight
        if r <= acc:
            return name
    return MIX[-1][0]


async def one_request(client, users, rng, stats):
    user = users[rng.randrange(len(users))]
    auth = {"Authorization": f"Bearer {user['token']}", "X-User-Id": user["id"]}
    kind = pick(rng)
    uid = user["id"]
    if kind == "entries":
        await client.request("entries", "GET",
                             f"/api/query/entries?userId={uid}&page=0&size=20",
                             headers=auth, stats=stats, retry=())
    elif kind == "summary":
        await client.request("summary", "GET",
                             f"/api/query/summary?userId={uid}", headers=auth, stats=stats, retry=())
    elif kind == "pie":
        await client.request("pie", "GET",
                             f"/api/query/analytics/category-pie-chart?userId={uid}&tzOffsetMinutes=330",
                             headers=auth, stats=stats, retry=())
    elif kind == "comprehensive":
        await client.request("comprehensive", "GET",
                             f"/api/query/analytics/comprehensive?userId={uid}&tzOffsetMinutes=330",
                             headers=auth, stats=stats, retry=())
    elif kind == "write":
        entry = {"userId": uid, "name": rng.choice(MERCHANTS),
                 "amount": round(rng.uniform(50, 3000), 2), "type": "EXPENSE",
                 "category": rng.choice(CATEGORIES), "currency": "INR",
                 "description": "load", "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S")}
        await client.request("write", "POST", "/api/command/create",
                             headers={**auth, "X-Idempotency-Key": str(uuid.uuid4())},
                             json_body=entry, stats=stats, retry=())
    elif kind == "me":
        await client.request("me", "GET", "/api/auth/me", headers=auth, stats=stats, retry=())


def resolve_samples(path):
    if not path or not os.path.exists(path):
        return []
    if os.path.isfile(path):
        return [path]
    return [os.path.join(path, n) for n in sorted(os.listdir(path))
            if os.path.isfile(os.path.join(path, n))
            and n.lower().endswith((".jpg", ".jpeg", ".png", ".pdf"))]


async def ocr_loop(client, users, samples, sem, stats, stop, rate):
    rng = random.Random(99)
    interval = 1.0 / rate
    loop = asyncio.get_running_loop()
    next_at = loop.time()
    while not stop.is_set():
        delay = next_at - loop.time()
        if delay > 0:
            try:
                await asyncio.wait_for(stop.wait(), timeout=delay)
                break
            except asyncio.TimeoutError:
                pass
        user = users[rng.randrange(len(users))]
        sample = rng.choice(samples)
        with open(sample, "rb") as fh:
            payload = fh.read()
        form = aiohttp.FormData()
        form.add_field("file", payload, filename=os.path.basename(sample),
                       content_type="image/jpeg")
        await client.request("ocr", "POST", f"/api/bill/process/{user['id']}",
                             headers={"Authorization": f"Bearer {user['token']}"},
                             form=form, stats=stats, retry=())
        next_at += interval


async def run_stage(client, users, rate, seconds, sample, args):
    stage_stats = Stats()
    stop = asyncio.Event()
    sem = asyncio.Semaphore(4000)
    ocr_task = None
    if sample and args.ocr_rps:
        ocr_task = asyncio.create_task(
            ocr_loop(client, users, sample, sem, stage_stats, stop, args.ocr_rps))
    interval = 1.0 / rate
    loop = asyncio.get_running_loop()
    stage_started = loop.time()
    end = stage_started + seconds
    next_at = stage_started
    tasks = set()
    task_errors = []
    rng = random.Random(int(rate) + 3)

    async def guarded():
        async with sem:
            try:
                await one_request(client, users, rng, stage_stats)
            except Exception as exc:
                task_errors.append(type(exc).__name__)

    while loop.time() < end:
        now = loop.time()
        if now < next_at:
            await asyncio.sleep(next_at - now)
        else:
            next_at = now
        task = asyncio.create_task(guarded())
        tasks.add(task)
        task.add_done_callback(tasks.discard)
        next_at += interval
        completed = sum(stage_stats.status.values())
        failed = sum(count for status, count in stage_stats.status.items()
                     if status == 0 or status >= 500)
        if completed >= 100 and failed / completed >= args.max_error_fraction:
            stage_stats.abort_reason = (
                f"server/transport error rate reached {args.max_error_fraction:.0%} "
                f"after {completed} completed requests")
            break
        if len(tasks) > 6000:            # back-pressure when the server stalls
            await asyncio.gather(*list(tasks))
    stop.set()
    scheduled_seconds = max(0.001, min(loop.time(), end) - stage_started)
    stage_stats.scheduled_seconds = scheduled_seconds
    if tasks:
        await asyncio.wait(tasks)
    if ocr_task:
        await ocr_task
    if task_errors:
        raise RuntimeError(task_errors[0])
    return stage_stats


def percentile(vals, p):
    if not vals:
        return 0.0
    vals = sorted(vals)
    return round(vals[min(len(vals) - 1, int(len(vals) * p))], 1)


def scenario_config(args, rate):
    # Keep scenario accounts separate so background writes cannot invalidate
    # the exact ledger and shared-balance assertions.
    return SimpleNamespace(
        base_url=args.base_url, users=10, groups=2, members_per_group=5,
        txns=6, deletes=2, months=6, expenses=3, bills=int(bool(args.ocr_rps)),
        samples=args.samples, password="PfaLoad!" + secrets.token_urlsafe(24),
        seed=args.seed + rate, timeout=args.timeout, verify_timeout=30,
        cache_timeout=45, auth_concurrency=2, pace=0.06, think_time=0,
        realistic=True, ramp_seconds=0.2, refresh_race_fraction=0.1, receipts=[])


async def check_receipts(client, receipts, timeout=180):
    """Verify upload IDs against the originating account after the timed stage."""
    pending = {rid: (token, sent) for rid, token, sent in receipts}
    durations = []
    failed = 0
    deadline = time.monotonic() + timeout
    while pending and time.monotonic() < deadline:
        for token in {token for token, _ in pending.values()}:
            if time.monotonic() >= deadline:
                break
            async with client.session.get(
                client.base + "/api/command/notifications?page=0&size=50",
                headers={"Authorization": "Bearer " + token}, timeout=client.timeout
            ) as response:
                response.raise_for_status()
                items = (await response.json())["items"]
            for item in items:
                body = item.get("payload")
                if isinstance(body, str):
                    body = json.loads(body or "{}")
                if not isinstance(body, dict):
                    continue
                rid = body.get("receiptId")
                if rid not in pending or pending[rid][0] != token:
                    continue
                _, sent = pending.pop(rid)
                if item.get("status") != "SUCCESS" or not body.get("data"):
                    failed += 1
                else:
                    end = datetime.fromisoformat(item["createdAt"].replace("Z", "+00:00"))
                    durations.append((end.timestamp() - sent) * 1000)
            await asyncio.sleep(0.02)
        if pending:
            await asyncio.sleep(2)
    return {"accepted": len(receipts), "completed": len(durations), "failed": failed,
            "missing": len(pending), "p50_ms": percentile(durations, .50),
            "p95_ms": percentile(durations, .95), "max_ms": percentile(durations, 1)}


async def exercise(client, users, rate, samples, args):
    config = scenario_config(args, rate)
    started = time.time()
    stats, scenario = await asyncio.gather(
        run_stage(client, users, rate, args.stage_seconds, samples, args),
        asyncio.to_thread(load_scenarios.run, config))
    # Match both the paced uploads and the receipts used by the group scenarios.
    receipts = stats.receipts + config.receipts
    ocr = await check_receipts(client, receipts, timeout=max(180, len(receipts) * 2))
    count = sum(stats.status.values()) - len(stats.lat["ocr"])
    expected = len(stats.lat["ocr"]) + config.users * config.bills
    ok = (scenario["passed"] and not stats.abort_reason and count > 0
          and all(200 <= code < 300 for code in stats.status)
          and (not args.ocr_rps or bool(stats.lat["ocr"]))
          and ocr["completed"] == expected)
    return {"target_rate": rate, "started": started, "duration_s": round(stats.scheduled_seconds, 3),
            "achieved_rate": round(count / stats.scheduled_seconds, 1),
            "scenarios": scenario, "ocr": ocr, **stats.summary(),
            "verdict": "PASS" if ok else "FAIL"}


async def main_async(args):
    samples = resolve_samples(args.samples) if args.ocr_rps else []
    if args.ocr_rps and not samples:
        raise ValueError("OCR requires a receipt dataset")
    report = {"gateway": args.base_url, "requested_users": args.users, "stages": [],
              "requested_ocr_rps": args.ocr_rps, "verdict": "FAIL"}
    out = Path(args.out)
    out.write_text(json.dumps(report))
    connector = aiohttp.TCPConnector(limit=4000, ttl_dns_cache=300)
    async with aiohttp.ClientSession(connector=connector) as session:
        client = Client(args.base_url, session, args.timeout)
        sem = asyncio.Semaphore(args.setup_concurrency)
        users = await asyncio.gather(*(setup_user(session, args.base_url, i, sem, args.txns)
                                       for i in range(args.users)))
        if not all(users):
            raise RuntimeError("Incomplete account pool")
        for index, rate in enumerate(args.stages):
            if index:
                await asyncio.sleep(5)
            print(f"Starting {rate} RPS with {len(users)} background users", flush=True)
            row = await exercise(client, users, rate, samples, args)
            report["stages"].append(row)
            print(json.dumps(row), flush=True)
            out.write_text(json.dumps(report, indent=2))
            if row["abort_reason"] or row["ocr"]["missing"]:
                break
    passed = len(report["stages"]) == len(args.stages) and all(
        stage["verdict"] == "PASS" for stage in report["stages"])
    report["verdict"] = "PASS" if passed else "FAIL"
    out.write_text(json.dumps(report, indent=2) + "\n")
    return int(not passed)


def parse_args(argv):
    here = os.path.dirname(os.path.abspath(__file__))
    p = argparse.ArgumentParser(description="Staged traffic with full application scenarios")
    p.add_argument("--base-url", default=os.environ.get("GATEWAY_URL",
                                                        "http://localhost:18090"))
    p.add_argument("--users", type=int, default=100)
    p.add_argument("--txns", type=int, default=1, help="seed transactions per user")
    p.add_argument("--setup-concurrency", type=int, default=4)
    p.add_argument("--stages", type=lambda s: [int(x) for x in s.split(",")],
                   default=[100, 200, 300, 400])
    p.add_argument("--stage-seconds", type=float, default=30.0)
    p.add_argument("--timeout", type=float, default=30.0)
    p.add_argument("--ocr-rps", type=int, choices=(0, 1, 2, 3, 4, 5), default=1,
                   help="additional serial OCR uploads per second; 0 disables receipt work")
    p.add_argument("--max-error-fraction", type=float, default=0.05,
                   help="stop a stage if server/transport errors reach this fraction")
    p.add_argument("--seed", type=int, default=11)
    p.add_argument("--samples", default=os.path.join(here, "large-receipt-image-dataset-SRD"))
    p.add_argument("--out", required=True)
    args = p.parse_args(argv)
    if args.max_error_fraction <= 0 or args.max_error_fraction > 1:
        p.error("--max-error-fraction must be greater than 0 and at most 1")
    if any(rate <= 0 for rate in args.stages) or args.stage_seconds <= 0:
        p.error("stage rates and duration must be positive")
    if args.setup_concurrency < 1 or args.users < 1 or args.txns < 0:
        p.error("users and setup concurrency must be positive; transactions cannot be negative")
    return args



if __name__ == "__main__":
    sys.exit(asyncio.run(main_async(parse_args(sys.argv[1:]))))
