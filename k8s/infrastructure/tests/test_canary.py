from pathlib import Path
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]
APPS = ROOT / 'k8s/apps'


class CanaryTests(unittest.TestCase):
    def test_analysis_evaluates_three_range_samples(self):
        spec = yaml.safe_load((APPS / 'canary-analysis.yaml').read_text())['spec']
        metrics = [metric for metric in spec['metrics'] if 'prometheus' in metric['provider']]
        self.assertEqual(len(metrics), 2)
        for metric in metrics:
            self.assertGreaterEqual(metric['count'], metric['failureLimit'] +
                                    metric.get('consecutiveSuccessLimit', 0))
            self.assertEqual(metric['count'], 1)
            self.assertEqual(metric['initialDelay'], '300s')
            query = metric['provider']['prometheus']['query']
            self.assertIn('>= 10)', query)
            self.assertNotIn('[30s]', query)
            self.assertGreaterEqual(query.count('[270s]'), 2)
            self.assertEqual(metric['provider']['prometheus']['rangeQuery'],
                             {'start': 'now() - duration("30s")', 'end': 'now()', 'step': '15s'})
            for key in ('successCondition', 'failureCondition'):
                self.assertTrue(metric[key].startswith('len(result) == 3 && all(result, # '))
                self.assertTrue(metric[key].endswith(')'))

    def test_named_routes_and_subsets(self):
        routes = yaml.safe_load((APPS / 'mesh-routes.yaml').read_text())['spec']['http']
        rules = {d['metadata']['name']: d['spec'] for d in
                 yaml.safe_load_all((APPS / 'destination-rules.yaml').read_text())}
        for name in ('auth-service', 'command-service', 'query-service'):
            with self.subTest(service=name):
                docs = {d['kind']: d.get('spec') for d in yaml.safe_load_all((APPS / (name + '.yaml')).read_text())}
                spec = docs['Rollout']
                self.assertGreater(spec['progressDeadlineSeconds'], 300)
                self.assertEqual(spec['replicas'], 2)
                labels = spec['template']['metadata']['labels']
                self.assertLessEqual(docs['Service']['selector'].items(), labels.items())
                self.assertLessEqual(spec['selector']['matchLabels'].items(), labels.items())
                canary = spec['strategy']['canary']
                self.assertEqual(canary['canaryMetadata']['labels']['release-track'], 'canary')
                template = yaml.safe_load((APPS / 'canary-analysis.yaml').read_text())
                self.assertEqual(len(canary['steps']), 4)
                for index, weight in [(0, 10), (2, 50)]:
                    self.assertEqual(canary['steps'][index]['setWeight'], weight)
                    gate = canary['steps'][index + 1]['analysis']
                    self.assertEqual(gate['templates'], [{'templateName': template['metadata']['name']}])
                    self.assertEqual(gate['args'], [
                        {'name': 'service', 'value': name},
                        {'name': 'revision', 'valueFrom': {'podTemplateHashValue': 'Latest'}},
                    ])
                istio = canary['trafficRouting']['istio']
                self.assertEqual(istio['virtualService'], {'name': 'forwarded-hosts', 'routes': [name]})
                dr = istio['destinationRule']
                self.assertEqual(dr['name'], name)
                subsets = [dr['stableSubsetName'], dr['canarySubsetName']]
                self.assertEqual([s['name'] for s in rules[name]['subsets']], subsets)
                route, = [r['route'] for r in routes if r.get('name') == name]
                self.assertEqual([r['weight'] for r in route], [100, 0])
                self.assertEqual([r['destination']['subset'] for r in route], subsets)
                self.assertEqual({r['destination']['host'] for r in route}, {rules[name]['host']})
