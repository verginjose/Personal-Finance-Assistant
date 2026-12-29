"""Check the OCI dashboard and alert routing without cloud credentials."""
from copy import deepcopy
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import oci_rules


class OciTests(unittest.TestCase):
    def test_dashboard_isolation_and_threshold(self):
        for filename, gauge_id, job in (
            ('oci-dashboard.json', 17, 'oci-host'),
            ('oci-data-dashboard.json', 3, 'oci-data-host'),
        ):
            with self.subTest(filename=filename):
                dashboard = json.loads(Path(__file__).with_name(filename).read_text())
                for panel in dashboard['panels']:
                    for target in panel['targets']:
                        self.assertIn('runtime="oci"', target['expr'])
                gauge = next(panel for panel in dashboard['panels'] if panel['id'] == gauge_id)
                self.assertEqual(gauge['type'], 'gauge')
                self.assertIn('quantile_over_time(0.95', gauge['targets'][0]['expr'])
                self.assertIn('[7d:1m]', gauge['targets'][0]['expr'])
                self.assertIn(f'job="{job}"', gauge['targets'][0]['expr'])
                steps = gauge['fieldConfig']['defaults']['thresholds']['steps']
                self.assertEqual(steps[-1], {'value': 20, 'color': 'green'})

    def test_only_legacy_critical_labels_change_once(self):
        live = {r['uid']: r for r in oci_rules.rules(1)}
        for rule in live.values():
            rule['labels']['category'] = 'availability'
            rule['annotations']['custom'] = 'keep'
        writes = []

        class Client:
            def request(self, method, path, body=None):
                if path.startswith('/api/folders/'):
                    return {}
                if path == '/api/org':
                    return {'id': 1}
                if path == oci_rules.API:
                    return list(live.values())
                uid = path.split('/')[-1]
                if method == 'PUT':
                    writes.append(uid)
                    live[uid] = body
                return deepcopy(live[uid])

        with patch.object(oci_rules, 'Grafana', return_value=Client()), \
                patch('sys.argv', ['oci_rules', '--apply']), \
                patch('getpass.getpass', return_value='mock'), patch('builtins.print'):
            oci_rules.main()
            oci_rules.main()
        self.assertCountEqual(writes, ['oci-varavu-https', 'oci-varavu-containers'])
        for uid, rule in live.items():
            self.assertEqual(rule['annotations']['custom'], 'keep')
            self.assertEqual(rule['labels']['category'], 'pods' if uid in writes else 'availability')
