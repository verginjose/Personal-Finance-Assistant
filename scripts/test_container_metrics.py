"""Exercise Docker CLI templates against a fake engine without host Docker access."""
import http.server
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socketserver
import tempfile
import threading
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('metrics', Path(__file__).with_name('container-metrics.py'))
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)


class Engine(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, data):
        self.send_response(200)
        self.send_header('API-Version', '1.52')
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(json.dumps(data).encode())

    def do_HEAD(self):
        self.answer({})

    def do_GET(self):
        if self.path.endswith('_ping'):
            return self.answer({})
        if '/containers/json' in self.path:
            return self.answer([{'Id': k * 64} for k in 'abc'])
        key = self.path.split('/')[-2][0]
        service = {'a': 'edge-router', 'b': 'redis', 'c': 'minio'}[key]
        state = {'Status': 'running'}
        if key != 'a':
            state['Health'] = {'Status': 'healthy' if key == 'b' else 'unhealthy'}
        self.answer({'Id': key * 64, 'Config': {'Labels': {'com.docker.compose.service': service}},
                     'State': state, 'RestartCount': 0})


class InspectTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('docker'), 'Docker CLI required')
    def test_optional_health(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ):
            os.environ.pop('DOCKER_CONTEXT', None)
            os.environ['DOCKER_HOST'] = 'unix://' + tmp + '/engine.sock'
            with socketserver.UnixStreamServer(tmp + '/engine.sock', Engine) as engine:
                threading.Thread(target=engine.serve_forever, daemon=True).start()
                try:
                    samples = list(metrics.sample(metrics.inspect_rows(), Path(tmp)))
                finally:
                    engine.shutdown()
            for service, value in [('edge-router', 1), ('redis', 1), ('minio', 0)]:
                self.assertIn(f'varavu_container_up{{service="{service}"}} {value}', samples)


if __name__ == '__main__':
    unittest.main()
