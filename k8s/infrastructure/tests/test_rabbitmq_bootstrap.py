"""Validate the actual ConfigMap startup hook with a fake RabbitMQ CLI."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import yaml

MANIFEST = Path(__file__).resolve().parents[1] / 'rabbitmq.yaml'
FAKE_CTL = '''#!/usr/bin/env python3
import os, pathlib, sys
args = sys.argv[1:]
ops = ['await_startup', 'authenticate_user', 'list_users', 'change_password', 'add_user', 'set_permissions', 'set_policy']
op = next(a for a in args if a in ops)
root = pathlib.Path(os.environ['TEST_ROOT'])
with (root / 'calls').open('a') as f: f.write(op + '\\n')
case = os.environ['CASE']
if op == 'authenticate_user':
    sys.exit(0 if case == 'correct' or (root / 'updated').exists() else 1)
if op == 'list_users': print('guest []' if case == 'missing' else 'service []')
if op in ('add_user', 'change_password'): (root / 'updated').touch()
if op == 'set_permissions' and case == 'permission-denied': sys.exit(1)
'''


class BootstrapTests(unittest.TestCase):
    def run_hook(self, case):
        docs = list(yaml.safe_load_all(MANIFEST.read_text()))
        config = next(d for d in docs if d['kind'] == 'ConfigMap')
        deployment = next(d for d in docs if d['kind'] == 'StatefulSet')
        container = deployment['spec']['template']['spec']['containers'][0]
        self.assertEqual(container['lifecycle']['postStart']['exec']['command'],
                         ['/bin/sh', '/etc/rabbitmq/ensure-service-user.sh'])
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'hook.sh').write_text(config['data']['ensure-service-user.sh'])
            cli = root / 'rabbitmqctl'
            cli.write_text(FAKE_CTL)
            cli.chmod(0o755)
            env = dict(os.environ, PATH=folder + os.pathsep + os.environ['PATH'],
                       CASE=case, TEST_ROOT=folder, RABBITMQ_DEFAULT_USER='service',
                       RABBITMQ_DEFAULT_PASS='test-password-not-for-output')
            result = subprocess.run(['sh', str(root / 'hook.sh')], env=env,
                                    capture_output=True, text=True)
            calls = (root / 'calls').read_text().splitlines()
            self.assertNotIn(env['RABBITMQ_DEFAULT_PASS'], result.stdout + result.stderr)
            return result, calls

    def test_missing_account_is_created(self):
        result, calls = self.run_hook('missing')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('add_user', calls)
        self.assertIn('set_permissions', calls)
        self.assertIn('set_policy', calls)

    def test_stale_password_is_reconciled(self):
        result, calls = self.run_hook('wrong')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('change_password', calls)
        self.assertNotIn('add_user', calls)

    def test_correct_password_is_not_changed(self):
        result, calls = self.run_hook('correct')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('change_password', calls)
        self.assertNotIn('add_user', calls)

    def test_permission_failure_stops_hook(self):
        result, _ = self.run_hook('permission-denied')
        self.assertNotEqual(result.returncode, 0)

    def test_rabbitmq_probes_avoid_beam_exec_storms(self):
        docs = list(yaml.safe_load_all(MANIFEST.read_text()))
        sts = next(d for d in docs if d['kind'] == 'StatefulSet')
        container = sts['spec']['template']['spec']['containers'][0]
        self.assertEqual(container['readinessProbe']['tcpSocket'], {'port': 5672})
        self.assertEqual(container['livenessProbe']['tcpSocket'], {'port': 5672})
        env = {item['name']: item.get('value') for item in container['env']}
        self.assertEqual(env['RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS'], '+S 2:2 +SDcpu 2:2')


if __name__ == '__main__':
    unittest.main()
