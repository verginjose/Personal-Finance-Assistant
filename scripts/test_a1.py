"""Test the remote registry boundary without requiring any live credentials."""
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import patch

import yaml

HERE = Path(__file__).resolve().parent
ci = runpy.run_path(str(HERE/'ci/a1.py'))
cli = runpy.run_path(str(HERE/'varavu'))


class A1Test(unittest.TestCase):
    def test_builder_only(self):
        project = ci['project']('100.64.0.5')
        spec = json.loads(project)
        services = spec['services']
        self.assertEqual(set(services), {'ci-runner','init-cache','buildkitd','cargo-proxy','registry-proxy'})
        self.assertNotIn('/var/lib/rancher', project)
        self.assertNotIn('docker.sock', project)
        self.assertNotIn('registry-client', str(services['buildkitd']))
        self.assertIn('varavu-a1', services['ci-runner']['command'][0])
        self.assertEqual(services['buildkitd']['cpus'], 2.0)
        self.assertEqual(services['registry-proxy']['extra_hosts'][ci['NAME']], '100.64.0.5')
        self.assertNotIn('${', project.replace('$${',''))

    def test_no_public_endpoints(self):
        for ip in ['8.8.8.8', '127.0.0.1', '100.128.0.1', 'example.org']:
            with self.assertRaises(ValueError):
                ci['address'](ip)

    def test_registry_checks_digest_and_architecture(self):
        def digest(data):
            return 'sha256:'+hashlib.sha256(data).hexdigest()
        for arch in ('arm64','amd64'):
            cfg = json.dumps(dict(os='linux', architecture=arch)).encode()
            manifest = json.dumps(dict(config=dict(digest=digest(cfg)))).encode()
            args = ('100.64.0.5','auth-service',digest(manifest))
            with patch('subprocess.check_output',side_effect=[manifest,cfg]):
                if arch == 'arm64':
                    cli['a1_registry'](*args)
                else:
                    with self.assertRaisesRegex(ValueError, 'ARM64'):
                        cli['a1_registry'](*args)
            with patch('subprocess.check_output',return_value=b'{}'):
                with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                    cli['a1_registry'](*args)

    def test_manifests(self):
        def render(name):
            return list(yaml.safe_load_all(subprocess.check_output(
                ['kubectl','kustomize',HERE.parent/'k8s/a1'/name])))
        registry = render('registry')
        self.assertEqual(len(registry),5)
        self.assertEqual({d['metadata']['name'] for d in registry}, {'registry','registry-data','registry-config'})
        self.assertEqual({d['metadata']['name'] for d in render('data')}, {'postgres-primary','redis'})
        workloads = [d for d in render('apps') if d['kind'] in ('Deployment','Rollout')]
        self.assertEqual({d['metadata']['name'] for d in workloads}, set(cli['OCI_IMAGE_TAGS']))
        for item in workloads:
            self.assertEqual(item['spec']['replicas'],1)
            self.assertNotIn('sidecar.istio.io/inject', item['spec']['template']['metadata']['labels'])
