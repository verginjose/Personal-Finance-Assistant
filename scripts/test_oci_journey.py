"""The OCI fixture account must stay inside the router's local listener."""
import contextlib
import io
import os
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch


class RegistrationTest(unittest.TestCase):
    def test_registration_never_prints_credentials(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            for name in ('scripts/oci/journey.py', 'k8s/cluster-test/check.py',
                         'k8s/cluster-test/routes.txt'):
                shutil.copy(root / name, directory)
            Path(directory, 'seed').write_text('fixture')
            os.environ['CREDENTIALS_DIRECTORY'] = directory
            for status in (201, 400, 503):
                output = io.StringIO()
                with self.subTest(status=status), patch('http.client.HTTPConnection') as conn, \
                        patch.object(sys, 'argv', ['journey.py', '--registration']), \
                        contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                    conn.return_value.getresponse.return_value.status = status
                    with self.assertRaises(SystemExit) as result:
                        runpy.run_path(str(Path(directory, 'journey.py')))
                    self.assertEqual(result.exception.code is None, status != 503)
                    conn.assert_called_once_with('127.0.0.1', 8085, timeout=30)
                    self.assertEqual(output.getvalue(), '')
