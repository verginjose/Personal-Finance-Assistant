from pathlib import Path
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]
APPS = ROOT / 'k8s/apps'


class CanaryTests(unittest.TestCase):
    def test_named_routes_and_subsets(self):
        routes = yaml.safe_load((APPS / 'mesh-routes.yaml').read_text())['spec']['http']
        rules = {d['metadata']['name']: d['spec'] for d in
                 yaml.safe_load_all((APPS / 'destination-rules.yaml').read_text())}
        for name in ('auth-service', 'command-service', 'query-service'):
            with self.subTest(service=name):
                docs = {d['kind']: d.get('spec') for d in yaml.safe_load_all((APPS / (name + '.yaml')).read_text())}
                spec = docs['Rollout']
                self.assertEqual(spec['replicas'], 2)
                labels = spec['template']['metadata']['labels']
                self.assertLessEqual(docs['Service']['selector'].items(), labels.items())
                self.assertLessEqual(spec['selector']['matchLabels'].items(), labels.items())
                istio = spec['strategy']['canary']['trafficRouting']['istio']
                self.assertEqual(istio['virtualService'], {'name': 'forwarded-hosts', 'routes': [name]})
                dr = istio['destinationRule']
                self.assertEqual(dr['name'], name)
                subsets = [dr['stableSubsetName'], dr['canarySubsetName']]
                self.assertEqual([s['name'] for s in rules[name]['subsets']], subsets)
                route, = [r['route'] for r in routes if r.get('name') == name]
                self.assertEqual([r['weight'] for r in route], [100, 0])
                self.assertEqual([r['destination']['subset'] for r in route], subsets)
                self.assertEqual({r['destination']['host'] for r in route}, {rules[name]['host']})
