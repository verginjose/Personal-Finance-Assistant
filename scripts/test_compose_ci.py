"""Offline checks for the K3s/Compose registry handoff. No local credentials."""
import io
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import yaml

ci = runpy.run_path(str(Path(__file__).parent/'ci/compose-ci.py'))['up'].__globals__
demand = runpy.run_path(str(ci['CI']/'buildkit-demand.py'))['control']
PVC = 'pvc-1234abcd'
DATA = '/var/lib/rancher/k3s/storage/' + PVC + '_pfa_registry-data'


def resources(namespace, kind, name):
    if kind == 'pvc':
        return dict(status=dict(phase='Bound'), spec=dict(volumeName=PVC), metadata=dict(uid='1234abcd'))
    if kind == 'pv':
        return dict(metadata=dict(name=PVC), spec=dict(
            hostPath=dict(path=DATA),
            claimRef=dict(namespace='pfa', name='registry-data', uid='1234abcd')))
    if kind == 'secret' and name.startswith('ci-tls-'):
        return dict(data={'ca.crt': 'Zml4dHVyZQ=='})
    raise AssertionError((namespace, kind, name))


class ComposeCI(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(tmp)
        self.enterContext(patch.dict(ci, STATE=self.root, RUN=self.root,
                                     OWNER=self.root/'owner', GUARD=self.root/'guard',
                                     kube=resources, output=lambda *args: str(self.root/'owner')))
        self.run = self.enterContext(patch('subprocess.run'))
        self.enterContext(patch('os.chown'))
        self.enterContext(patch('pathlib.Path.is_dir', return_value=True))
        self.enterContext(patch('sys.stdin', buffer=io.BytesIO(b'fixture-registration-token\n')))

    def test_inventory_uses_only_bound_registry_and_scoped_certificates(self):
        ci['prepare']()
        copy = next(c.args[0] for c in self.run.call_args_list if c.args[0][0] == 'skopeo')
        self.assertRegex(copy[-2], r'^docker://127[.]0[.]0[.]1:30500/base/nginx@sha256:[a-f0-9]{64}$')
        inventory = (self.root/'images.env').read_text()
        self.assertIn('REGISTRY_DATA='+DATA, inventory)
        self.assertNotIn('token', inventory)
        self.assertIn('127.0.0.11', (self.root/'cargo-proxy/nginx.conf').read_text())
        self.assertIn('nameservers = ["127.0.0.11"]', (self.root/'buildkitd/buildkitd.toml').read_text())
        self.assertIn('limit_except', (self.root/'registry-proxy/nginx.conf').read_text())
        stack = yaml.safe_load((ci['CI']/'compose.yml').read_text())
        services = stack['services']
        for name, service in services.items():
            for mount in service.get('volumes', []):
                if isinstance(mount, dict):
                    self.assertEqual(name, 'registry')
                    self.assertFalse(mount['bind']['create_host_path'])
                    continue
                self.assertNotIn('docker.sock', mount)
                if mount.startswith('/etc/varavu-ci/'):
                    self.assertTrue((self.root / mount.split(':')[0].split('/etc/varavu-ci/')[1]).exists())
        self.assertFalse(any('registry-client' in x for x in services['buildkitd']['volumes']))
        self.assertEqual(services['registry']['ports'], ['127.0.0.1:30500:5000'])

    def test_failed_refresh_preserves_snapshot_and_validation_checks_live_files(self):
        ci['prepare']()
        self.run.side_effect = subprocess.CalledProcessError(1, 'skopeo')
        with self.assertRaises(subprocess.CalledProcessError):
            ci['prepare']()
        self.run.side_effect = None
        ci['prepare'](validate=True)
        (self.root/'registry/tls/ca.crt').unlink()
        (self.root/'registry/tls/ca.crt').write_bytes(b'stale')
        with self.assertRaisesRegex(ValueError, 'Stale CI snapshot'):
            ci['prepare'](validate=True)
        ci['prepare']()
        self.assertEqual((self.root/'registry/tls/ca.crt').read_bytes(), b'fixture')

    def test_rejects_recreated_claim_and_wrong_volume(self):
        for key, value in [('uid', 'another'), ('name', 'buildkit-cache')]:
            volume = resources('pfa', 'pv', PVC)
            volume['spec']['claimRef'][key] = value
            with self.assertRaises(ValueError):
                ci['registry_path'](resources('pfa', 'pvc', 'registry-data'), volume)

    def test_refuses_live_cluster_and_leftover_container_shims(self):
        ci['prepare']()
        for state, pgrep in [('active', 1), ('inactive', 0), ('inactive', 2)]:
            with self.subTest(state=state, pgrep=pgrep):
                self.run.reset_mock()
                self.run.return_value.returncode = pgrep
                with patch.dict(ci, output=lambda *cmd: state if 'ActiveState' in cmd else str(ci['OWNER'])), \
                        patch('sys.stdin', buffer=io.BytesIO(b'fixture-registration-token\n')), \
                        self.assertRaisesRegex(SystemExit, 'still running'):
                    ci['up']()
                self.assertFalse(ci['OWNER'].exists())
                self.assertFalse(any('up' in c.args[0] for c in self.run.call_args_list))

    def test_guard_stays_until_down_succeeds_and_token_is_removed(self):
        ci['prepare']()
        self.run.return_value.returncode = 1
        with patch.dict(ci, output=lambda *cmd: 'inactive' if 'ActiveState' in cmd else str(ci['OWNER'])):
            ci['up']()
        self.assertFalse((self.root/'registration/token').exists())
        self.assertTrue(ci['OWNER'].exists())
        self.run.side_effect = subprocess.CalledProcessError(1, 'down')
        with self.assertRaises(subprocess.CalledProcessError):
            ci['down']()
        self.assertTrue(ci['OWNER'].exists())
        self.run.side_effect = None
        ci['down']()
        self.assertFalse(ci['OWNER'].exists())

    def test_relabels_registry_storage_when_selinux_is_enabled(self):
        ci['prepare']()
        self.run.reset_mock()
        def fake_run(cmd, **kwargs):
            code = 1 if cmd[0] == 'pgrep' else 0
            return subprocess.CompletedProcess(cmd, code)
        self.run.side_effect = fake_run
        with patch.dict(ci, output=lambda *cmd: 'inactive' if 'ActiveState' in cmd else str(ci['OWNER'])), \
                patch('shutil.which', return_value='/usr/bin/tool'):
            ci['up']()
        cmds = [c.args[0] for c in self.run.call_args_list]
        self.assertIn(['chcon', '-R', '-t', 'container_file_t', '-l', 's0', DATA], cmds)
        self.assertTrue(any(cmd[0] == 'curl' and cmd[-1].endswith('/v2/_catalog') for cmd in cmds))

    def test_compose_does_not_scale_kubernetes(self):
        with patch.dict('os.environ', PFA_CI_RUNTIME='compose'), \
                patch('urllib.request.urlopen') as request:
            demand('start')
            demand('stop')
            request.assert_not_called()
