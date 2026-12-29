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
cli = runpy.run_path(str(HERE/'varavu'))['main'].__globals__


class OciCLI(unittest.TestCase):
    def setUp(self):
        self.commands = []
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, HOME=str(self.home), OCI_DEV_HOST='', OCI_DATA_HOST=''))
        self.enterContext(patch.object(os, 'geteuid', return_value=1000))
        self.enterContext(patch.dict(cli, call=lambda *a: self.commands.append(a), ci_active=lambda: False,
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
            self.invoke('sync-images')

        self.assertEqual(len(pipes), 2)
        self.assertIn('varavu/command-service:bbb', pipes[0][0][-1])
        self.assertIn('varavu/command-service:dev', pipes[0][1][-1])
        self.assertIn('varavu/edge-router:eee', pipes[1][0][-1])
        self.assertIn('varavu-edge-router:latest', pipes[1][1][-1])
        self.assertTrue(any('command-service edge-router' in c[-1] for c in self.commands))

    def test_switch_k3s_to_oci_syncs_images_and_data(self):
        events = []
        with patch.dict(cli,
                        platform=lambda: 'k3s',
                        oci_sync_images=lambda ssh: events.append(('images', ssh[-1])),
                        sync_fedora_to_oci_data=lambda ssh: events.append(('data_up', ssh[-1]))), \
                patch.object(sys, 'argv', ['varavu', 'switch', 'oci']):
            cli['main']()

        self.assertEqual(self.commands[0], ('sudo', '-v'))
        self.assertEqual(self.commands[1][0], 'sudo')
        self.assertEqual(self.commands[1][-1], 'offline')
        self.assertEqual(events, [('images', 'varavu-oci'), ('data_up', 'varavu-oci')])
        self.assertEqual(self.commands[-1][0], 'ssh')
        self.assertIn('cloudflared', self.commands[-1][-1])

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

    def test_oci_deploy_check_expands_all_without_executing(self):
        with patch.object(sys, 'argv', ['varavu', 'oci', 'deploy', 'all', '--check']):
            cli['main']()
        self.assertEqual(self.commands, [])

    def test_oci_deploy_backend_frontend_ocr_grafana(self):
        pipes = []
        with patch.dict(cli, run_pipe=lambda l, r: pipes.append((l, r))), \
                patch('shutil.which', side_effect=lambda name: '/usr/bin/podman' if name == 'podman' else None), \
                patch.object(sys, 'argv', ['varavu', 'oci', 'deploy', 'command-service', 'frontend', 'ocr', 'grafana']):
            cli['main']()
        self.assertEqual(self.commands[0][:5], ('/usr/bin/podman', 'build', '--platform', 'linux/amd64', '-t'))
        self.assertEqual(self.commands[0][5], 'varavu/command-service:dev')
        self.assertEqual(pipes, [(['/usr/bin/podman', 'save', 'varavu/command-service:dev'],
                                  [*cli['oci_ssh'](None), 'sudo -n docker load'])])
        self.assertEqual(self.commands[1][0], 'ssh')
        self.assertIn('dc up -d --no-build --pull never --wait --wait-timeout 300 command-service', self.commands[1][-1])
        self.assertEqual(self.commands[2][0], 'bash')
        self.assertTrue(self.commands[2][1].endswith('frontend/build-pages.sh'))
        self.assertEqual(self.commands[3][:3], ('npx', 'wrangler', 'deploy'))
        self.assertEqual(self.commands[4][:3], ('uvx', 'modal', 'deploy'))
        self.assertTrue(self.commands[5][2].endswith('observability/grafana/cloud/sync_all.py'))
        self.assertIn('--oci-only', self.commands[5])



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
