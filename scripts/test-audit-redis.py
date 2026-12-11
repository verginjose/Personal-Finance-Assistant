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

    def test_logout_and_rotation_serialize_for_one_family(self):
        file = "auth-service/rust/auth/sessions.rs"
        rotate, logout = (script(file, name) for name in ["ROTATE_REFRESH", "LOGOUT_SESSION"])

        for winner in ["logout", "refresh", "password_change", "expired"]:
            owner, sid, old, new, independent = (str(uuid.uuid4()) for _ in range(5))
            email = f"{owner}@example.invalid"
            raw = f"{owner}|{email}|USER|{sid}"
            next_key = f"refresh_token:{new}"
            old_key = f"refresh_token:{old}"
            device_key = f"refresh_token:{independent}"
            user_key = f"user_tokens:{email}"
            marker = f"revoked_session:{sid}"
            active = f"session_refresh:{sid}"
            version = f"session_version:{owner}"
            self.redis("SET", old_key, raw, "EX", 60)
            self.redis("SET", device_key, f"{owner}|{email}|USER|{independent}", "EX", 60)
            self.redis("SET", active, old, "EX", 60)
            self.redis("SADD", user_key, old, independent)
            rotation_keys = [
                old_key, next_key, user_key, f"refresh_grace:{old}", version, marker,
                active, f"refresh_lineage:{old}",
            ]

            def rotation():
                return self.eval(rotate, rotation_keys, raw, old, new, 60,
                                 "synthetic response", 0, raw, f"{owner}|{sid}")

            def revoke(current_sid):
                return self.eval(logout, [user_key, f"blacklist:{old}"], old, owner, current_sid, 120, 120)

            if winner == "logout":
                self.assertEqual(revoke(sid), "1")
                self.assertEqual(rotation(), "0")
            elif winner == "refresh":
                self.assertEqual(rotation(), "1")
                self.assertEqual(rotation(), "0")
                self.assertEqual(self.redis("GET", rotation_keys[3]), "synthetic response")
                self.assertEqual(revoke(""), "1")  # Legacy bearer, rotated cookie.
            elif winner == "password_change":
                self.redis("INCR", version)
                self.assertEqual(rotation(), "-1")
            else:
                self.redis("PEXPIREAT", old_key, 1)
                self.assertEqual(rotation(), "0")
            self.assertEqual(self.redis("EXISTS", next_key), "0")
            self.assertEqual(self.redis("EXISTS", device_key), "1")
            if winner in ["logout", "refresh"]:
                self.assertEqual(self.redis("EXISTS", marker), "1")
                self.assertEqual(self.redis("EXISTS", active), "0")


if __name__ == "__main__":
    unittest.main()
