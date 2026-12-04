"""Check that Kubernetes and Compose run the same PostgreSQL init scripts."""

from pathlib import Path
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[3]


class PostgresInitTests(unittest.TestCase):
    def test_configmap_matches_init_directory(self):
        manifest = yaml.safe_load((ROOT / "k8s/config/infra/postgres-init.yaml").read_text())
        scripts = {
            path.name: path.read_text()
            for path in (ROOT / "db-init").iterdir()
            if path.suffix in {".sql", ".sh"}
        }
        self.assertEqual(manifest["data"], scripts)
