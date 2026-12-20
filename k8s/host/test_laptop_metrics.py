from pathlib import Path
import subprocess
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

    @patch("laptop_metrics.os.sysconf", side_effect=lambda key: 100 if key == "SC_CLK_TCK" else 4096)
    def test_process_load_and_pid_reuse(self, _):
        previous = {}

        def sample(pid, ticks, start):
            directory = self.sys / str(pid)
            directory.mkdir(exist_ok=True)
            fields = ["0"] * 22
            fields[11], fields[19], fields[21] = str(ticks), str(start), "3"
            (directory / "stat").write_text(f"{pid} (test worker) " + " ".join(fields))

        sample(1, 10, 1)
        sample(2, 10, 2)
        list(metrics.process_metrics(previous, 0, self.sys))
        sample(1, 110, 1)
        sample(2, 60, 2)
        values = list(metrics.process_metrics(previous, 1, self.sys))
        self.assertIn('laptop_process_cpu_cores{process="test_worker"} 1.5', values)
        self.assertIn('laptop_process_single_cpu_cores{process="test_worker"} 1.0', values)
        self.assertIn('laptop_process_rss_bytes{process="test_worker"} 24576', values)
        sample(1, 600, 3)
        self.assertFalse(any("cpu_cores" in line for line in metrics.process_metrics(previous, 1, self.sys)))

    @patch("laptop_metrics.udisks")
    def test_nvme_snapshot_and_unavailable_smart(self, query):
        (self.sys / "class/block/nvme0n1").mkdir(parents=True)
        (self.sys / "class/block/nvme0n1p1").mkdir()
        attrs = {key: {"data": value} for key, value in {
            "percent_used": 6, "avail_spare": 100, "spare_thresh": 10,
            "media_errors": 0, "unsafe_shutdowns": 201,
            "warning_temp_time": 1, "critical_temp_time": 0,
        }.items()}
        query.side_effect = [["/drive"], [1234, ["temperature"]], [[attrs]],
                             subprocess.TimeoutExpired("busctl", 2)]
        output = self.sys / "host.prom"
        metrics.publish(output, self.sys, metrics.slow_metrics(self.sys))
        snapshot = output.read_text()
        self.assertIn('laptop_nvme_updated_seconds{chip="nvme_nvme0"} 1234', snapshot)
        self.assertIn('laptop_nvme_critical_warning{chip="nvme_nvme0"} 1', snapshot)
        self.assertIn('laptop_nvme_percent_used{chip="nvme_nvme0"} 6', snapshot)
        metrics.publish(output, self.sys, metrics.slow_metrics(self.sys))
        self.assertNotIn("laptop_nvme_", output.read_text())
        self.assertIn("laptop_sample_timestamp_seconds", output.read_text())

    def nvidia_device(self):
        device = self.sys / "bus/pci/devices/0000:01:00.0"
        (device / "power").mkdir(parents=True)
        (device / "vendor").write_text("0x10de")
        (device / "class").write_text("0x030200")
        (device / "power/runtime_status").write_text("active")
        return device

    @patch.dict("os.environ", VARAVU_GPU_TEMPERATURE="0")
    @patch("laptop_metrics.subprocess.check_output")
    def test_gpu_is_opt_in(self, query):
        self.nvidia_device()
        self.assertEqual(list(metrics.gpu_temperature(self.sys)), [])
        query.assert_not_called()

    @patch.dict("os.environ", VARAVU_GPU_TEMPERATURE="1")
    @patch("laptop_metrics.subprocess.check_output", return_value="57\n")
    def test_active_gpu_temperature_is_removed_on_suspend(self, query):
        device = self.nvidia_device()
        output = self.sys / "host.prom"
        metrics.publish(output, self.sys)
        self.assertIn("laptop_gpu_temperature_celsius 57.0\n", output.read_text())
        self.assertEqual(query.call_args.args[0], [
            "/usr/bin/nvidia-smi", "--id=0000:01:00.0",
            "--query-gpu=temperature.gpu", "--format=csv,noheader,nounits"])
        for state in ("suspended", "suspending", "unknown"):
            (device / "power/runtime_status").write_text(state)
            metrics.publish(output, self.sys)
            self.assertNotIn("laptop_gpu_", output.read_text())
        query.assert_called_once()

    @patch.dict("os.environ", VARAVU_GPU_TEMPERATURE="1")
    @patch("laptop_metrics.subprocess.check_output")
    def test_unavailable_temperature_keeps_other_readings(self, query):
        self.nvidia_device()
        output = self.sys / "host.prom"
        failures = ["N/A", "nan", "0", FileNotFoundError(), subprocess.TimeoutExpired("nvidia-smi", 2)]
        query.side_effect = failures
        for _ in failures:
            metrics.publish(output, self.sys)
            self.assertNotIn("laptop_gpu_", output.read_text())
            self.assertIn("laptop_sample_timestamp_seconds", output.read_text())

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
