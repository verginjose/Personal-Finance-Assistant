"""Exercise Grafana Cloud sync without live credentials."""
from copy import deepcopy
import unittest

import import_cloud
import oci_rules
import runtime_rules
import sync_all


class FakeClient:
    def __init__(self, rules):
        self.rules = {r['uid']: deepcopy(r) for r in rules}
        self.calls = []

    def request(self, method, path, body=None):
        self.calls.append((method, path))
        if path == '/api/org':
            return {'id': 1}
        if path == '/api/v1/provisioning/alert-rules' and method == 'GET':
            return list(self.rules.values())
        if path.startswith('/api/v1/provisioning/alert-rules') and method in ('PUT', 'POST'):
            uid = body['uid']
            self.rules[uid] = deepcopy(body)
            return body
        if path == '/api/dashboards/db' and method == 'POST':
            return {'status': 'success', 'url': '/d/' + body['dashboard']['uid']}
        raise AssertionError((method, path))


class SyncAllTests(unittest.TestCase):
    def _live_rules(self):
        live = []
        for group in import_cloud.alerts('grafanacloud-prom', 1, True, 'grafanacloud-logs'):
            for rule in group['rules']:
                if rule['uid'] in runtime_rules.RETIRED:
                    continue
                gated = runtime_rules.gated(rule, runtime_rules.platform(rule))
                gated['annotations']['varavu_switch'] = 'v1'
                live.append(gated)
        for rule in oci_rules.rules(1):
            live.append(rule)
        return live

    def test_check_mode_never_writes(self):
        client = FakeClient(self._live_rules())
        actions = sync_all.sync(client, check=True)
        self.assertTrue(any(a[0] == 'dashboard' and a[1] == 'varavu-oci' for a in actions))
        self.assertTrue(all(method == 'GET' for method, _ in client.calls))

    def test_updates_changed_rule_while_preserving_runtime_gate(self):
        live = self._live_rules()
        for rule in live:
            if rule['uid'] == 'pfa-istio-missing':
                rule['data'][0]['model']['expr'] = 'stale_expr'
        client = FakeClient(live)
        actions = sync_all.sync(client, alerts_only=True)
        self.assertEqual(actions, [('alert:PUT', 'varavu-k3s', 'pfa-istio-missing')])
        updated = client.rules['pfa-istio-missing']
        self.assertEqual(updated['annotations']['varavu_switch'], 'v1')
        self.assertIn('and on()', updated['data'][0]['model']['expr'])
        self.assertNotIn('frontend|', updated['data'][0]['model']['expr'])

    def test_oci_only_skips_k3s_dashboards_and_rules(self):
        client = FakeClient(self._live_rules())
        actions = sync_all.sync(client, oci_only=True)
        self.assertEqual(actions, [
            ('dashboard', 'varavu-oci', 'varavu-oci-overview'),
            ('dashboard', 'varavu-oci', 'varavu-oci-data'),
            ('dashboard', 'varavu-oci', 'varavu-oci-logs'),
        ])
