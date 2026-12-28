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
cli = runpy.run_path(str(HERE/'varavu'))['main'].__globals__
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
