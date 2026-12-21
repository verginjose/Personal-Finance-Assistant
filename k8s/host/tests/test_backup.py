"""Exercise backup decisions without touching the cluster or success marker."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HOST = Path(__file__).resolve().parents[1]


class BackupTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.dumps = self.home / "pfa-backups"
        self.dumps.mkdir()
        self.file = self.dumps / "pfa-20250101T000000Z-test.sql"
        self.file.write_text("-- PostgreSQL database dump complete\n")
        # Never allow a real kubectl call or publish a synthetic success.
        stub = self.home / "kubectl"
        stub.write_text("""#!/bin/sh
case "$*" in
  *'get statefulset'*) echo "$PRIMARY" ;;
  *'exec postgres-primary-0'*) echo partial; exit 42 ;;
  *) exit 99 ;;
esac
""")
        stub.chmod(0o700)

    def backup(self, mode, primary="postgres-primary"):
        env = dict(os.environ, HOME=str(self.home), PRIMARY=primary,
                   PATH=f"{self.home}:{os.environ['PATH']}")
        return subprocess.run(["bash", HOST / "backup-postgres.sh", mode],
                              env=env, capture_output=True, text=True)

    def test_current_dump_skips_startup(self):
        self.assertIn("current", self.backup("--if-overdue").stdout)

    def test_overdue_dump_retries_and_preserves_previous(self):
        os.utime(self.file, (100, 100))
        self.assertEqual(self.backup("--if-overdue").returncode, 42)
        self.assertEqual(list(self.dumps.glob("*.sql")), [self.file])
        self.assertFalse(list(self.dumps.glob(".postgres-*")))

    def test_incomplete_or_missing_dump_retries(self):
        self.file.write_text("partial")
        self.assertEqual(self.backup("--if-overdue").returncode, 42)
        self.file.unlink()
        self.assertEqual(self.backup("--if-overdue").returncode, 42)

    def test_stop_forces_fresh_dump_and_propagates_failure(self):
        self.assertEqual(self.backup("--before-stop").returncode, 42)

    def test_repeated_stop_skips_absent_primary(self):
        self.assertEqual(self.backup("--before-stop", primary="").returncode, 0)
