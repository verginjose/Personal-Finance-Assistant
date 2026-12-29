"""Exercise promotion selection, recovery and remote commands without host credentials."""
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

p = runpy.run_path(str(Path(__file__).with_name('promote-compose.py')))['reconcile'].__globals__


class Promotion(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.baseline = self.root/'baseline'
        self.owner = self.root/'owner'
        self.owner.touch()
        self.desired = {}
        for app in p['runtime']['apps']:
            source = p['HERE'].parent/'k8s/apps'/f'{app}.yaml'
            self.desired[app] = p['manifest'](app, source.read_text())
        self.baseline.write_text(json.dumps(self.desired))
        self.copy = Mock()
        self.enterContext(patch.dict(p['runtime'], copy_image=self.copy))
        self.enterContext(patch.dict(p['cli'], platform=lambda: 'offline', run_pipe=Mock()))
        self.enterContext(patch.dict(p, BASELINE=self.baseline, OWNER=self.owner,
                                     merged=Mock(return_value=self.desired), call=Mock()))

    def change(self, app):
        self.desired[app] = self.desired[app].split('@')[0]+'@sha256:'+'a'*64

    def test_no_registry_or_unchanged(self):
        self.owner.unlink()
        p['reconcile']('operator')
        p['merged'].assert_not_called()
        self.owner.touch()
        p['reconcile']('operator')
        self.copy.assert_not_called()

    def test_oci_retries_failed_changes_and_skips_modal(self):
        self.change('auth-service')
        self.change('ocr-service')
        old = self.baseline.read_text()
        with patch.dict(p, oci=Mock(side_effect=[RuntimeError(), None])):
            with self.assertRaises(RuntimeError):
                p['reconcile']('operator')
            self.assertEqual(old, self.baseline.read_text())
            p['reconcile']('operator')
            p['reconcile']('operator')
            self.assertEqual(p['oci'].call_count, 2)
            self.assertEqual(list(p['oci'].call_args.args[1]), ['auth-service'])
            self.assertEqual(json.loads(self.baseline.read_text()), self.desired)

    def test_stopped_oci_does_not_start(self):
        with patch.dict(p, output=lambda *args: 'prometheus'):
            with self.assertRaisesRegex(RuntimeError, 'paused'):
                p['oci'](['ssh'], {'auth-service': 'unused'})
            p['cli']['run_pipe'].assert_not_called()

    def test_oci_checks_all_uploads_before_retagging(self):
        with patch.dict(p, output=Mock(side_effect=[' '.join(p['TAGS']), 'sha256:'+'a'*64])):
            p['oci'](['ssh'], {'edge-router': 'varavu/edge-router:'+'a'*64})
            cmd = p['call'].call_args.args[-1]
            subprocess.run(['sh', '-n'], input=cmd, text=True, check=True)
            self.assertLess(cmd.index('image inspect'), cmd.index('trap rollback EXIT'))
            self.assertIn('= "varavu-edge-router"', cmd)
            self.assertIn('--no-deps', cmd)
            self.assertIn('trap - EXIT', cmd)
            self.assertIn('/api/auth/health', cmd)

    def test_fedora_includes_ocr(self):
        self.change('ocr-service')
        with patch.dict(p['cli'], platform=lambda: 'compose'), patch.dict(p, fedora=Mock()):
            p['reconcile']('operator')
            self.assertEqual(list(p['fedora'].call_args.args[0]), ['ocr-service'])

    def test_fedora_rolls_back_failed_health_check(self):
        live = self.root/'live.json'
        old = json.dumps({'services': {'auth-service': {'image': 'old'}}})
        live.write_text(old)
        def seal(name, payload, directory):
            (directory/'live.json.cred').write_text(payload)
        with patch.dict(p, LIVE=live, output=lambda *args: 'auth-service',
                        rollout=Mock(side_effect=[RuntimeError(), None])), patch('os.chdir'), \
                patch.dict(p['runtime'], etc=self.root, seal=seal), patch.dict('os.environ'):
            with self.assertRaises(RuntimeError):
                p['fedora']({'auth-service': 'new'})
            self.assertEqual(live.read_text(), old)
            self.assertEqual(p['rollout'].call_count, 2)
            self.assertFalse((self.root/'live.json.cred').exists())

    def test_rejects_foreign_registry(self):
        with self.assertRaises(ValueError):
            p['manifest']('auth-service', (p['HERE'].parent/'k8s/apps/auth-service.yaml')
                          .read_text().replace('127.0.0.1:30500', 'other.example'))
