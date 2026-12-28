"""Check the Compose runner and Prometheus contract without live account writes."""
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
samples = runpy.run_path(str(HERE/'container-metrics.py'))['cluster_test_samples']
prom = runpy.run_path(str(ROOT/'observability/prometheus/render-cloud.py'))


class ComposeClusterTest(unittest.TestCase):
    def test_session_and_failed_attempt(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            def stamp(name, when):
                path = state/name
                path.touch()
                os.utime(path, (when, when))

            def status(timer='active', service='inactive'):
                return {s.split('{')[0]: int(s.split()[-1])
                        for s in samples(100, state, timer, service)}
            stamp('success', 50)
            self.assertEqual(status('inactive'), {'kube_cronjob_created': 100,
                'kube_cronjob_status_active': 0, 'kube_cronjob_spec_suspend': 1})
            stamp('scheduled', 120)
            self.assertEqual(status(service='activating')['kube_cronjob_status_active'], 1)
            stamp('success', 150)
            stamp('scheduled', 1920)
            failed = status(service='failed')
            self.assertEqual(failed['kube_cronjob_status_last_schedule_time'], 1920)
            self.assertEqual(failed['kube_cronjob_status_last_successful_time'], 150)
            self.assertEqual(failed['kube_cronjob_status_active'], 0)

    def test_scrape_contract(self):
        cfg = prom['render']('https://example.grafana.net/api/prom/push', '123')
        self.assertEqual(cfg['global']['external_labels'], {'runtime':'compose'})
        laptop, = (j for j in cfg['scrape_configs'] if j['job_name']=='laptop')
        rules = laptop['metric_relabel_configs']
        original = repr(rules)
        prom['cluster_test_metrics'](rules)
        self.assertEqual(original, repr(rules))
        self.assertEqual(rules[-1]['target_label'], 'job')
        self.assertEqual(rules[-1]['replacement'], 'workload-state')
        with tempfile.TemporaryDirectory() as tmp:
            for name in ('scheduled','success'):
                (Path(tmp)/name).touch()
            lines = list(samples(1, Path(tmp), 'active', 'inactive'))
            self.assertEqual(len(lines), 5)
            for line in lines:
                name, labels = line.split('{')
                self.assertTrue(labels.startswith('namespace="pfa",cronjob="cluster-test"}'))
                self.assertTrue(re.fullmatch(rules[0]['regex'], name))
                self.assertTrue(re.fullmatch(rules[-1]['regex'], name+';pfa;cluster-test'))
            self.assertFalse(re.fullmatch(rules[-1]['regex'], 'node_cpu_seconds_total;;'))

    def test_runner_propagates_failure_and_reads_credential(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runner = shutil.copy(HERE/'cluster-test-runner.py', root)
            (root/'cluster-test-seed').write_text('test-only')
            (root/'check.py').write_text(
                'import os\nassert os.environ["SEED"] == "test-only"\nraise SystemExit(7)')
            result = subprocess.run(['python3','-IBu',runner], env={'CREDENTIALS_DIRECTORY':tmp},
                                    capture_output=True)
            self.assertEqual(result.returncode, 7)
            self.assertEqual(result.stdout + result.stderr, b'')
