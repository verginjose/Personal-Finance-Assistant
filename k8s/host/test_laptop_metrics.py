from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import laptop_metrics as metrics


class HostMetricsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.sys = Path(tmp.name)

    def test_publish_replaces_previous_snapshot(self):
        output = self.sys / "host.prom"
        output.write_text("stale_counter 1\n")
        metrics.publish(output, self.sys)
        self.assertNotIn("stale_counter", output.read_text())
        self.assertIn("laptop_sample_timestamp_seconds", output.read_text())
        self.assertEqual(output.stat().st_mode & 0o777, 0o644)
        self.assertEqual(list(self.sys.glob("*.prom")), [output])

    def test_skip_virtual_interfaces(self):
        for name in ("wlp0s20f3", "cni0", "lo"):
            path = self.sys / "class/net" / name
            (path / "statistics").mkdir(parents=True)
            (path / "statistics/rx_bytes").write_text("4096")
            if name == "wlp0s20f3":
                (path / "device").mkdir()
        self.assertEqual(list(metrics.network_metrics(self.sys)),
                         ['laptop_net_rx_bytes_total{device="wlp0s20f3"} 4096'])

    @patch("laptop_metrics.os.statvfs")
    def test_use_available_blocks_and_skip_inaccessible_paths(self, stat):
        stat.side_effect = [type("FS", (), dict(f_bavail=4, f_blocks=16, f_frsize=1024)),
                            PermissionError(), FileNotFoundError()]
        self.assertEqual(list(metrics.filesystem_metrics()),
                         ['laptop_fs_size_bytes{path="/"} 16384', 'laptop_fs_available_bytes{path="/"} 4096'])
