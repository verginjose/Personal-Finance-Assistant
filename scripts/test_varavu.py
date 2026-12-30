"""Exercise the host CLI against temporary files. No live runtime writes."""
import io
from pathlib import Path
import runpy
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
cli = runpy.run_path(str(HERE/'legacy_runtime.py'))['main'].__globals__
spec = runpy.run_path(str(HERE/'runtime_spec.py'))


class HostTools(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.data = self.root/'varavu'
        self.data.mkdir()
        self.env = patch.dict(cli, APP=self.root, DATA=self.data)
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_update_preview_install_and_rollback(self):
        src, dest = self.root/'src.py', self.root/'installed.py'
        src.write_text('version = 2')
        dest.write_text('version = 1')
        files = [(src, dest)]
        with patch.dict(cli, call=lambda *args: None):
            cli['upgrade'](files, True)
            self.assertEqual(dest.read_text(), 'version = 1')
            cli['upgrade'](files, False)
            self.assertEqual(dest.read_bytes(), src.read_bytes())
        src.write_text('version = 3')
        calls = []
        def fail_once(*args):
            calls.append(args)
            if len(calls) == 1:
                raise OSError('reload failed')
        with patch.dict(cli, call=fail_once), self.assertRaises(OSError):
            cli['upgrade'](files, False)
        self.assertEqual(dest.read_text(), 'version = 2')
        self.assertEqual(len(calls), 2)

    def test_parity_rejects_drift(self):
        # Use copies for editable fixtures. All remaining inputs stay read-only.
        checkout = HERE.parent
        for name in ('scripts','observability','k8s','compose.monitoring.yml'):
            (self.root/name).symlink_to(checkout/name)
        for name in ('docker-compose.yml','compose.shared.yml'):
            shutil.copy(checkout/name, self.root/name)
        for name, original, invalid, reason in [
            ('docker-compose.yml', 'pfa-postgres@', 'other@', 'digest'),
            ('compose.shared.yml','/srv/varavu/minio:', '/wrong:', 'mount')]:
            path = self.root/name
            before = path.read_text()
            path.write_text(before.replace(original, invalid))
            with self.assertRaisesRegex(ValueError, reason):
                spec['parity'](self.root)
            path.write_text(before)

    def test_restore_refuses_running_stack_and_unsafe_archives(self):
        with patch.dict(cli, platform=lambda: 'k3s'), self.assertRaises(ValueError):
            cli['restore'](self.root/'missing.tar', (), False)
        for name in ('../escape', '/absolute', 'unknown', 'redis/../../file'):
            path = self.root/'bad.tar'
            with tarfile.open(path, 'w') as tar:
                tar.addfile(tarfile.TarInfo(name), io.BytesIO())
            with self.assertRaises(ValueError):
                cli['check_archive'](path, spec['STORAGE'])

    def test_real_offline_tar_round_trip(self):
        for name in spec['STORAGE']:
            (self.data/name).mkdir()
        for marker in ('postgres-primary/pgdata/PG_VERSION', 'postgres-replica/pgdata/PG_VERSION',
                       'postgres-replica/pgdata/standby.signal', 'redis/appendonlydir',
                       'rabbitmq/mnesia/rabbit@rabbitmq-0', 'minio/.minio.sys'):
            entry = self.data/marker
            entry.parent.mkdir(exist_ok=True, parents=True)
            entry.touch()
        (self.data/'storage.map').write_text(''.join(f'{s} /tmp/test-{s}\n' for s in spec['STORAGE']))
        path = self.root/'offline.tar'
        subprocess.run(['tar','--acls','--xattrs','--selinux','-cf',path,'-C',self.data,'.'],check=True)
        path.chmod(0o600)
        current = self.data/'redis/new'
        current.touch()
        real_run = subprocess.run
        def run(args, **kwargs):
            if args[0] == 'pgrep':
                return subprocess.CompletedProcess(args, 1)
            return real_run(args, **kwargs)
        with patch.dict(cli, platform=lambda: 'offline', output=lambda *args: ''), patch.object(subprocess,'run',run):
            cli['restore'](path, spec['STORAGE'], False)
            self.assertTrue(current.exists())
            cli['restore'](path, spec['STORAGE'], True)
            self.assertFalse(current.exists())
            self.assertEqual(len(list(self.root.glob('.varavu-restore-*/redis/new'))),1)

    def test_stats_sorts_and_includes_platform_without_host_os(self):
        k3s_top = '\n'.join([
            'pfa auth-service-1 3m 48Mi',
            'pfa prometheus-1 12m 260Mi',
            'pfa ocr-service-1 5m 227Mi',
            'istio-system istiod-1 8m 120Mi',
            'argocd argocd-server-1 6m 180Mi',
        ])
        def fake_k3s_output(*args):
            if args[0] == 'kubectl':
                return k3s_top
            if args[0] == 'systemctl':
                return str(512 * 1024 * 1024)
            raise AssertionError(args)
        buf = io.StringIO()
        with patch.dict(cli, platform=lambda: 'k3s', output=fake_k3s_output), patch('sys.stdout', buf):
            cli['stats']('mem')
        out = buf.getvalue()
        self.assertIn('Runtime: k3s (Varavu stack only; excludes host OS and desktop processes)', out)
        self.assertLess(out.index('prometheus-1'), out.index('ocr-service-1'))
        self.assertLess(out.index('ocr-service-1'), out.index('auth-service-1'))
        self.assertIn('Workloads (pfa, 3 pods)', out)
        self.assertIn('Platform pods (k3s, 2 pods)', out)
        self.assertIn('Platform service (k3s.service)', out)
        self.assertIn('34m     1347 MiB', out)

        compose_raw = '\n'.join([
            'varavu-redis\t0.40%\t18.5MiB / 31.1GiB',
            'varavu-postgres\t2.50%\t190MiB / 31.1GiB',
        ])
        def fake_compose_output(*args):
            if args[:2] == ('docker', 'ps'):
                return 'id1\nid2'
            if args[:2] == ('docker', 'stats'):
                return compose_raw
            if args[0] == 'systemctl':
                return f'{150 * 1024 * 1024}\n{100 * 1024 * 1024}'
            raise AssertionError(args)
        buf = io.StringIO()
        with patch.dict(cli, platform=lambda: 'compose', output=fake_compose_output), patch('sys.stdout', buf):
            cli['stats']('cpu')
        out = buf.getvalue()
        self.assertIn('Runtime: compose (Varavu stack only; excludes host OS and desktop processes)', out)
        self.assertLess(out.index('varavu-postgres'), out.index('varavu-redis'))
        self.assertIn('Workloads (varavu, 2 containers)', out)
        self.assertIn('Platform (docker + containerd)', out)
        self.assertIn('29m      458 MiB', out)

    def test_backups_and_urls(self):
        bdir = self.root/'backups'
        bdir.mkdir()
        sample = bdir/'varavu-20261228.tar'
        sample.write_bytes(b'x' * (2 * 1024 * 1024))
        buf = io.StringIO()
        with patch.dict(cli, BACKUPS=bdir), patch.dict('os.environ', {}, clear=False), patch('sys.stdout', buf):
            cli['show_backups']()
        self.assertIn('2.0 MiB', buf.getvalue())
        self.assertIn('varavu-20261228.tar', buf.getvalue())

        ubuf = io.StringIO()
        with patch('sys.stdout', ubuf):
            cli['show_urls']()
        self.assertIn('https://verginjose.cloud', ubuf.getvalue())
        self.assertIn('http://127.0.0.1:9090', ubuf.getvalue())

    def test_boot_mode(self):
        calls = []
        with patch.dict(cli, call=lambda *args: calls.append(args)):
            cli['boot_mode']('off')
            cli['boot_mode']('compose')
            cli['boot_mode']('k3s')
        self.assertEqual(calls, [
            ('systemctl', 'disable', 'k3s.service', 'varavu.service'),
            ('systemctl', 'disable', 'k3s.service'),
            ('systemctl', 'enable', 'varavu.service'),
            ('systemctl', 'disable', 'varavu.service'),
            ('systemctl', 'enable', 'k3s.service'),
        ])
