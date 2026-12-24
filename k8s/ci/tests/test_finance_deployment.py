"""Storage-safe removal and restart regression tests (no cluster required)."""
import copy
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('finance_deployment', Path(__file__).resolve().parents[2] / 'finance-deployment.py')
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


def obj(kind, name, namespace='pfa', **extra):
    return {'apiVersion': 'v1', 'kind': kind,
            'metadata': {'name': name, 'namespace': namespace}, **extra}


class FinanceDeploymentTests(unittest.TestCase):
    def setUp(self):
        # Keep the before-stop host backup outside this in-memory cluster test.
        self.enterContext(patch.object(w.subprocess, "run", autospec=True))
        self.objects = {}
        self.calls = []
        self.state = {'selected': 'finance', 'paused': {}}
        self.add(obj('Application', 'pfa-root', 'argocd', spec={}))
        self.add(obj('Application', 'pfa-infra', 'argocd', spec={}))
        self.objects[('argocd', 'Application', 'pfa-infra')]['metadata']['annotations'] = {w.ANNOTATION: 'true'}
        self.add(obj('Deployment', 'frontend', spec={'replicas': 2}))
        self.add(obj('Rollout', 'query-service', spec={'replicas': 2}))
        self.add(obj('StatefulSet', 'postgres', spec={'replicas': 1}))
        self.add(obj('PersistentVolumeClaim', 'data-postgres-0', spec={'volumeName': 'pv-finance'}))
        self.add(obj('Secret', 'database', data={'password': 'c2VjcmV0'}))
        self.add(obj('ConfigMap', 'settings', data={'mode': 'pfa'}))
        self.add(obj('Service', 'frontend', spec={'clusterIP': '10.0.0.1', 'ports': [{'port': 80}]}))
        for name, method in [('kubectl', self.kubectl), ('items', self.items), ('patch', self.patch), ('save', lambda s: None), ('running', lambda: [])]:
            mock = patch.object(w, name, method)
            mock.start()
            self.addCleanup(mock.stop)

    def add(self, resource):
        m = resource['metadata']
        self.objects[(m['namespace'], resource['kind'], m['name'])] = copy.deepcopy(resource)

    def items(self, kind, namespace):
        kind = {'applications': 'Application', 'pvc': 'PersistentVolumeClaim'}.get(kind, kind)
        return [copy.deepcopy(v) for (ns, k, _), v in self.objects.items() if ns == namespace and k == kind]

    def patch(self, kind, name, namespace, value):
        kind = {'pvc': 'PersistentVolumeClaim'}.get(kind, kind)
        self.calls.append(('patch', kind, name, copy.deepcopy(value)))
        w.merge(self.objects[(namespace, kind, name)], value)

    def kubectl(self, *args, body=None):
        self.calls.append((args, copy.deepcopy(body)))
        if args[0] == 'api-resources':
            self.assertEqual(args[-1], 'name')
            return 'sealedsecrets.bitnami.com\nrollouts.argoproj.io\n'
        if args[0] == 'apply':
            self.add(body)
            return ''
        if args[0] == 'patch':
            self.assertEqual(args[1:3], ('pv', 'pv-finance'))
            self.assertEqual(json.loads(args[-1])['spec']['persistentVolumeReclaimPolicy'], 'Retain')
            return ''
        self.assertEqual(args[0], '-n')
        ns, verb, kind = args[1:4]
        kind = {'secret': 'Secret'}.get(kind, kind)
        if verb == 'get':
            return copy.deepcopy(self.objects.get((ns, kind, args[4]), ''))
        self.assertEqual(verb, 'delete')
        self.assertNotIn(kind, ('PersistentVolumeClaim', 'pvc', 'pv', 'Namespace', 'all'))
        for key in list(self.objects):
            if key[:2] == (ns, kind) and (args[4] == '--all' or key[2] == args[4]):
                del self.objects[key]
        return ''

    def test_stop_restore_roundtrip_and_manual_hold(self):
        w.stop(self.state)
        self.assertFalse(w.app_names())
        self.assertFalse(self.items('Deployment', 'pfa'))
        self.assertFalse(self.items('Rollout', 'pfa'))
        self.assertTrue(self.items('pvc', 'pfa'))
        saved = w.archive()
        self.assertEqual(next(o for o in saved if o['kind'] == 'Deployment')['spec']['replicas'], 2)
        w.restore(self.state)
        self.assertEqual(self.items('Deployment', 'pfa')[0]['spec']['replicas'], 2)
        self.assertEqual(self.items('Rollout', 'pfa')[0]['spec']['replicas'], 2)
        self.assertEqual(self.items('StatefulSet', 'pfa')[0]['spec']['replicas'], 1)
        apps = {a['metadata']['name']: a for a in w.app_names()}
        self.assertNotIn(w.ANNOTATION, apps['pfa-root']['metadata'].get('annotations', {}))
        self.assertEqual(apps['pfa-infra']['metadata']['annotations'][w.ANNOTATION], 'true')
        self.assertEqual(self.items('Secret', 'pfa')[0]['data'], {'password': 'c2VjcmV0'})
        self.assertIsNone(w.archive())
        self.assertEqual(self.state['selected'], 'finance')

    def test_repeated_stop_does_not_replace_snapshot(self):
        w.stop(self.state)
        original = w.archive()
        w.stop(self.state)
        self.assertEqual(w.archive(), original)
        w.restore(self.state)
        self.assertEqual(self.items('Deployment', 'pfa')[0]['spec']['replicas'], 2)

    def test_legacy_pause_restores_original_replicas(self):
        self.objects[('pfa', 'Deployment', 'frontend')]['spec']['replicas'] = 0
        self.state['paused']['finance'] = {'pfa/Deployment/frontend': {'spec': {'replicas': 3}}}
        w.stop(self.state)
        w.restore(self.state)
        self.assertEqual(self.items('Deployment', 'pfa')[0]['spec']['replicas'], 3)

    def test_stop_removes_finance_only(self):
        self.add(obj('Application', 'unrelated-root', 'argocd', spec={}))
        self.add(obj('Deployment', 'shared-controller', 'unrelated', spec={'replicas': 1}))
        self.add(obj('Deployment', 'registry', 'pfa-system', spec={'replicas': 1}))
        w.stop(self.state)
        self.assertFalse(self.items('Deployment', 'pfa-system'))
        self.assertTrue(self.items('Deployment', 'unrelated'))
        self.assertEqual([a['metadata']['name'] for a in self.items('Application', 'argocd')], ['unrelated-root'])
        w.restore(self.state)
        self.assertEqual(self.items('Deployment', 'pfa-system')[0]['spec']['replicas'], 1)

    def test_storage_protected_before_scale_down(self):
        w.stop(self.state)
        retain = next(i for i, c in enumerate(self.calls) if c[0] == 'patch' and 'persistentVolumeClaimRetentionPolicy' in c[3].get('spec', {}))
        scale = next(i for i, c in enumerate(self.calls) if c[0] == 'patch' and c[1] == 'StatefulSet' and c[3].get('spec', {}).get('replicas') == 0)
        self.assertLess(retain, scale)

    def test_snapshot_failure_never_deletes_resources(self):
        with patch.object(w.gzip, 'compress', return_value=b'x' * 800000):
            with self.assertRaisesRegex(RuntimeError, 'Snapshot exceeds'):
                w.stop(self.state)
        self.assertTrue(w.app_names())
        self.assertTrue(self.items('StatefulSet', 'pfa'))
        self.assertFalse(any(isinstance(c[0], tuple) and 'delete' in c[0] for c in self.calls))

    def test_partial_cleanup_retry_uses_durable_snapshot(self):
        original = self.kubectl
        def fail_delete(*args, **kwargs):
            if 'delete' in args and 'StatefulSet' in args:
                raise RuntimeError('simulated API outage')
            return original(*args, **kwargs)
        with patch.object(w, 'kubectl', fail_delete):
            with self.assertRaisesRegex(RuntimeError, 'outage'):
                w.stop(self.state)
        self.assertIsNotNone(w.archive())
        w.stop(self.state)
        w.restore(self.state)
        self.assertEqual(self.items('Deployment', 'pfa')[0]['spec']['replicas'], 2)

    def test_partial_restore_retry_recreates_saved_state(self):
        w.stop(self.state)
        original = self.kubectl
        def fail_apply(*args, body=None):
            if body and body['kind'] == 'StatefulSet':
                raise RuntimeError('simulated restore interruption')
            return original(*args, body=body)
        with patch.object(w, 'kubectl', fail_apply):
            with self.assertRaisesRegex(RuntimeError, 'interruption'):
                w.restore(self.state)
        self.assertTrue(w.app_names())
        self.assertIsNotNone(w.archive())
        w.restore(self.state)
        self.assertEqual(self.items('Deployment', 'pfa')[0]['spec']['replicas'], 2)
        self.assertEqual(self.items('StatefulSet', 'pfa')[0]['spec']['replicas'], 1)
        self.assertIsNone(w.archive())

    def test_unknown_pvc_owner_aborts_before_scaling(self):
        self.objects[('pfa', 'PersistentVolumeClaim', 'data-postgres-0')]['metadata']['ownerReferences'] = [{'kind': 'DatabaseOperator'}]
        with self.assertRaisesRegex(RuntimeError, 'Unexpected PVC owner'):
            w.stop(self.state)
        self.assertEqual(self.items('StatefulSet', 'pfa')[0]['spec']['replicas'], 1)

    def test_discovery_requires_the_exact_sealed_secret_resource(self):
        with patch.object(w, 'kubectl', return_value='sealedsecrets.bitnami.com.example\n'):
            self.assertNotIn('SealedSecret', w.available_kinds())
        self.assertIn('SealedSecret', w.available_kinds())

    def test_portable_job_and_sealed_secret(self):
        secret = obj('Secret', 'database')
        secret['metadata']['ownerReferences'] = [{'kind': 'SealedSecret', 'uid': 'old'}]
        clean = w.portable(secret)
        self.assertNotIn('ownerReferences', clean['metadata'])
        self.assertEqual(clean['metadata']['annotations']['sealedsecrets.bitnami.com/managed'], 'true')
        job = obj('Job', 'init', spec={'selector': {'matchLabels': {'controller-uid': 'old'}}, 'template': {'metadata': {'labels': {'controller-uid': 'old', 'app': 'init'}}, 'spec': {}}})
        clean = w.portable(job)
        self.assertNotIn('selector', clean['spec'])
        self.assertEqual(clean['spec']['template']['metadata']['labels'], {'app': 'init'})


if __name__ == '__main__':
    unittest.main()
