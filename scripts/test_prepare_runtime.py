"""Exercise the private installer inputs without a live cluster or Docker."""
import base64
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml

root = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('prepare', root / 'scripts/prepare-runtime.py')
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


def fixture(kind, name):
    if kind == 'secret':
        if name == 'grafana-cloud-metrics':
            values = dict(token='test', username='123', url='https://example.grafana.net/api/prom/push')
        elif name == 'auth-recovery-mail':
            values = dict(BREVO_API_KEY='test', BREVO_SENDER_EMAIL='test@example.com')
        else:
            # Use only field names, never sealed credential values.
            keys = yaml.safe_load((root / f'k8s/sealed/{name}.yaml').read_text())['spec']['encryptedData']
            values = {key: 'test$#@:' for key in keys}
        return {'data': {k: base64.b64encode(v.encode()).decode() for k, v in values.items()}}
    if kind == 'configmap':
        if name == 'ocr-service-config':
            return {'data': {'MINIO_SECURE': 'false'}}
        if name == 'postgres-security':
            return yaml.safe_load((root / 'k8s/config/infra/postgres-security.yaml').read_text())
        return {'data': {'rabbitmq.conf': 'example'}}
    docs = yaml.safe_load_all((root / f'k8s/apps/{name}.yaml').read_text())
    return next(doc for doc in docs if doc and doc['kind'].lower() == kind)


class Preparation(unittest.TestCase):
    def test_inputs(self):
        with tempfile.TemporaryDirectory() as d, patch.object(prepare, 'etc', Path(d)), \
             patch.object(prepare, 'get', fixture), patch.object(prepare.os, 'chown'), \
             patch.object(prepare.os, 'umask'), patch.object(prepare.sp, 'run') as run, \
             patch.object(prepare.sp, 'check_output', side_effect=['user:x:999:999:', 'config']):
            prepare.prepare()
            self.assertEqual(run.call_count, 6)
            config = json.loads((Path(d) / 'live.json').read_text())
            self.assertEqual(set(config['services']), set(prepare.apps))
            self.assertEqual((Path(d) / 'live.json').stat().st_mode & 0o777, 0o600)
            self.assertIn('%24%23%40%3A', (Path(d) / 'compose.env').read_text())
            self.assertIn('samenet', (Path(d) / 'pg-security/pg_hba.conf').read_text())
            for service in ('auth-service', 'command-service', 'query-service'):
                self.assertEqual(config['services'][service]['environment']['PGSSLMODE'], 'verify-full')

    def test_multiline_rejected(self):
        with self.assertRaises(ValueError):
            prepare.dotenv({'DB_PASSWORD': 'bad\nvalue'})


class ImageRefresh(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(prepare, 'etc', self.folder))
        self.live = self.folder / 'live.json'
        self.objects = {}
        for app in prepare.apps:
            obj = fixture('deployment' if app == 'edge-router' else 'rollout', app)
            count = obj['spec']['replicas']
            obj['metadata']['generation'] = 7
            obj['status'] = dict(observedGeneration='7', phase='Healthy', replicas=count,
                                 updatedReplicas=count, availableReplicas=count,
                                 currentPodHash='active', stableRS='active')
            self.objects[app] = obj
        self.enterContext(patch.object(prepare, 'get', lambda kind, app: self.objects[app]))
        self.images = prepare.deployed_images()
        self.services = {name: dict(image=image, pull_policy='never', environment={'KEEP': 'unchanged'})
                         for name, (_, image) in self.images.items()}
        self.services['frontend']['image'] = 'varavu/frontend:previous'
        self.original = json.dumps({'services': self.services})
        self.live.write_text(self.original)
        self.run = self.enterContext(patch.object(prepare.sp, 'run'))
        self.run.return_value.returncode = 0

    def test_only_changed_and_pruned_images_are_copied(self):
        def command(args, **kwargs):
            result = prepare.sp.CompletedProcess(args, 0)
            if args == ['docker', 'image', 'inspect', self.images['auth-service'][1]]:
                result.returncode = 1
            if args[0] == 'bash':
                self.assertEqual(self.live.read_text(), self.original)
                staged = Path(args[-1])
                self.assertEqual(staged.stat().st_mode & 0o777, 0o600)
                self.assertEqual(json.loads(staged.read_text())['services']['frontend']['image'],
                                 self.images['frontend'][1])
            return result

        self.run.side_effect = command
        prepare.refresh_images()
        copies = [call.args[0][-2:] for call in self.run.call_args_list if call.args[0][0] == 'skopeo']
        self.assertEqual(copies, [['docker://' + self.images[name][0], 'docker-daemon:' + self.images[name][1]]
                                  for name in ('frontend', 'auth-service')])
        self.services['frontend']['image'] = self.images['frontend'][1]
        self.assertEqual(json.loads(self.live.read_text())['services'], self.services)
        self.assertEqual(self.live.stat().st_mode & 0o777, 0o600)

    def test_copy_inspect_and_config_failures_leave_previous_config(self):
        for fail in ['skopeo', 'docker', 'bash']:
            def command(args, **kwargs):
                if args[0] == fail and kwargs.get('check'):
                    raise prepare.sp.CalledProcessError(1, args)
                return prepare.sp.CompletedProcess(args, 0)

            with self.subTest(fail=fail), self.assertRaises(prepare.sp.CalledProcessError):
                self.run.side_effect = command
                prepare.refresh_images()
            self.assertEqual(self.live.read_text(), self.original)
            self.assertEqual(list(self.folder.iterdir()), [self.live])

    def test_unfinished_rollout_and_stale_deployment_stop_before_copy(self):
        for name, status in [('frontend', {'phase': 'Progressing'}),
                             ('command-service', {'stableRS': 'old'}),
                             ('edge-router', {'observedGeneration': 6})]:
            with self.subTest(name=name), patch.dict(self.objects[name]['status'], status):
                with self.assertRaisesRegex(RuntimeError, name):
                    prepare.refresh_images()
                self.run.assert_not_called()

    def test_deployment_change_during_copy_rejects_candidate(self):
        changed = {**self.images, 'frontend': ('changed', 'changed')}
        with patch.object(prepare, 'deployed_images', side_effect=[self.images, changed]):
            with self.assertRaisesRegex(RuntimeError, 'changed during refresh'):
                prepare.refresh_images()
        self.assertEqual(self.live.read_text(), self.original)
        self.assertEqual(list(self.folder.iterdir()), [self.live])


if __name__ == '__main__':
    unittest.main()
