import importlib.util
from pathlib import Path
import tempfile
import unittest

from import_cloud import alerts
from runtime_rules import ACTIVE, DS, additions, migrate, plan

spec = importlib.util.spec_from_file_location('metrics',Path(__file__).resolve().parents[3]/'scripts/container-metrics.py')
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.groups = list(alerts(DS, 1, True, 'cloud-loki'))
        self.rules = {r['uid']:r for g in self.groups for r in g['rules']}

    def test_platforms(self):
        for uid in ['pfa-app-pod-count-low','pfa-synthetic-overdue','pfa-target-down']:
            r = migrate(self.rules[uid])
            self.assertIn(ACTIVE['k3s'],r['data'][0]['model']['expr'])
            self.assertEqual(r['noDataState'],'OK')
            self.assertEqual(r['folderUID'],'varavu-k3s')
        loki = migrate(self.rules['pfa-cloud-loki-missing'])
        self.assertEqual(loki['data'][-1]['model']['expression'],'G')
        self.assertEqual(loki['data'][0]['model']['expr'],self.rules[loki['uid']]['data'][0]['model']['expr'])
        self.assertIn(ACTIVE['k3s'],loki['data'][1]['model']['expr'])
        for r in additions(self.groups[-1]['rules'][0]):
            if r['uid'].startswith('varavu-compose-'):
                self.assertIn(ACTIVE['compose'],r['data'][0]['model']['expr'])
                self.assertEqual(r['labels']['category'],'pods')
        self.assertEqual(migrate(self.rules['pfa-web-down'])['noDataState'],'Alerting')

    def test_idempotent(self):
        class Client:
            def request(client, method, path):
                return list(self.rules.values())
        _, changes = plan(Client())
        self.assertEqual(len(changes),62)
        for _,r in changes:
            self.rules[r['uid']] = r
        self.assertEqual(plan(Client())[1],[])

    def test_container_health_and_counters(self):
        cid='a'*64
        with tempfile.TemporaryDirectory() as d:
            scope=Path(d)/f'docker-{cid}.scope'
            scope.mkdir()
            for name, value in [('cpu.stat','usage_usec 3000000'),('memory.current','500'),
                                ('memory.stat','inactive_file 100'),('memory.max','900')]:
                (scope/name).write_text(value)
            samples=list(metrics.sample(f'redis {cid} running healthy 2',Path(d)))
            self.assertIn('varavu_container_up{service="redis"} 1',samples)
            self.assertIn('varavu_container_up{service="frontend"} 0',samples)
            self.assertIn('varavu_container_memory_bytes{service="redis"} 400',samples)
            self.assertIn('varavu_container_cpu_seconds_total{service="redis"} 3.0',samples)
            self.assertIn('varavu_container_up{service="redis"} 0',
                          list(metrics.sample(f'redis {cid} running unhealthy 2',Path(d))))


if __name__ == '__main__':
    unittest.main()
