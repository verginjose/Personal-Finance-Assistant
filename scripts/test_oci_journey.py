"""The OCI fixture account must stay inside the router's local listener."""
import contextlib
import io
import json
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
            addresses = {}
            for mode, status in (('--registration', 201), ('--registration-peer', 201),
                                 ('--registration-peer', 400), ('--registration', 503)):
                output = io.StringIO()
                with self.subTest(mode=mode, status=status), patch('http.client.HTTPConnection') as conn, \
                        patch.object(sys, 'argv', ['journey.py', mode]), \
                        contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                    conn.return_value.getresponse.return_value.status = status
                    with self.assertRaises(SystemExit) as result:
                        runpy.run_path(str(Path(directory, 'journey.py')))
                    self.assertEqual(result.exception.code is None, status != 503)
                    conn.assert_called_once_with('127.0.0.1', 8085, timeout=30)
                    self.assertEqual(output.getvalue(), '')
                    payload = json.loads(conn.return_value.request.call_args.args[2])
                    self.assertTrue(payload['email'].endswith('@example.invalid'))
                    self.assertEqual(addresses.setdefault(mode, payload['email']), payload['email'])
            output = io.StringIO()
            with patch.object(sys, 'argv', ['journey.py', '--cleanup-users']), \
                    contextlib.redirect_stdout(output):
                runpy.run_path(str(Path(directory, 'journey.py')))
            emails = output.getvalue().splitlines()
            self.assertEqual(len(emails), 20)
            self.assertEqual(len(set(emails)), 20)
            self.assertTrue(set(addresses.values()).issubset(emails))
            for email in emails:
                self.assertRegex(email, r'^probe_[0-9a-f]{12}@example[.]invalid$')
            self.assertEqual(len(set(addresses.values())), 2)


class JourneyTest(unittest.TestCase):
    def test_group_failure_closes_both_sessions_and_preserves_success_time(self):
        from unittest.mock import Mock

        primary, peer = Mock(), Mock()
        primary.email = 'primary@example.invalid'
        peer.email = 'peer@example.invalid'
        checks = dict(Client=Mock(side_effect=[primary, peer]), FAILURES=[], TIMINGS=[2.0])
        for stage in ('health', 'session', 'ledger', 'reports', 'bulk', 'planning',
                      'recurring', 'directory', 'recovery_routes', 'friends', 'group'):
            checks[stage] = Mock()
        checks['group'].side_effect = RuntimeError('private request body')
        script = Path(__file__).with_name('oci')/'journey.py'
        run = runpy.run_path
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            errors = io.StringIO()
            output = io.StringIO()
            with patch('runpy.run_path', return_value=checks), \
                    patch.object(sys, 'argv', ['journey.py', '--pair', 'primary']), \
                    contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                run(str(script))
            self.assertEqual(json.loads(output.getvalue())['success'], 0)
            self.assertIn('group', errors.getvalue())
            self.assertNotIn('private request body', errors.getvalue())
            for account in (primary, peer):
                account.logout.assert_called_once()
                account.close.assert_called_once()

    def test_all_pairs_start_before_waiting_and_one_failure_fails_the_run(self):
        script = Path(__file__).with_name('oci')/'journey.py'
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            result = Path(directory, 'result.json')
            result.write_text('{"last_success": 123}')
            with patch('time.sleep') as wait, patch('subprocess.Popen') as spawn, patch.object(sys, 'argv', ['journey.py']), \
                    contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as failure:
                def finish():
                    self.assertEqual(spawn.call_count, 2)
                    return next(results), None

                results = iter([json.dumps(dict(success=ok, requests=100, max_ms=ms))
                                for ok, ms in [(1, 200), (0, 350)]])
                spawn.return_value.returncode = 0
                spawn.return_value.communicate.side_effect = finish
                runpy.run_path(str(script))
            self.assertEqual(failure.exception.code, 1)
            self.assertEqual([call.args for call in wait.call_args_list], [(5,)])
            self.assertEqual({cmd.args[0][4] for cmd in spawn.call_args_list}, {'primary', 'second'})
            self.assertEqual(sum('--recovery' in cmd.args[0] for cmd in spawn.call_args_list), 1)
            self.assertEqual(sum('--signup' in cmd.args[0] for cmd in spawn.call_args_list), 1)
            report = json.loads(result.read_text())
            self.assertEqual(report['success'], 0)
            self.assertEqual(report['last_success'], 123)
            self.assertEqual(report['requests'], 200)
            self.assertEqual(report['users'], 4)
            self.assertEqual(report['next_turn'], 1)
            self.assertEqual(sum('--reports' in cmd.args[0] for cmd in spawn.call_args_list), 1)
            self.assertEqual(report['max_ms'], 350)

    def test_twenty_runs_rotate_a_distinct_lead_and_preserve_pairs(self):
        script = Path(__file__).with_name('oci')/'journey.py'
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            leads = set()
            for turn in range(20):
                with patch('time.sleep'), patch('subprocess.Popen') as spawn, \
                        patch.object(sys, 'argv', ['journey.py']), \
                        contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as status:
                    spawn.return_value.returncode = 0
                    spawn.return_value.communicate.return_value = (
                        json.dumps(dict(success=1, requests=100, max_ms=25)), None)
                    runpy.run_path(str(script))
                self.assertEqual(status.exception.code, 0)
                commands = [call.args[0] for call in spawn.call_args_list]
                self.assertEqual(len({cmd[4] for cmd in commands}), 2)
                self.assertEqual(sum('--reports' in cmd for cmd in commands), 1)
                leads.add((commands[0][4], '--swap' in commands[0]))
            self.assertEqual(len(leads), 20)
            state = json.loads(Path(directory, 'result.json').read_text())
            self.assertEqual(state['next_turn'], 0)

    def test_recovery_is_shared_across_runs_for_ten_minutes(self):
        script = Path(__file__).with_name('oci')/'journey.py'
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            for now, expected in ((1000, 1), (1120, 0), (1599, 0), (1600, 1)):
                with self.subTest(now=now), patch('time.time', return_value=now), \
                        patch('time.sleep'), patch('subprocess.Popen') as spawn, patch.object(sys, 'argv', ['journey.py']), \
                        contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as exit_status:
                    spawn.return_value.returncode = 0
                    spawn.return_value.communicate.return_value = (
                        json.dumps(dict(success=1, requests=100, max_ms=25)), None)
                    runpy.run_path(str(script))
                self.assertEqual(exit_status.exception.code, 0)
                self.assertEqual(sum('--recovery' in cmd.args[0] for cmd in spawn.call_args_list), expected)

    def test_signup_onboarding_and_cleanup_key(self):
        import hashlib
        from unittest.mock import Mock

        guest, primary, peer = Mock(), Mock(), Mock()
        guest.password = 'fixture-pass'
        primary.email = 'primary@example.invalid'
        peer.email = 'peer@example.invalid'
        guest.call.side_effect = lambda path: {'email': guest.email}
        checks = dict(Client=Mock(side_effect=[primary, guest, peer]), FAILURES=[], TIMINGS=[1.5])
        for stage in ('health', 'session', 'reports', 'inbox'):
            checks[stage] = Mock()
        script = Path(__file__).with_name('oci')/'journey.py'
        run = runpy.run_path
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            key_out = io.StringIO()
            with patch.object(sys, 'argv', ['journey.py', '--cleanup-key']), \
                    contextlib.redirect_stdout(key_out):
                run(str(script))
            key = key_out.getvalue().strip()
            self.assertRegex(key, r'^[0-9a-f]{64}$')

            output = io.StringIO()
            with patch('runpy.run_path', return_value=checks), \
                    patch('http.client.HTTPConnection') as conn, \
                    patch.object(sys, 'argv', ['journey.py', '--pair', 'second', '--reports', '--signup']), \
                    contextlib.redirect_stdout(output):
                conn.return_value.getresponse.return_value.status = 201
                run(str(script))
            self.assertEqual(json.loads(output.getvalue())['success'], 1)
            self.assertRegex(guest.name, r'^oci_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$')
            expected_proof = hashlib.sha256(f'{guest.name}:{key}'.encode()).hexdigest()[:32]
            self.assertEqual(guest.email, f'journey_{expected_proof}@example.invalid')
            conn.assert_called_once_with('127.0.0.1', 8085, timeout=30)
            guest.login.assert_called_once()
            guest.logout.assert_called_once()
            guest.close.assert_called_once()

    def test_ocr_check_runs_on_six_hour_interval(self):
        script = Path(__file__).with_name('oci') / 'journey.py'
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            # Copy journey.py + dummy receipt.png into temp dir so receipt.png exists next to script.
            tmp_script = Path(directory, 'journey.py')
            shutil.copy(script, tmp_script)
            Path(directory, 'receipt.png').write_bytes(b'\x89PNG')
            for now, expected in ((30000, 1), (51599, 0), (51600, 1)):
                with self.subTest(now=now), patch('time.time', return_value=now), \
                        patch('time.sleep'), patch('subprocess.Popen') as spawn, \
                        patch.object(sys, 'argv', ['journey.py']), \
                        contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as exit_status:
                    spawn.return_value.returncode = 0
                    spawn.return_value.communicate.return_value = (
                        json.dumps(dict(success=1, requests=100, max_ms=25)), None)
                    runpy.run_path(str(tmp_script))
                self.assertEqual(exit_status.exception.code, 0)
                self.assertEqual(sum('--ocr' in cmd.args[0] for cmd in spawn.call_args_list), expected)
