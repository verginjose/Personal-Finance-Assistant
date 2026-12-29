"""Run the audit Redis regressions against an isolated localhost test listener."""

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import shutil
import subprocess
from threading import Event
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
PORT = os.environ.get("PFA_AUDIT_REDIS_PORT")


def script(file, name):
    source = (ROOT / file).read_text()
    return re.search(r'const ' + name + r': &str = r#"(.*?)"#;', source, re.S)[1]


@unittest.skipUnless(PORT, "set PFA_AUDIT_REDIS_PORT for an isolated Redis instance")
class RedisAuditTests(unittest.TestCase):
    def setUp(self):
        cli = shutil.which("redis-cli") or shutil.which("valkey-cli")
        self.assertIsNotNone(cli)
        self.command = [cli, "-h", "127.0.0.1", "-p", PORT, "--raw"]
        self.scope = str(uuid.uuid4())

    def redis(self, *args):
        result = subprocess.check_output([*self.command, *map(str, args)], text=True, timeout=5)
        self.assertFalse(result.startswith(("ERR ", "WRONGTYPE ")), result)
        return result.rstrip("\n")

    def eval(self, source, keys, *args):
        return self.redis("EVAL", source, len(keys), *keys, *args)

    def test_out_of_order_publication_does_not_regress_or_expose_old_fill(self):
        publish = script("command-service/rust/cache.rs", "PUBLISH")
        keys = [f"{self.scope}:{scope}:{kind}" for scope in ["user", "group"] for kind in ["gen", "wal"]]
        sampled = Event()
        published = Event()

        def older():
            sampled.set()
            self.assertTrue(published.wait(5))
            self.eval(publish, keys, "0/FFFFFFFF")

        with ThreadPoolExecutor(max_workers=1) as workers:
            pending = workers.submit(older)
            self.assertTrue(sampled.wait(5))
            self.eval(publish, keys, "1/0")
            published.set()
            pending.result(timeout=5)

        self.assertEqual(self.redis("MGET", *keys).splitlines(), ["2", "1/0"] * 2)
        self.eval(publish, keys, "1/FF")
        old_generation = self.redis("GET", keys[0])
        self.eval(publish, keys, "1/100")
        self.redis("SET", f"{self.scope}:fill:{old_generation}:1/FF", "obsolete", "EX", 30)
        current = self.redis("MGET", *keys[:2]).splitlines()
        self.assertEqual(current, ["4", "1/100"])
        self.assertEqual(self.redis("GET", f"{self.scope}:fill:{current[0]}:{current[1]}"), "")

    def test_logout_invalidates_legacy_redis_session_only_for_this_device(self):
        # PostgreSQL rotation and reset are exercised in recovery_http_round_trip.
        logout = script("auth-service/rust/auth/sessions.rs", "LOGOUT_SESSION")
        owner, sid, old, other = (str(uuid.uuid4()) for _ in range(4))
        email = f"{owner}@example.invalid"
        active = f"session_refresh:{sid}"
        self.redis("SET", active, old, "EX", 60)
        for token in (old, other):
            self.redis("SET", f"refresh_token:{token}", owner, "EX", 60)
        self.assertEqual(self.eval(logout, [f"user_tokens:{email}", f"blacklist:{old}"],
                                   old, owner, sid, 120, 120), "1")
        self.assertEqual(self.redis("EXISTS", f"revoked_session:{sid}"), "1")
        self.assertEqual(self.redis("EXISTS", active, f"refresh_token:{old}"), "0")
        self.assertEqual(self.redis("EXISTS", f"refresh_token:{other}"), "1")


if __name__ == "__main__":
    unittest.main()
