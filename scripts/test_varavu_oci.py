"""Exercise the OCI command boundary without starting or stopping services."""
from contextlib import redirect_stdout, redirect_stderr
import io
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
cli = runpy.run_path(str(HERE/'legacy_runtime.py'))['main'].__globals__


class OciCLI(unittest.TestCase):
    def setUp(self):
        self.commands = []
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, HOME=str(self.home), OCI_DEV_HOST='', OCI_DATA_HOST=''))
        self.enterContext(patch.object(os, 'geteuid', return_value=1000))
        self.enterContext(patch.dict(cli, call=lambda *a: self.commands.append(a), ci_active=lambda: False, a1_ip=lambda: None,
                                          remote_state=lambda ssh, data: False, platform=lambda: 'offline'))
        self.stdout = self.enterContext(redirect_stdout(io.StringIO()))
        self.enterContext(redirect_stderr(io.StringIO()))

    def invoke(self, *args):
        with patch.object(sys, 'argv', ['varavu', 'oci', *args]):
            cli['main']()

    def test_ssh_and_status(self):
        self.invoke()
        cmd, = self.commands
        self.assertEqual(cmd[0], 'ssh')
        self.assertIn('StrictHostKeyChecking=yes', cmd)
        self.assertEqual(cmd[-2], 'varavu-oci')
        self.assertIn('dc ps', cmd[-1])
        self.assertIn('list-timers', cmd[-1])
        self.invoke('--host', 'vm.example.com', 'ssh')
        self.assertEqual(self.commands[-1][-1], 'ubuntu@vm.example.com')

    def configure_data_host(self):
        config = self.home/'.ssh/config'
        config.parent.mkdir()
        config.write_text('Host varavu-data\n    HostName data.example.com\n')

    def test_split_hosts(self):
        self.configure_data_host()
        self.invoke('ssh', 'app')
        self.invoke('ssh', 'data')
        self.assertEqual([cmd[-1] for cmd in self.commands], ['varavu-oci', 'varavu-data'])
        self.commands.clear()
        self.invoke('ps')
        self.invoke('logs', 'minio')
        self.invoke('restart', 'postgres-primary')
        self.invoke('logs', 'edge-router')
        self.assertEqual([cmd[-2] for cmd in self.commands],
                         ['varavu-data', 'varavu-oci', 'varavu-data', 'varavu-data', 'varavu-oci'])
        self.assertIn('/opt/varavu-data/compose.json', self.commands[2][-1])
        self.assertIn('compose.oci-live.yml', self.commands[-1][-1])

    def test_split_lifecycle(self):
        self.configure_data_host()
        self.invoke('start')
        self.invoke('stop')
        self.assertEqual([cmd[-2] for cmd in self.commands],
                         ['varavu-data', 'varavu-oci', 'varavu-oci',
                          'varavu-data', 'varavu-oci', 'varavu-data'])
        self.assertIn('--wait', self.commands[0][-1])
        self.assertIn('dc stop cloudflared', self.commands[-2][-1])

    def test_split_backup_and_switch(self):
        self.configure_data_host()
        def dump(cmd, stdout, check):
            self.assertEqual(cmd[-2], 'varavu-data')
            self.assertIn('pg_dump', cmd[-1])
            stdout.write(b'PGDMPfixture')

        with patch.object(subprocess, 'run', dump):
            self.invoke('backup')
        with patch.dict(cli, run_pipe=lambda left, right: self.commands.append(left)):
            cli['sync_oci_to_fedora_data'](cli['oci_ssh'](None))
        self.assertNotIn('minio', self.commands[1][-1])
        self.assertIn('dc stop minio', self.commands[2][-1])
        export = next(cmd for cmd in self.commands if 'docker inspect' in cmd[-1])
        self.assertEqual(export[-2], 'varavu-data')
        self.assertIn('.minio.sys', export[-1])
        self.assertIn('SELECT count(*) FROM auth.refresh_sessions', export[-1])
        self.assertIn('users.count sessions.count', export[-1])
        subprocess.run(['bash', '-n'], input=export[-1], text=True, check=True)

    def test_session_grants_and_counts_precede_database_swap(self):
        roles = runpy.run_path(str(HERE/'configure-postgres-roles.py'))
        credentials = {name: dict(DB_USER=user, DB_PASSWORD='fixture')
                       for name, user in roles['ROLES'].items()}
        sql = roles['role_sql'](credentials)
        grant = 'GRANT SELECT, INSERT, UPDATE, DELETE ON auth.refresh_sessions TO pfa_auth;'
        self.assertIn(grant.replace(', ', ','), sql)
        script = (HERE/'oci-import.sh').read_text()
        before_swap = script[:script.index('ALTER DATABASE')]
        self.assertIn(grant, before_swap)
        self.assertIn('SELECT count(*) FROM auth.refresh_sessions', before_swap)
        self.assertIn('[[ $actual_sessions == "$expected_sessions" ]]', before_swap)

    def test_transfer_to_oci_checks_refresh_sessions(self):
        with patch.dict(cli, oci_backup=lambda ssh: None,
                        run_pipe=lambda left, right: self.commands.append(right)):
            cli['sync_fedora_to_oci_data'](cli['oci_ssh'](None))
        script = self.commands[-1][-1]
        subprocess.run(['bash', '-n'], input=script, text=True, check=True)
        self.assertIn('test "$actual_sessions" = "$expected_sessions"', script[:script.index('ALTER DATABASE')])
        self.assertIn('users.count sessions.count', (HERE/'oci-export.sh').read_text())

    def test_ssh_data_requires_config(self):
        with self.assertRaises(ValueError):
            self.invoke('ssh', 'data')
        self.assertEqual(self.commands, [])

    def test_validation_before_ssh(self):
        for args in [('--host=-oProxyCommand=bad', 'ssh'), ('logs', '-n', '-1')]:
            with self.assertRaises(ValueError):
                self.invoke(*args)
        for service in ['rabbitmq', 'frontend; whoami']:
            with self.assertRaises(SystemExit):
                self.invoke('restart', service)
        with patch.object(os, 'geteuid', return_value=0), self.assertRaises(ValueError):
            self.invoke('stop')
        self.assertEqual(self.commands, [])

    def test_remote_lifecycle(self):
        self.assertEqual(cli['OCI_SERVICES'], runpy.run_path(str(HERE/'oci/runtime_spec.py'))['SERVICES'])
        for action in ('start', 'stop', 'test', 'doctor'):
            self.invoke(action)
        self.invoke('restart', 'postgres-primary')
        self.invoke('logs', 'cluster-test', '-f', '-n', '8')
        self.invoke('logs', 'edge-router', '-n', '20')
        for cmd in self.commands:
            self.assertEqual(cmd[0], 'ssh')
            self.assertIn('compose.oci-live.yml', cmd[-1])
            self.assertNotIn('down -v', cmd[-1])
        start, stop, test, doctor, restart, journal, logs = [c[-1] for c in self.commands]
        self.assertLess(start.index('curl'), start.index('cloudflared'))
        self.assertIn('dc stop cloudflared\ndc stop', stop)
        self.assertIn('systemctl start varavu-oci-test.service', test)
        self.assertIn('/api/v1/targets', doctor)
        self.assertIn('dc restart --timeout 90 postgres-primary', restart)
        self.assertIn('journalctl -f --no-pager -u varavu-oci-test.service -n 8', journal)
        self.assertIn('dc logs --no-color --tail 20 edge-router', logs)

    def test_stats(self):
        raw = 'redis\t3%\t10MiB / 1GiB\nfrontend\t1%\t21MiB / 1GiB\n--- VM ---\nMem: 952Mi'
        with patch.dict(cli, output=lambda *args: raw):
            self.invoke('stats', '-s', 'cpu')
        text = self.stdout.getvalue()
        self.assertLess(text.index('redis'), text.index('frontend'))
        self.assertIn('31.0 MiB', text)
        self.assertIn('Mem: 952Mi', text)

    def test_backup_fails_closed(self):
        def good(args, stdout, check):
            self.assertTrue(check)
            self.assertIn('-d pfa_oci', args[-1])
            stdout.write(b'PGDMPfixture')

        with patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'ssh')):
            with self.assertRaises(subprocess.CalledProcessError):
                self.invoke('backup')
        with patch.object(subprocess, 'run'), self.assertRaises(ValueError):
            self.invoke('backup')
        directory = self.home/'varavu-backups'
        self.assertFalse(list(directory.iterdir()))
        with patch.object(subprocess, 'run', good):
            self.invoke('backup')
        dump, = directory.iterdir()
        self.assertEqual(dump.stat().st_mode & 0o777, 0o600)
        self.assertEqual(dump.read_bytes(), b'PGDMPfixture')

    def test_oci_sync_images_skips_matching_and_streams_changed(self):
        local_json = (
            '{"auth-service":{"ref":"varavu/auth-service:aaa","id":"sha256:111"},'
            '"command-service":{"ref":"varavu/command-service:bbb","id":"sha256:222"},'
            '"query-service":{"ref":"varavu/query-service:ccc","id":"sha256:333"},'
            '"edge-router":{"ref":"varavu/edge-router:eee","id":"sha256:555"}}'
        )
        remote_ids = '\n'.join([
            'varavu/auth-service:dev\tsha256:111',
            'varavu/command-service:dev\tsha256:old',
            'varavu/query-service:dev\tsha256:333',
            'varavu-edge-router:latest\t',
        ])
        pipes = []

        def fake_output(*args):
            if args[0] == 'sudo' and args[-1] == 'live-images':
                return local_json
            if args[0] == 'ssh' and 'docker image inspect' in args[-1]:
                return remote_ids
            if args[0] == 'ssh' and 'dc ps --services --status running' in args[-1]:
                return 'edge-router\ncommand-service\n'
            raise AssertionError(args)

        with patch.dict(cli, output=fake_output, run_pipe=lambda l, r: pipes.append((l, r))):
            updated = cli['oci_sync_images'](cli['oci_ssh'](None))

        self.assertEqual(len(pipes), 2)
        self.assertIn('varavu/command-service:bbb', pipes[0][0][-1])
        self.assertIn('varavu/command-service:dev', pipes[0][1][-1])
        self.assertIn('varavu/edge-router:eee', pipes[1][0][-1])
        self.assertIn('varavu-edge-router:latest', pipes[1][1][-1])
        self.assertEqual(updated, ['command-service', 'edge-router'])

    def test_switch_k3s_to_oci_syncs_images_and_data(self):
        events = []
        with patch.dict(cli,
                        platform=lambda: 'k3s', output=lambda *a: '',
                        oci_sync_images=lambda ssh: events.append(('images', ssh[-1])),
                        sync_fedora_to_oci_data=lambda ssh: events.append(('data_up', ssh[-1]))), \
                patch.object(sys, 'argv', ['varavu', 'switch', 'oci']):
            cli['main']()

        self.assertEqual(self.commands[0], ('sudo', '-v'))
        self.assertTrue(self.commands[1][0].endswith('scripts/ci/activate-ci.sh'))
        self.assertEqual(self.commands[1][-1], 'prepare')
        self.assertEqual(self.commands[2][0], 'sudo')
        self.assertEqual(self.commands[2][-1], 'offline')
        self.assertEqual(events, [('images', 'varavu-oci'), ('data_up', 'varavu-oci')])
        self.assertEqual(self.commands[-1][0], 'ssh')
        self.assertIn('cloudflared', self.commands[-1][-1])

    def test_switch_from_k3s_survives_ci_snapshot_failure(self):
        def fake_call(*args):
            self.commands.append(args)
            if args[-1] == 'prepare':
                raise subprocess.CalledProcessError(1, args)

        with patch.dict(cli, platform=lambda: 'k3s', output=lambda *a: '', call=fake_call, PORTAINER=HERE/'missing'), \
                patch.object(sys, 'argv', ['varavu', 'switch', 'compose']):
            cli['main']()
        self.assertEqual([c[-1] for c in self.commands[1:]], ['prepare', 'validate', 'compose'])

    def test_busy_k3s_runner_blocks_switch_even_without_timer(self):
        with patch.dict(cli, platform=lambda: 'k3s', output=lambda *a: 'pfa-k3s-official'):
            with self.assertRaisesRegex(ValueError, 'runner busy'):
                cli['switch_runtime']('compose')
        self.assertEqual(self.commands, [('sudo', '-v')])

    def test_job_starting_during_prepare_restores_ci_without_switching(self):
        replies = iter(['', 'pfa-k3s-official'])
        with patch.dict(cli, platform=lambda: 'k3s', output=lambda *a: next(replies), ci_active=lambda: True):
            with self.assertRaisesRegex(ValueError, 'runner busy'):
                cli['switch_runtime']('compose')
        self.assertEqual([c[-1] for c in self.commands[1:]], ['stop', 'prepare', 'start'])

    def test_invalid_fallback_blocks_switch(self):
        def fail(action):
            raise subprocess.CalledProcessError(1, action)
        with patch.dict(cli, platform=lambda: 'k3s', output=lambda *a: '', ci_command=fail):
            with self.assertRaisesRegex(ValueError, 'No verified'):
                cli['switch_runtime']('compose')
        self.assertEqual(self.commands, [('sudo', '-v')])

    def test_active_ci_resumes_after_switch(self):
        for source, target in [('k3s', 'compose'), ('offline', 'k3s'), ('compose', 'k3s')]:
            self.commands.clear()
            with patch.dict(cli, platform=lambda: source, output=lambda *a: '', ci_active=lambda: True,
                            PORTAINER=HERE/'missing'):
                cli['switch_runtime'](target)
            self.assertEqual(self.commands[1][-1], 'stop')
            self.assertEqual([c[-1] for c in self.commands[-2:]], [target, 'start'])

    def test_switch_to_k3s_skips_ci_snapshot(self):
        with patch.dict(cli, platform=lambda: 'compose'), \
                patch.object(sys, 'argv', ['varavu', 'switch', 'k3s']):
            cli['main']()
        self.assertNotIn('prepare', [c[-1] for c in self.commands])

    def test_switch_offline_fedora_to_oci_never_overwrites_oci_data(self):
        events = []
        with patch.dict(cli,
                        platform=lambda: 'offline',
                        oci_sync_images=lambda ssh: events.append('images'),
                        sync_fedora_to_oci_data=lambda ssh: events.append('data_up')), \
                patch.object(sys, 'argv', ['varavu', 'switch', 'oci']):
            cli['main']()

        self.assertEqual(events, ['images'])

    def test_switch_oci_to_compose_and_k3s_syncs_data_down(self):
        for target in ('compose', 'k3s'):
            self.commands.clear()
            events = []
            with patch.dict(cli, PORTAINER=HERE/'portainer.sh',
                            platform=lambda: 'offline',
                            remote_state=lambda ssh, data: True,
                            sync_oci_to_fedora_data=lambda ssh: events.append(('data_down', ssh[-1]))), \
                    patch.object(sys, 'argv', ['varavu', 'switch', target]):
                cli['main']()
            self.assertEqual(events, [('data_down', 'varavu-oci')])
            if target == 'compose':
                self.assertEqual(self.commands.pop(), ('sudo', str(HERE/'portainer.sh'), 'start'))
            self.assertEqual(self.commands[-1][0], 'sudo')
            self.assertEqual(self.commands[-1][-1], target)

    def test_switch_oci_rejects_root(self):
        with patch.object(os, 'geteuid', return_value=0), \
                patch.object(sys, 'argv', ['varavu', 'switch', 'oci']), \
                self.assertRaises(ValueError):
            cli['main']()

    def test_grafana_sync_dispatches_to_sync_all(self):
        with patch.object(sys, 'argv', ['varavu', 'grafana', 'sync', '--check', '--oci-only']):
            cli['main']()
        cmd, = self.commands
        self.assertTrue(cmd[2].endswith('observability/grafana/cloud/sync_all.py'))
        self.assertIn('--check', cmd)
        self.assertIn('--oci-only', cmd)

    def test_no_ambiguous_deployment_aliases(self):
        for args in [('oci','deploy','all'), ('oci','sync-images'), ('ci','build','all'),
                     ('deploy','all'), ('build','latest'), ('ci','start','auth-service'),
                     ('grafana',), ('grafana','sync','--alerts-only','--dashboards-only')]:
            with self.subTest(args=args), patch.object(sys, 'argv', ['varavu', *args]), \
                    self.assertRaises((ValueError, SystemExit)):
                cli['main']()
        self.assertEqual(self.commands, [])

    def test_build_never_requests_deployment(self):
        with patch.dict(cli, require_ci_session=lambda: None, output=lambda *a: 'Application images'), \
                patch.object(sys, 'argv', ['varavu', 'build', 'auth-service']):
            cli['main']()
        cmd, = self.commands
        self.assertIn('build.yml', cmd)
        self.assertIn('operation=build', cmd)
        self.assertIn('service=auth-service', cmd)

    def test_blocks_old_combined_workflow(self):
        with patch.dict(cli, require_ci_session=lambda: None, output=lambda *a: 'build-and-deploy'), \
                self.assertRaisesRegex(ValueError, 'manual deployment'):
            cli['build_images']('all')
        self.assertFalse(self.commands)

    def test_deployment_previews_and_reuses_specific_attempt(self):
        import json
        repo = dict(full_name=cli['REPOSITORY'])
        run = dict(id=42, display_title='Build auth-service', run_attempt=2, head_sha='a'*40, path='.github/workflows/build.yml',
                   repository=repo, head_repository=repo, event='push', status='completed',
                   conclusion='success', head_branch='master')
        def record(*args):
            self.commands.append(args)
            if 'download' in args:
                (Path(args[-1])/'auth-service.json').write_text(json.dumps({'containerimage.digest':'sha256:'+'b'*64}))
        with patch.dict(cli, require_ci_session=lambda: None, output=lambda *a: 'Application images' if a[-1]=='.name' else json.dumps(run), call=record), \
                patch('subprocess.run') as inspect:
            cli['deploy_images']('42', True)
            inspect.assert_not_called()
            self.assertEqual(len(self.commands), 1)
            self.assertIn('image-digests-2', self.commands[0])
            cli['deploy_images']('42', False)
            inspect.assert_called_once()
            self.assertIn('operation=deploy', self.commands[-1])
            self.assertIn('build_id=42', self.commands[-1])
            self.assertIn('attempt=2', self.commands[-1])
            self.assertFalse(any('operation=build' in cmd for cmd in self.commands))
            inspect.side_effect = subprocess.CalledProcessError(1,'skopeo')
            with self.assertRaises(subprocess.CalledProcessError):
                cli['deploy_images']('42', False)
            self.assertEqual(sum('operation=deploy' in cmd for cmd in self.commands), 1)

    def test_run_history_separates_operations(self):
        import json
        rows = [dict(displayTitle=title, databaseId=i, conclusion='success', status='completed',
                     headSha='a'*40, createdAt='2026-01-01T00:00:00Z')
                for i, title in enumerate(('Build all', 'Deploy build 42'))]
        with patch.dict(cli, output=lambda *a: json.dumps(rows)):
            for kind, expected, other in [('build','Build all','Deploy build 42'), ('deploy','Deploy build 42','Build all')]:
                with redirect_stdout(io.StringIO()) as text:
                    cli['list_runs'](kind)
                self.assertIn(expected, text.getvalue())
                self.assertNotIn(other, text.getvalue())

    def test_web_build_and_modal_publish(self):
        for group, action in [('web','build'), ('modal','publish')]:
            with patch.object(sys, 'argv', ['varavu',group,action]):
                cli['main']()
        self.assertTrue(self.commands[0][-1].endswith('frontend/build-pages.sh'))
        self.assertEqual(self.commands[1][:3], ('uvx','modal','deploy'))


class RuntimeMatrix(unittest.TestCase):
    def test_switch_matrix(self):
        for source in ('offline', 'compose', 'k3s', 'oci'):
            for target in ('compose', 'k3s', 'oci'):
                local = 'offline' if source == 'oci' else source
                with self.subTest(source=source, target=target):
                    original, steps = cli['switch_plan'](local, source == 'oci', target)
                    self.assertEqual(original, source)
                    self.assertEqual(bool(steps), source != target)
                    if steps:
                        self.assertEqual(steps[-1], 'start '+target)
                    expect_copy = source != 'offline' and ((source == 'oci') != (target == 'oci'))
                    self.assertEqual('PostgreSQL' in str(steps), expect_copy)

    def test_ambiguous_and_explicit_sources(self):
        for local in ('compose', 'k3s'):
            with self.assertRaisesRegex(ValueError, 'both active'):
                cli['switch_plan'](local, True, 'oci')
        for target, origin in [('k3s','oci'), ('compose','oci'), ('oci','fedora')]:
            self.assertIn('PostgreSQL', str(cli['switch_plan']('offline', False, target, offline_source=origin)))
            with self.assertRaises(ValueError):
                cli['switch_plan']('offline', False, target, skip_data=True, offline_source=origin)
        self.assertNotIn('copy', str(cli['switch_plan']('offline', True, 'k3s', skip_data=True)))

    def test_split_oci_and_partial_startup(self):
        remote = cli['remote_state']
        with patch.dict(cli, output=lambda *cmd: 'oci-data-host'):
            self.assertFalse(remote(['app'], ['data']))
        with patch.dict(cli, output=lambda *cmd: 'postgres-primary minio' if cmd[0]=='data' else ''):
            with self.assertRaisesRegex(ValueError, 'partially'):
                remote(['app'], ['data'])
        with patch.dict(cli, output=lambda *cmd: ' '.join(cli['OCI_SERVICES'])):
            self.assertTrue(remote(['app'], ['data']))
            self.assertTrue(remote(['app'], ['app']))

    def test_preview_and_noop_leave_ci_untouched(self):
        with patch.object(os, 'geteuid', return_value=1000), patch.dict(
                cli, platform=lambda: 'compose', ci_active=lambda: True, remote_state=lambda *a: False,
                call=lambda *a: self.fail('unexpected change'), oci_data_ssh=lambda ssh: ssh):
            cli['switch_runtime']('k3s', check=True)
            cli['switch_runtime']('compose')

    def test_failed_ci_stop_precedes_any_migration(self):
        calls = []
        def busy(action):
            self.assertEqual(action, 'stop')
            raise ValueError('busy')
        with patch.object(os, 'geteuid', return_value=1000), patch.dict(
                cli, platform=lambda: 'offline', ci_active=lambda: True, remote_state=lambda *a: True,
                call=lambda *a: calls.append(a), oci_data_ssh=lambda ssh: ssh,
                ci_command=busy):
            with self.assertRaisesRegex(ValueError, 'busy'):
                cli['switch_runtime']('k3s')
        self.assertEqual(calls, [('sudo', '-v')])

    def test_lock_rejects_concurrent_switch(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HOME=tmp):
            with cli['operator_lock'](), self.assertRaisesRegex(ValueError, 'in progress'):
                cli['operator_lock']()

    def test_debug_json_failure_is_isolated(self):
        import json
        fake = subprocess.CompletedProcess([], 0, stdout='0', stderr='sensitive')
        with patch('subprocess.run', return_value=fake), redirect_stdout(io.StringIO()) as stdout, \
                patch.object(sys, 'argv', ['varavu', 'debug', 'k3s', '--json']), self.assertRaises(SystemExit):
            cli['main']()
        checks = json.loads(stdout.getvalue())['checks']
        self.assertFalse(checks['k3s.streaming_standbys']['ok'])
        self.assertTrue(checks['k3s.pods']['ok'])
        self.assertNotIn('sensitive', stdout.getvalue())

    def test_install_saves_shadowing_cli_and_is_repeatable(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            local = root/'.local/bin/varavu'
            local.parent.mkdir(parents=True)
            local.write_text('old CLI')
            installed = root/'installed'
            installed.write_text('new CLI')
            calls = []
            with patch.dict(os.environ, HOME=folder), patch.object(os, 'geteuid', return_value=1000), \
                    patch('subprocess.run', return_value=subprocess.CompletedProcess([], 1)), \
                    patch.dict(cli, CLI=installed, PORTAINER=root/'portainer.sh', ci_active=lambda: False,
                               call=lambda *a: calls.append(a)):
                cli['install_cli']()
                cli['install_cli']()
            self.assertTrue(local.samefile(installed))
            backup, = local.parent.glob('varavu.previous.*')
            self.assertEqual(backup.read_text(), 'old CLI')
            self.assertFalse(any('start' in cmd for cmd in calls))
