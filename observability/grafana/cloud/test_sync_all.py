"""Exercise Grafana Cloud OCI sync without live credentials."""
from copy import deepcopy
import unittest

import oci_rules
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
        return list(oci_rules.rules(1))

    def test_check_mode_never_writes(self):
        client = FakeClient(self._live_rules())
        actions = sync_all.sync(client, check=True)
        self.assertEqual(actions, [
            ('dashboard', 'varavu-oci', 'varavu-oci-overview'),
            ('dashboard', 'varavu-oci', 'varavu-oci-data'),
            ('dashboard', 'varavu-oci', 'varavu-oci-logs'),
        ])
        self.assertTrue(all(method == 'GET' for method, _ in client.calls))

    def test_updates_changed_oci_rule(self):
        live = self._live_rules()
        first_uid = live[0]['uid']
        live[0]['data'][0]['model']['expr'] = 'stale_expr'
        client = FakeClient(live)
        actions = sync_all.sync(client, alerts_only=True)
        self.assertEqual(actions, [('alert:PUT', 'varavu-oci', first_uid)])
        self.assertNotEqual(client.rules[first_uid]['data'][0]['model']['expr'], 'stale_expr')

    def test_cloud_url_rejects_non_cloud_and_credentials(self):
        for url in ('http://example.grafana.net', 'https://grafana.net.evil.test',
                    'https://user:pass@stack.grafana.net', 'https://stack.grafana.net/redirect'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                sync_all.Grafana(url, 'placeholder')
