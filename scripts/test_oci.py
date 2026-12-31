"""Test the remote registry boundary without requiring any live credentials."""
import hashlib
import tempfile
import sys
import json
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import patch

import yaml

HERE = Path(__file__).resolve().parent
ci = runpy.run_path(str(HERE/'ci/oci.py'))
cli = runpy.run_path(str(HERE/'varavu'))


class OciTest(unittest.TestCase):
    def test_retired_commands_fail_before_touching_either_host(self):
        for args in [('switch','compose'), ('switch','k3s'), ('boot','compose'),
                     ('oci','start'), ('build','ocr-service'), ('ci','logs','sync')]:
            result = subprocess.run([sys.executable, HERE/'varavu', *args],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn('invalid choice', result.stderr)

    def test_missing_node_never_selects_a_local_runtime(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.dict(cli['main'].__globals__, OCI_STATE=Path(folder)/'missing'), \
                    patch('sys.argv', ['varavu','status']), patch('subprocess.run') as run:
                with self.assertRaisesRegex(ValueError, 'prepare --oci'):
                    cli['main']()
                run.assert_not_called()

    def test_tunnel_is_scoped_to_the_oci_overlay(self):
        base = HERE.parent/'k8s'
        self.assertNotIn('cloudflared', subprocess.check_output(
            ['kubectl','kustomize',base/'apps'], text=True))
        rendered = subprocess.check_output(['kubectl','kustomize',base/'oci/apps'], text=True)
        self.assertIn('name: cloudflared-egress', rendered)
        self.assertIn('app: cloudflared', rendered)
        self.assertFalse((base/'sealed/cloudflared-secrets.yaml').exists())

    def test_builder_only(self):
        project = ci['project']('100.64.0.5')
        spec = json.loads(project)
        services = spec['services']
        self.assertEqual(set(services), {'ci-runner','init-cache','buildkitd','cargo-proxy','registry-proxy'})
        self.assertNotIn('/var/lib/rancher', project)
        self.assertNotIn('docker.sock', project)
        self.assertNotIn('registry-client', str(services['buildkitd']))
        self.assertIn('varavu-oci', services['ci-runner']['command'][0])
        self.assertEqual(services['buildkitd']['cpus'], 2.0)
        self.assertEqual(services['registry-proxy']['extra_hosts'][ci['NAME']], '100.64.0.5')
        self.assertNotIn('${', project.replace('$${',''))
        for name in ('registry-proxy', 'cargo-proxy'):
            self.assertTrue((HERE.parent/'k8s/ci'/f'{name}.conf').is_file())
        self.assertTrue(any(r['kind'] == 'ConfigMap' for r in ci['resources']('buildkit')))
        self.assertTrue((HERE.parent/'k8s/system/seccomp/buildkitd.json').is_file())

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
                    cli['oci_registry'](*args)
                else:
                    with self.assertRaisesRegex(ValueError, 'ARM64'):
                        cli['oci_registry'](*args)
            with patch('subprocess.check_output',return_value=b'{}'):
                with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                    cli['oci_registry'](*args)

    def test_manifests(self):
        def render(name):
            return list(yaml.safe_load_all(subprocess.check_output(
                ['kubectl','kustomize',HERE.parent/'k8s/oci'/name])))
        registry = render('registry')
        self.assertEqual(len(registry),5)
        self.assertEqual({d['metadata']['name'] for d in registry}, {'registry','registry-data','registry-config'})
        self.assertEqual({d['metadata']['name'] for d in render('data')}, {'postgres-primary','redis'})
        workloads = [d for d in render('apps') if d['kind'] in ('Deployment','Rollout')]
        self.assertEqual({d['metadata']['name'] for d in workloads}, set(cli['IMAGE_SERVICES']))
        for item in workloads:
            self.assertEqual(item['spec']['replicas'],1)
            self.assertNotIn('sidecar.istio.io/inject', item['spec']['template']['metadata']['labels'])
