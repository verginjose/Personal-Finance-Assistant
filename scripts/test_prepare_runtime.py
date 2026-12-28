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
            self.assertEqual(sum(c.args[0][0] == 'skopeo' for c in calls), 6)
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


if __name__ == '__main__':
    unittest.main()
