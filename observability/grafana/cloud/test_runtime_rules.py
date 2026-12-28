import importlib.util
from pathlib import Path
import tempfile
import unittest

from import_cloud import alerts
from runtime_rules import ACTIVE, DEPENDENT, HEARTBEAT_RULE, DS, TOTAL, host_signal, additions, migrate, plan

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
                if r['uid'] == 'varavu-compose-synthetic-overdue':
                    self.assertEqual(r['labels']['category'], 'application')
                    self.assertEqual(r['for'], '1m')
                    self.assertEqual(r['data'][-1]['model']['conditions'][0]['evaluator']['params'], [2700])
                else:
                    self.assertEqual(r['labels']['category'],'pods')
        for uid in DEPENDENT:
            rule = migrate(self.rules[uid])
            expr = rule['data'][0]['model']['expr']
            self.assertIn(ACTIVE['shared'], expr)
            self.assertEqual(rule['noDataState'], 'OK')
            if self.rules[uid]['noDataState'] == 'Alerting':
                self.assertIn('or on() vector(', expr)
        heartbeat = migrate(self.rules[HEARTBEAT_RULE])
        self.assertEqual(heartbeat['noDataState'], 'OK')
        self.assertIn('varavu-forwarder|vector-heartbeat', heartbeat['data'][1]['model']['expr'])
        self.assertEqual(heartbeat['data'][2]['model']['expression'], '$A * ($L > 0)')
        self.assertEqual(heartbeat['data'][-1]['model']['expression'], 'G')
        for uid, original in self.rules.items():
            if uid == HEARTBEAT_RULE:
                continue
            rule = migrate(original)
            self.assertEqual(rule['noDataState'], 'OK', uid)
            self.assertFalse(rule['isPaused'], uid)
            gate = f'({TOTAL} > 0)' if host_signal(uid) else ACTIVE[rule['labels']['runtime']]
            self.assertTrue(any(gate in q['model'].get('expr', '') for q in rule['data']), uid)

    def test_upgrade_existing_v1(self):
        class Client:
            def request(client, method, path):
                return list(self.rules.values())
        for _, rule in plan(Client())[1]:
            uid = rule['uid']
            if uid in DEPENDENT or host_signal(uid):
                rule = self.rules[uid]
            if uid == HEARTBEAT_RULE:
                rule = self.rules[uid]
                rule['for'] = '2m0s'
            rule['annotations']['varavu_switch'] = 'v1'
            self.rules[uid] = rule
        self.rules['pfa-laptop-collector']['isPaused'] = True
        changes = plan(Client())[1]
        self.assertEqual({r['uid'] for _,r in changes}, DEPENDENT | {HEARTBEAT_RULE} | {uid for uid in self.rules if host_signal(uid)})
        for method, rule in changes:
            self.assertEqual(method, 'PUT')
            self.rules[rule['uid']] = rule
        self.assertTrue(self.rules['pfa-laptop-collector']['isPaused'])
        self.assertEqual(self.rules[HEARTBEAT_RULE]['for'], '10m')
        self.assertEqual(self.rules[HEARTBEAT_RULE]['data'][1]['datasourceUid'], 'cloud-loki')
        self.assertEqual(plan(Client())[1], [])

    def test_switch_noise_upgrade(self):
        class Client:
            def request(client, method, path):
                return list(self.rules.values())

        for _, rule in plan(Client())[1]:
            self.rules[rule['uid']] = rule
        heartbeat = self.rules[HEARTBEAT_RULE]
        heartbeat['annotations']['varavu_switch'] = 'v2'
        del heartbeat['data'][1:3]
        heartbeat['data'][-1]['model']['expression'] = 'A'
        heartbeat['for'] = '4m'
        down = self.rules['varavu-compose-down']
        down.update({'for': '2m0s', 'isPaused': True})
        for uid in ('pfa-cloud-logs-volume-low', 'pfa-cloud-metrics-volume-low'):
            self.assertNotIn(uid, self.rules)
            self.rules[uid] = dict(heartbeat, uid=uid)
        changes = plan(Client())[1]
        self.assertEqual(len(changes), 4)
        for method, rule in changes:
            if method == 'DELETE':
                self.assertTrue(rule['uid'].endswith('-volume-low'))
                del self.rules[rule['uid']]
            else:
                self.rules[rule['uid']] = rule
        self.assertEqual(self.rules[HEARTBEAT_RULE]['for'], '10m')
        self.assertEqual(self.rules[HEARTBEAT_RULE]['data'][1]['datasourceUid'], 'cloud-loki')
        self.assertEqual(self.rules['varavu-compose-down']['for'], '5m')
        self.assertTrue(self.rules['varavu-compose-down']['isPaused'])
        self.assertEqual(plan(Client())[1], [])

    def test_idempotent(self):
        class Client:
            def request(client, method, path):
                return list(self.rules.values())
        _, changes = plan(Client())
        self.assertEqual(len(changes),61)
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
            self.assertIn('varavu_container_up{service="edge-router"} 0',samples)
            self.assertIn('varavu_container_memory_bytes{service="redis"} 400',samples)
            self.assertIn('varavu_container_cpu_seconds_total{service="redis"} 3.0',samples)
            self.assertIn('varavu_container_up{service="redis"} 0',
                          list(metrics.sample(f'redis {cid} running unhealthy 2',Path(d))))


if __name__ == '__main__':
    unittest.main()
