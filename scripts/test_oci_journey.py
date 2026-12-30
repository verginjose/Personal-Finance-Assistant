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


class LedgerTest(unittest.TestCase):
    def test_cleanup_can_leave_a_cached_summary_before_the_first_write(self):
        script = Path(__file__).resolve().parents[1] / 'k8s/cluster-test/check.py'
        with patch.dict(os.environ, SEED='fixture'):
            checks = runpy.run_path(str(script))

        class Probe:
            uid = 'synthetic'
            amount = 0
            cached = 20  # Two old expenses removed directly by cleanup.

            def query(self, path, raw=False):
                if path == 'summary?consistency=primary':
                    self.cached = self.amount
                if path.startswith('summary'):
                    return dict(totalExpense=self.cached, totalIncome=0,
                                totalCount=int(self.cached != 0))
                if path.startswith('search?'):
                    return dict(content=[self.name] if self.amount else [])
                if path.startswith('entries/export'):
                    return self.name.encode()
                if path == 'entries/1?consistency=primary':
                    return dict(amount=self.amount)
                raise AssertionError(path)

            def write(self, path, data=None, method='POST', key=None):
                if 'name' in data:
                    self.name = data['name']
                self.amount = self.cached = data['amount']
                return dict(id=1, amount=self.amount)

            def delete(self, path):
                self.amount = self.cached = 0

        with patch('time.sleep'), contextlib.redirect_stdout(io.StringIO()):
            checks['ledger'](Probe())
        self.assertEqual(checks['FAILURES'], [])


class JourneyTimingTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        Path(root, 'seed').write_text('fixture')
        Path(root, 'receipt.png').write_bytes(b'fixture')
        script = shutil.copy(Path(__file__).with_name('oci') / 'journey.py', root)
        with patch.dict(os.environ, CREDENTIALS_DIRECTORY=directory.name), \
                patch.object(sys, 'argv', ['journey.py', '--cleanup-key']), \
                contextlib.redirect_stdout(io.StringIO()):
            self.runner = runpy.run_path(script)
            self.checks = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                                             'k8s/cluster-test/check.py'))

    def test_readiness_retries_only_transient_errors(self):
        from unittest.mock import Mock
        client = Mock()
        error = self.checks['CheckError']
        client.call.side_effect = [ConnectionRefusedError(), error('HTTP 503'),
                                   {'status': 'UP'}, error('HTTP 500')]
        with patch('time.sleep') as sleep:
            self.runner['wait_for_health'](self.checks, client, 'auth')
            with self.assertRaisesRegex(error, 'HTTP 500'):
                self.runner['wait_for_health'](self.checks, client, 'auth')
        self.assertEqual(sleep.call_count, 2)

    def test_ocr_uploads_overlap_and_match_out_of_order_completions(self):
        from threading import Barrier, Lock
        from unittest.mock import Mock
        client = Mock(uid='synthetic')
        barrier = Barrier(2, timeout=3)
        lock = Lock()
        uploads = []
        clock = 0

        def advance(delay):
            nonlocal clock
            clock += delay

        def call(path, **kwargs):
            if 'upload' in kwargs:
                with lock:
                    index = len(uploads)
                    uploads.append(clock)
                if index < 4:
                    barrier.wait()
                return {'receiptId': f'fixture-{index}'}
            self.assertEqual(uploads, [0] * 5)
            self.assertEqual(path, '/api/command/notifications')
            if clock < 155:
                return {'items': []}
            rows = [dict(status='SUCCESS', payload=json.dumps(
                dict(receiptId=f'fixture-{i}', data=dict(amount=10))))
                    for i in (4, 2, 2, 0, 10, 3)]
            if clock > 155:
                rows.append(dict(status='SUCCESS', payload=json.dumps(
                    dict(receiptId='fixture-1', data=dict(amount=10)))))
            return {'items': rows}

        client.call.side_effect = call
        with patch('time.sleep', advance), patch('time.monotonic', lambda: clock):
            batch, durations = self.runner['ocr_batch'](self.checks, client)
        self.assertEqual(batch, 155.5)
        self.assertEqual(sorted(durations), [155, 155, 155, 155, 155.5])
        self.assertEqual(sum('upload' in c.kwargs for c in client.call.call_args_list), 5)

    def test_ocr_measures_each_upload_and_polls_before_last_acceptance(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event
        from unittest.mock import Mock
        client = Mock(uid='synthetic')
        first_poll = Event()
        clock = 0
        ids = []

        def call(path, **kwargs):
            nonlocal clock
            if 'upload' in kwargs:
                rid = str(len(ids))
                ids.append(rid)
                clock += 1
                if rid == '4':
                    self.assertTrue(first_poll.wait(3))
                return {'receiptId': rid}
            clock += 1
            first_poll.set()
            return {'items': [dict(status='SUCCESS', payload=json.dumps(
                dict(receiptId=rid, data=dict(amount=10)))) for rid in reversed(ids)]}

        client.call.side_effect = call
        # Serialize uploads in this clock fixture so starts are exactly 0..4.
        with patch.dict(self.runner['ocr_batch'].__globals__,
                        ThreadPoolExecutor=lambda **kw: ThreadPoolExecutor(max_workers=1)), \
                patch('time.sleep'), patch('time.monotonic', lambda: clock):
            batch, durations = self.runner['ocr_batch'](self.checks, client)
        self.assertEqual(batch, 7)
        self.assertEqual(durations[0], 6)
        self.assertEqual(sorted(durations), [3, 3, 4, 5, 6])

    def test_ocr_rejects_duplicate_ids_and_failed_receipts(self):
        from unittest.mock import Mock
        client = Mock(uid='synthetic')
        client.call.return_value = {'receiptId': 'duplicate'}
        with self.assertRaisesRegex(RuntimeError, 'distinct receipt IDs'):
            self.runner['ocr_batch'](self.checks, client)
        client.call.side_effect = [{'receiptId': str(i)} for i in range(5)] + [
            {'items': [dict(status='ERROR', payload='{"receiptId":"3"}')]}]
        with patch('time.sleep'), self.assertRaisesRegex(self.checks['CheckError'], 'processing failed'):
            self.runner['ocr_batch'](self.checks, client)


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

    def test_ocr_check_runs_on_hourly_interval(self):
        script = Path(__file__).with_name('oci') / 'journey.py'
        with tempfile.TemporaryDirectory() as directory, patch.dict(
                os.environ, CREDENTIALS_DIRECTORY=directory, STATE_DIRECTORY=directory):
            Path(directory, 'seed').write_text('fixture')
            # Copy journey.py + dummy receipt.png into temp dir so receipt.png exists next to script.
            tmp_script = Path(directory, 'journey.py')
            shutil.copy(script, tmp_script)
            Path(directory, 'receipt.png').write_bytes(b'\x89PNG')
            for now, expected in ((30000, 1), (33599, 0), (33600, 1)):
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


class OcrSamplerTest(unittest.TestCase):
    def test_individual_request_times_require_five_ordered_results(self):
        run = runpy.run_path
        for values in ([12, 4, 8, 6, 2], [12, 4], None):
            with self.subTest(values=values), patch('runpy.run_path', return_value={
                    'entries': lambda: [], 'sample': lambda _: []}), \
                    patch.object(Path, 'exists', return_value=True), \
                    patch.object(Path, 'read_text', return_value=json.dumps({'ocr_upload_to_result_seconds': values})), \
                    patch.object(Path, 'write_text'), patch.object(Path, 'chmod'), \
                    patch.object(Path, 'replace'), patch('subprocess.run'):
                rows = run(str(Path(__file__).with_name('oci')/'sample.py'))['rows']
                metrics = [row for row in rows if '_ocr_' in row]
                self.assertEqual(metrics, [] if not values or len(values) != 5 else [
                    f'varavu_cluster_test_ocr_upload_to_result_seconds{{request="{i}"}} {value}'
                    for i, value in enumerate(values, 1)])
