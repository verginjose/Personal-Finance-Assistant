"""Unit tests for the zero-dependency Prometheus histogram exporter."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

import metrics


class MetricsTests(unittest.TestCase):
    def setUp(self):
        metrics.reset()

    def tearDown(self):
        metrics.reset()

    def test_empty_exposition_includes_help_and_type(self):
        text = metrics.render_prometheus()
        self.assertIn("# HELP ocr_job_duration_seconds ", text)
        self.assertIn("# TYPE ocr_job_duration_seconds histogram", text)
        self.assertNotIn("ocr_job_duration_seconds_bucket", text)
        self.assertTrue(text.endswith("\n"))

    def test_bucket_counts_sum_count_and_inf(self):
        metrics.observe_ocr_job("single", "success", 0.4)
        metrics.observe_ocr_job("single", "success", 1.5)
        lines = metrics.render_prometheus().splitlines()
        kv = dict(line.split(" ", 1) for line in lines if not line.startswith("#"))
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="single",outcome="success",le="0.25"}'], "0")
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="single",outcome="success",le="0.5"}'], "1")
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="single",outcome="success",le="1"}'], "1")
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="single",outcome="success",le="2.5"}'], "2")
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="single",outcome="success",le="+Inf"}'], "2")
        self.assertEqual(kv['ocr_job_duration_seconds_count{mode="single",outcome="success"}'], "2")
        self.assertAlmostEqual(float(kv['ocr_job_duration_seconds_sum{mode="single",outcome="success"}']), 1.9, places=5)

    def test_separates_labels_and_clamps_negative_duration(self):
        metrics.observe_ocr_job("single", "parse_error", -2.5)
        metrics.observe_ocr_job("batch", "callback_error", 150.0)
        lines = metrics.render_prometheus().splitlines()
        kv = dict(line.split(" ", 1) for line in lines if not line.startswith("#"))
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="single",outcome="parse_error",le="0.05"}'], "1")
        self.assertEqual(kv['ocr_job_duration_seconds_sum{mode="single",outcome="parse_error"}'], "0.0")
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="batch",outcome="callback_error",le="120"}'], "0")
        self.assertEqual(kv['ocr_job_duration_seconds_bucket{mode="batch",outcome="callback_error",le="+Inf"}'], "1")
        self.assertEqual(kv['ocr_job_duration_seconds_count{mode="batch",outcome="callback_error"}'], "1")

    def test_escapes_label_values(self):
        metrics.observe_ocr_job('a"b\\c', "ok\nline", 0.1)
        text = metrics.render_prometheus()
        self.assertIn('mode="a\\"b\\\\c",outcome="ok\\nline"', text)


if __name__ == "__main__":
    unittest.main()
