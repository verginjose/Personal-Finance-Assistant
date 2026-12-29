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
            calls = run.call_args_list
            self.assertEqual(sum(c.args[0][0] == 'skopeo' for c in calls), 5)
            sealed = {}
            for call in calls:
                args = call.args[0]
                if args[0] != 'systemd-creds':
                    continue
                label = Path(args[-1]).stem
                self.assertEqual(args[:-1], ['systemd-creds', 'encrypt', '--with-key=host',
                                             '--name=' + label, '-'])
                self.assertTrue(call.kwargs['check'])
                sealed[label] = call.kwargs['input'].decode()
            self.assertEqual(set(sealed), {
                'compose.env', 'live.json', 'rabbitmq.conf', 'metrics.token',
                'metrics.postgres-password', 'metrics.prometheus.yml',
                'postgres-tls.tls.key', 'postgres-tls.ca.crt', 'postgres-tls.tls.crt',
                'pg-security.pg_hba.conf', 'pg-security.pg_ident.conf', 'pg-security.passwd'})
            self.assertEqual(list(Path(d).iterdir()), [])
            config = json.loads(sealed['live.json'])
            self.assertEqual(set(config['services']), set(prepare.apps))
            self.assertIn('%24%23%40%3A', sealed['compose.env'])
            self.assertIn('samenet', sealed['pg-security.pg_hba.conf'])
            for service in ('auth-service', 'command-service', 'query-service'):
                self.assertEqual(config['services'][service]['environment']['PGSSLMODE'], 'verify-full')

    def test_multiline_rejected(self):
        with self.assertRaises(ValueError):
            prepare.dotenv({'DB_PASSWORD': 'bad\nvalue'})


class ImageRefresh(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(prepare, 'etc', self.folder))
        runtime = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(prepare, 'runtime', runtime))
        self.enterContext(patch.dict(prepare.os.environ, RUNTIME_DIRECTORY=str(runtime)))
        self.live = runtime / 'live.json'
        self.sealed = self.folder / 'live.json.cred'
        self.sealed.write_bytes(b'previous encrypted credential')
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
        self.enterContext(patch.object(prepare, 'DEPLOY_WAIT_SECONDS', 0))
        self.images = prepare.deployed_images()
        self.services = {name: dict(image=image, pull_policy='never', environment={'KEEP': 'unchanged'})
                         for name, (_, image) in self.images.items()}
        self.services['query-service']['image'] = 'varavu/query-service:previous'
        self.original = json.dumps({'services': self.services})
        self.live.write_text(self.original)
        self.run = self.enterContext(patch.object(prepare.sp, 'run'))
        self.run.side_effect = self.command

    def command(self, args, **kwargs):
        if args[0] == 'systemd-creds':
            self.assertEqual(args[1:-1], ['encrypt', '--with-key=host', '--name=live.json', '-'])
            self.assertEqual(kwargs['input'], self.live.read_bytes())
            self.assertEqual(Path(args[-1]).parent.parent, self.folder)
            Path(args[-1]).write_bytes(b'new encrypted credential')
        return prepare.sp.CompletedProcess(args, 0)

    def assert_previous_credential(self):
        self.assertEqual(self.sealed.read_bytes(), b'previous encrypted credential')
        self.assertEqual(list(self.folder.iterdir()), [self.sealed])

    def test_only_changed_and_pruned_images_are_copied(self):
        def command(args, **kwargs):
            result = self.command(args, **kwargs)
            if args == ['docker', 'image', 'inspect', self.images['auth-service'][1]]:
                result.returncode = 1
            if args[0] == 'bash':
                self.assert_previous_credential()
                self.assertEqual(args, ['bash', 'scripts/runtime.sh', 'config'])
                self.assertEqual(json.loads(self.live.read_text())['services']['query-service']['image'],
                                 self.images['query-service'][1])
            return result

        self.run.side_effect = command
        prepare.refresh_images()
        copies = [call.args[0][-2:] for call in self.run.call_args_list if call.args[0][0] == 'skopeo']
        self.assertEqual(copies, [['docker://' + self.images[name][0], 'docker-daemon:' + self.images[name][1]]
                                  for name in ('auth-service', 'query-service')])
        self.services['query-service']['image'] = self.images['query-service'][1]
        self.assertEqual(json.loads(self.live.read_text())['services'], self.services)
        self.assertEqual(self.sealed.read_bytes(), b'new encrypted credential')
        self.assertEqual(list(self.folder.iterdir()), [self.sealed])
        self.assertEqual(self.sealed.stat().st_mode & 0o777, 0o600)

    def test_copy_inspect_and_config_failures_leave_previous_config(self):
        for fail in ['skopeo', 'docker', 'bash', 'systemd-creds']:
            def command(args, **kwargs):
                if args[0] == fail and kwargs.get('check'):
                    raise prepare.sp.CalledProcessError(1, args)
                return prepare.sp.CompletedProcess(args, 0)

            with self.subTest(fail=fail), self.assertRaises(prepare.sp.CalledProcessError):
                self.run.side_effect = command
                prepare.refresh_images()
            self.assert_previous_credential()

    def test_refresh_requires_private_runtime(self):
        with patch.dict(prepare.os.environ, RUNTIME_DIRECTORY='/tmp'):
            with self.assertRaisesRegex(RuntimeError, 'systemd runtime'):
                prepare.refresh_images()
        self.run.assert_not_called()
        self.assert_previous_credential()

    def test_unfinished_rollout_and_stale_deployment_stop_before_copy(self):
        for name, status in [('query-service', {'phase': 'Progressing'}),
                             ('command-service', {'stableRS': 'old'}),
                             ('edge-router', {'observedGeneration': 6})]:
            with self.subTest(name=name), patch.dict(self.objects[name]['status'], status):
                with self.assertRaisesRegex(RuntimeError, name):
                    prepare.refresh_images()
                self.run.assert_not_called()

    def test_refresh_waits_for_progressing_rollout_to_become_healthy(self):
        self.objects['auth-service']['status']['phase'] = 'Progressing'

        def advance(_seconds):
            self.objects['auth-service']['status']['phase'] = 'Healthy'

        with patch.object(prepare, 'DEPLOY_WAIT_SECONDS', 30), \
                patch.object(prepare.time, 'sleep', side_effect=advance) as sleep:
            prepare.refresh_images()
        sleep.assert_called_once()
        self.assertEqual(self.sealed.read_bytes(), b'new encrypted credential')

    def test_deployment_change_during_copy_rejects_candidate(self):
        changed = {**self.images, 'query-service': ('changed', 'changed')}
        with patch.object(prepare, 'deployed_images', side_effect=[self.images, changed]):
            with self.assertRaisesRegex(RuntimeError, 'changed during refresh'):
                prepare.refresh_images()
        self.assert_previous_credential()


if __name__ == '__main__':
    unittest.main()
