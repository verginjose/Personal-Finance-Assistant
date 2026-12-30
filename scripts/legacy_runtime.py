"""Frozen pre-cutover recovery helpers. Never installed by the A1 CLI."""
import argparse
from contextlib import nullcontext
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import subprocess as sp
import sys
import tarfile
import tempfile
import time

APP = Path('/opt/varavu-compose')
DATA = Path('/srv/varavu')
UNITS = Path('/etc/systemd/system')
CLI = Path('/usr/local/bin/varavu')
PORTAINER = Path('/opt/varavu-portainer/portainer.sh')
RUNTIME = APP/'scripts/runtime.sh'
BACKUPS = Path('/srv/varavu-backups')
KUBE = ['kubectl', '--request-timeout=15s', '-n', 'pfa']


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def call(*args):
    sp.run(args, check=True)


def output(*args):
    return sp.check_output(args, text=True).strip()


def lock(name):
    handle = open('/run/varavu-'+name+'.lock', 'a')
    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return handle


def platform():
    states = output('systemctl', 'show', '-p', 'ActiveState', '--value', 'k3s', 'varavu').split()
    require(len(states) == 2 and set(states) <= {'active', 'inactive'} and states.count('active') < 2,
            'Conflicting, failed or transitioning runtimes. Check varavu status.')
    return ('k3s', 'compose')[states.index('active')] if 'active' in states else 'offline'


def managed(root):
    # Explicit list. Keep installed Compose overrides, credentials and storage intact.
    for name in ('runtime_spec.py', 'prepare-runtime.py', 'container-metrics.py', 'runtime.sh',
                 'migrate-storage.sh', 'compose-loki.py', 'oci-export.sh', 'oci-import.sh'):
        yield root/'scripts'/name, APP/'scripts'/name
    for name in ('docker-compose.yml', 'compose.shared.yml', 'k8s/finance-deployment.py',
                 'k8s/host/backup-postgres.sh', 'observability/prometheus/render-cloud.py'):
        yield root/name, APP/name
    for name in ('varavu.service', 'varavu-sampler.service', 'varavu-sampler.timer',
                 'varavu-loki.service', 'varavu-loki.timer',
                 'varavu-cluster-test.service', 'varavu-cluster-test.timer'):
        if (UNITS/name).exists():
            yield root/'scripts/systemd'/name, UNITS/name
    if (UNITS/'k3s-node-ip.service').exists():
        yield root/'k8s/host/k3s-node-ip.service', UNITS/'k3s-node-ip.service'
    yield root/'scripts/systemd/k3s-varavu.conf', UNITS/'k3s.service.d/varavu.conf'
    test = Path('/usr/local/lib/varavu-cluster-test')
    if (test/'runner.py').exists():
        yield root/'scripts/cluster-test-runner.py', test/'runner.py'
        for name in ('check.py', 'routes.txt', 'receipt.png'):
            yield root/'k8s/cluster-test'/name, test/name
    yield root/'scripts/varavu', CLI


def publish(src, dest, mode):
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
        staging = Path(tmp.name)
    try:
        shutil.copyfile(src, staging)
        staging.chmod(mode)
        staging.replace(dest)
    finally:
        staging.unlink(missing_ok=True)


def upgrade(files, check):
    changes = []
    for src, dest in files:
        require(src.is_file() and not src.is_symlink() and not dest.is_symlink(), f'Unexpected path {src}')
        mode = 0o755 if src.suffix == '.sh' or dest == CLI else 0o644
        if src.suffix == '.sh':
            call('/usr/bin/bash', '-n', src)
        if src.suffix == '.py' or dest == CLI:
            compile(src.read_bytes(), str(src), 'exec')
        if not dest.exists() or dest.read_bytes() != src.read_bytes() or dest.stat().st_mode & 0o777 != mode:
            changes.append((src, dest, mode))
            print('Update', dest)
    if not changes:
        print('Managed files are current.')
        return
    if check:
        return
    with tempfile.TemporaryDirectory(dir=APP) as folder:
        previous = []
        try:
            for i, (src, dest, mode) in enumerate(changes):
                old = Path(folder)/str(i)
                if dest.exists():
                    shutil.copy2(dest, old)
                previous.append((dest, old))
                publish(src, dest, mode)
            call('systemctl', 'daemon-reload')
        except BaseException:
            for dest, old in reversed(previous):
                if old.exists():
                    publish(old, dest, old.stat().st_mode & 0o777)
                else:
                    dest.unlink(missing_ok=True)
            call('systemctl', 'daemon-reload')
            raise
    print('Updated host tools. No workloads restarted.')


def doctor(spec):
    active = platform()
    print('Runtime', active, flush=True)
    require(active != 'offline', 'Both runtimes are stopped.')
    storage = dict(line.split() for line in (DATA/'storage.map').read_text().splitlines())
    require(set(storage) == set(spec['storage']), 'Unexpected storage map')
    for name, path in storage.items():
        require((DATA/name).is_dir(), f'Missing data directory {name}')
        if active == 'k3s':
            require((DATA/name).samefile(path), f'Wrong PVC binding for {name}')
    if active == 'k3s':
        desired = runpy.run_path(str(APP/'scripts/prepare-runtime.py'))['deployed_images']()
        config = json.loads(output('systemd-creds', 'decrypt', '--name=live.json',
                                   '/etc/varavu/live.json.cred', '-'))['services']
        for name, (_, local) in desired.items():
            if config[name]['image'] != local:
                print('Image refresh pending on switch:', name)
        data = output(*KUBE, 'get', '--raw',
                      '/api/v1/namespaces/pfa/services/prometheus:9090/proxy/api/v1/query?query=up')
    else:
        config = json.loads(Path('/run/varavu/live.json').read_text())['services']
        for name in spec['apps']:
            actual = output('docker', 'inspect', '-f', '{{.Config.Image}} {{.State.Running}}', name)
            require(actual == config[name]['image']+' true', f'Wrong or stopped image for {name}')
        for name, dest in spec['storage'].items():
            container = 'ocr-service' if name == 'paddle-model-cache' else name
            mounts = json.loads(output('docker', 'inspect', '-f', '{{json .Mounts}}', container))
            require(any(m['Destination'] == dest and m['Source'] == str(DATA/name) for m in mounts),
                    f'Wrong Compose mount for {name}')
        data = output('curl', '-fsS', '--max-time', '6', 'http://127.0.0.1:9090/api/v1/query?query=up')
    targets = json.loads(data)['data']['result']
    healthy = {r['metric']['job'] for r in targets if r['value'][1] == '1'}
    missing = set(spec['targets']) - healthy
    require(not missing, f'Missing or down targets {sorted(missing)}')
    for path in spec['frontend_checks']:
        url = 'https://verginjose.cloud'+path
        result = output('curl', '-fsS', '--max-time', '8', '-o', '/dev/null', '-w', '%{http_code}', url)
        require(result == '200', f'{url} returned {result}')
    print('Storage, deployed images, shared Prometheus targets and public routes OK.')


def check_archive(archive, names):
    with tarfile.open(archive, 'r:') as tar:
        for member in tar:
            path = Path(member.name)
            require(not path.is_absolute() and '..' not in path.parts and (member.isfile() or member.isdir())
                    and (not path.parts or path.parts[0] in (*names, 'storage.map')),
                    'Unexpected entry in backup')


def exchange(stage):
    require(platform() == 'offline', 'Storage is busy')
    # Bind mounts can share a device ID, so Path.is_mount() alone is insufficient.
    mounts = set(output('findmnt', '-rn', '-o', 'TARGET').splitlines())
    require(not any(Path(path).is_relative_to(DATA) for path in mounts), 'Shared storage is still mounted')
    for line in (DATA/'storage.map').read_text().splitlines():
        name, path = line.split()
        require(path not in mounts, 'PVC still mounted: '+name)
    # Exchange directories atomically on the same Fedora filesystem.
    import ctypes
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(-100, os.fsencode(stage), -100, os.fsencode(DATA), 2):
        raise OSError(ctypes.get_errno(), 'Storage exchange failed')
    print('Restored. Previous data retained at', stage)


def restore(archive, names, activate):
    # Restore only verified local offline archives. Never extract over a running dataset.
    require(platform() == 'offline', 'Run varavu stop first.')
    require(not output('docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=varavu'),
            'Compose containers still running')
    require(sp.run(['pgrep','-f','^/[^ ]*containerd-shim.*-namespace k8s.io'],
                   stdout=sp.DEVNULL).returncode == 1, 'Kubernetes containers still running')
    require(archive.is_file() and archive.stat().st_uid == os.geteuid() and not archive.stat().st_mode & 0o022,
            'Use a trusted root-owned full backup.')
    check_archive(archive, names)
    stage = Path(tempfile.mkdtemp(prefix='.varavu-restore-', dir=DATA.parent))
    print('Staging in', stage, flush=True)
    for action in ('--extract', '--compare'):
        call('tar', action, '--numeric-owner', '--acls', '--xattrs', '--selinux', '-f', archive, '-C', stage)
    require((stage/'storage.map').read_bytes() == (DATA/'storage.map').read_bytes(),
            'Backup belongs to a different storage map')
    for name in names:
        require((stage/name).is_dir(), 'Missing '+name)
    for marker in ('postgres-primary/pgdata/PG_VERSION', 'postgres-replica/pgdata/PG_VERSION',
                   'postgres-replica/pgdata/standby.signal', 'redis/appendonlydir',
                   'rabbitmq/mnesia/rabbit@rabbitmq-0', 'minio/.minio.sys'):
        require((stage/marker).exists(), 'Missing '+marker)
    if not activate:
        print('Verified restored copy. Current data unchanged.')
        return
    exchange(stage)


def parse_cpu_m(text):
    value = text.strip()
    if value.endswith('%'):
        return float(value[:-1]) * 10.0
    if value.endswith('n'):
        return float(value[:-1]) / 1e6
    if value.endswith('m'):
        return float(value[:-1])
    return float(value) * 1000.0


def parse_mem_mi(text):
    token = text.strip().split('/')[0].strip()
    match = re.fullmatch(r'([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]*)', token)
    require(match is not None, f'Unexpected memory value: {text}')
    num = float(match.group(1))
    unit = match.group(2)
    scale = {
        '': 1 / (1024 ** 2), 'B': 1 / (1024 ** 2),
        'Ki': 1 / 1024, 'KiB': 1 / 1024, 'K': 1000 / (1024 ** 2), 'kB': 1000 / (1024 ** 2),
        'Mi': 1.0, 'MiB': 1.0, 'M': (1000 ** 2) / (1024 ** 2), 'MB': (1000 ** 2) / (1024 ** 2),
        'Gi': 1024.0, 'GiB': 1024.0, 'G': (1000 ** 3) / (1024 ** 2), 'GB': (1000 ** 3) / (1024 ** 2),
        'Ti': 1024.0 ** 2, 'TiB': 1024.0 ** 2, 'T': (1000 ** 4) / (1024 ** 2), 'TB': (1000 ** 4) / (1024 ** 2),
    }
    require(unit in scale, f'Unexpected memory unit: {unit}')
    return num * scale[unit]


def unit_mem_mi(*units):
    total = 0.0
    for line in output('systemctl', 'show', '-p', 'MemoryCurrent', '--value', *units).splitlines():
        value = line.strip()
        if value.isdigit() and int(value) < (1 << 63):
            total += int(value) / (1024 ** 2)
    return total


def sort_rows(rows, sort_by):
    key_fn = {
        'cpu': lambda r: (-r[1], -r[2], r[0]),
        'mem': lambda r: (-r[2], -r[1], r[0]),
        'name': lambda r: (r[0],),
    }[sort_by]
    rows.sort(key=key_fn)


def print_workload_stats(rows, sort_by):
    sort_rows(rows, sort_by)
    print(f'{"OCI CONTAINER":<34} {"CPU":>9} {"MEMORY":>12}')
    for name, cpu, memory in rows:
        print(f'{name:<34} {cpu/10:>8.2f}% {memory:>8.1f} MiB')
    print(f'{"Total containers":<34} {sum(r[1] for r in rows)/10:>8.2f}% {sum(r[2] for r in rows):>8.1f} MiB')


def stats(sort_by='name'):
    active = platform()
    require(active != 'offline', 'Both runtimes are stopped.')
    rows = []
    platform_rows = []
    if active == 'k3s':
        raw = output('kubectl', '--request-timeout=15s', 'top', 'pods', '-A', '--no-headers')
        for line in raw.splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            ns, name, cpu, mem = parts[0], parts[1], parse_cpu_m(parts[2]), parse_mem_mi(parts[3])
            if ns == 'pfa':
                rows.append((name, cpu, mem))
            else:
                platform_rows.append((f'{ns}/{name}', cpu, mem))
        service_mem = unit_mem_mi('k3s.service')
        platform_label = 'Platform service (k3s.service)'
        workload_label = f'Workloads (pfa, {len(rows)} pods)'
    else:
        ids = output('docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=varavu').split()
        require(ids, 'No running Varavu containers')
        raw = output('docker', 'stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}', *ids)
        for line in raw.splitlines():
            name, cpu, mem = line.split('\t')
            rows.append((name, parse_cpu_m(cpu), parse_mem_mi(mem)))
        service_mem = unit_mem_mi('docker.service', 'containerd.service')
        platform_label = 'Platform (docker + containerd)'
        workload_label = f'Workloads (varavu, {len(rows)} containers)'

    sort_rows(rows, sort_by)
    width = max([len(r[0]) for r in rows] + [len(workload_label), len(platform_label), 34]) + 2
    print(f'Runtime: {active} (Varavu stack only; excludes host OS and desktop processes)')
    print(f'{"NAME":<{width}} {"CPU":>8} {"MEMORY":>12}')
    for name, cpu, mem in rows:
        print(f'{name:<{width}} {round(cpu):>7}m {round(mem):>8} MiB')
    print('-' * (width + 22))
    wl_cpu = sum(r[1] for r in rows)
    wl_mem = sum(r[2] for r in rows)
    print(f'{workload_label:<{width}} {round(wl_cpu):>7}m {round(wl_mem):>8} MiB')
    plat_pod_cpu = sum(r[1] for r in platform_rows)
    plat_pod_mem = sum(r[2] for r in platform_rows)
    if active == 'k3s':
        pod_label = f'Platform pods (k3s, {len(platform_rows)} pods)'
        print(f'{pod_label:<{width}} {round(plat_pod_cpu):>7}m {round(plat_pod_mem):>8} MiB')
    print(f'{platform_label:<{width}} {"-":>8} {round(service_mem):>8} MiB')
    total_cpu = wl_cpu + plat_pod_cpu
    total_mem = wl_mem + plat_pod_mem + service_mem
    print(f'{"Total Varavu stack":<{width}} {round(total_cpu):>7}m {round(total_mem):>8} MiB')


def show_backups():
    sections = [('Offline full archives (/srv/varavu-backups)', BACKUPS, 'varavu-*.tar*')]
    for label, folder in [('Root PostgreSQL dumps (/root/pfa-backups)', Path('/root/pfa-backups'))]:
        sections.append((label, folder, 'pfa-*.sql'))
    sudo_user = os.environ.get('SUDO_USER')
    if sudo_user and sudo_user != 'root':
        user_home = Path('/home')/sudo_user
        sections.append((f'User PostgreSQL dumps ({user_home}/pfa-backups)', user_home/'pfa-backups', 'pfa-*.sql'))
    found = False
    for title, folder, pattern in sections:
        if not folder.is_dir():
            continue
        entries = sorted(folder.glob(pattern), key=lambda p: p.stat().st_mtime, reverse=True)
        if not entries:
            continue
        found = True
        print(title)
        for path in entries[:10]:
            st = path.stat()
            size_mi = st.st_size / (1024 ** 2)
            stamp = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).strftime('%Y-%m-%d %H:%M UTC')
            print(f'  {stamp}  {size_mi:8.1f} MiB  {path}')
    if not found:
        print('No backups found.')


def show_urls():
    print('Public app:        https://verginjose.cloud')
    print('Local API:         http://127.0.0.1:8080')
    print('Local Prometheus:  http://127.0.0.1:9090')
    print('Portainer (local): https://127.0.0.1:9443')
    print('Portainer (tunnel):https://portainer.verginjose.cloud')


def boot_mode(target):
    if target == 'off':
        call('systemctl', 'disable', 'k3s.service', 'varavu.service')
    elif target == 'compose':
        call('systemctl', 'disable', 'k3s.service')
        call('systemctl', 'enable', 'varavu.service')
    else:
        call('systemctl', 'disable', 'varavu.service')
        call('systemctl', 'enable', 'k3s.service')
    print('Boot auto-start set to:', target)


# Keep the installed single-file CLI usable without a checkout on the laptop.
OCI_SERVICES = ('auth-service', 'command-service', 'query-service',
                'edge-router', 'minio', 'redis', 'postgres-primary', 'prometheus',
                'cloudflared', 'oci-host')
OCI_IMAGE_TAGS = {
    'auth-service': 'varavu/auth-service:dev',
    'command-service': 'varavu/command-service:dev',
    'query-service': 'varavu/query-service:dev',
    'edge-router': 'varavu-edge-router:latest',
}
OCI_DATA_SERVICES = ('postgres-primary', 'minio')
OCI_DATA_TIMERS = 'varavu-data-metrics.timer varavu-test-cleanup.timer'
OCI_DATA_PROJECT = """set -eu
dc() { sudo -n docker compose -p varavu-data -f /opt/varavu-data/compose.json "$@"; }
"""
OCI_DATA_START = 'dc up -d --no-build --pull never --wait --wait-timeout 120'
OCI_TIMERS = 'varavu-oci.timer varavu-oci-test.timer'
OCI_PROJECT = """set -eu
cd "$HOME/varavu"
test -f compose.oci-live.yml && test -f .env || { echo 'Missing OCI live installation' >&2; exit 1; }
dc() { sudo -n docker compose -p varavu -f docker-compose.yml -f compose.oci-dev.yml -f compose.oci-live.yml --profile public --profile oci-monitoring "$@"; }
"""
OCI_STOP_CMD = f"""sudo -n systemctl stop {OCI_TIMERS}
sudo -n systemctl stop varavu-oci-test.service varavu-oci.service
dc stop cloudflared
dc stop"""
OCI_START_CMD = f"""if dc config --services | grep -Fxq frontend; then
    dc up -d --no-build --pull never --wait --wait-timeout 300 frontend prometheus oci-host
    origin=http://127.0.0.1:3001
else
    dc up -d --no-build --pull never --wait --wait-timeout 300 edge-router prometheus oci-host
    origin=http://127.0.0.1:8080
fi
for path in /api/auth/health /api/query/health /api/query/analytics/health; do
    curl --retry 10 --retry-all-errors --retry-delay 2 --max-time 15 -fsS -o /dev/null "$origin$path"
done
dc up -d --no-deps --pull never cloudflared
sudo -n systemctl start {OCI_TIMERS}"""


def local_script(name):
    # /opt/varavu-compose is root-only (0700), so non-root callers cannot stat
    # inside it; every caller invokes these helpers via sudo.
    if Path(__file__).resolve().parent.name != 'scripts':
        return APP/'scripts'/name
    local = Path(__file__).resolve().parent/name
    return local if local.is_file() else APP/'scripts'/name


def oci_parser(sub):
    parser = sub.add_parser('oci', help='Manage the OCI Compose deployment over SSH',
                            description='Use your normal account and the varavu-oci SSH alias or OCI_DEV_HOST.')
    parser.add_argument('--host', default=os.getenv('OCI_DEV_HOST'),
                        help='VM address for ubuntu with ~/.ssh/varavu-oci-dev (default: OCI_DEV_HOST)')
    commands = parser.add_subparsers(dest='action')
    for name, description in (
        ('status', 'Show services and timers (default)'),
        ('ps', 'List OCI containers'),
        ('ssh', 'Open a shell on the app (default) or data VM'),
        ('urls', 'Show public app, dashboard and CPU gauge'),
        ('doctor', 'Check containers, timers, local routes, HTTPS and Prometheus targets'),
        ('test', 'Run the OCI Cluster Test now using its synthetic account'),
        ('start', 'Resume installed services and timers, starting the tunnel last'),
        ('stop', 'Stop the OCI stack and timers, keeping all volumes'),
        ('backups', 'List downloaded OCI PostgreSQL dumps'),
        ('backup', 'Download a PostgreSQL dump to a private local file (excludes uploads)'),
    ):
        commands.add_parser(name, help=description)
    commands.choices['ssh'].add_argument('target', nargs='?', choices=['app', 'data'], default='app')
    stats_parser = commands.add_parser('stats', help='Show live container CPU and memory, VM and disk usage')
    stats_parser.add_argument('-s', '--sort', choices=['name', 'cpu', 'mem'], default='name')
    logs = commands.add_parser('logs', help='Read OCI service or timer logs')
    logs.add_argument('service', nargs='?', choices=(*OCI_SERVICES, 'cluster-test', 'monitor'))
    logs.add_argument('-n', '--lines', type=int, default=60)
    logs.add_argument('-f', '--follow', action='store_true')
    commands.add_parser('restart', help='Restart one OCI container').add_argument('service', choices=OCI_SERVICES)


def grafana_parser(sub):
    parser = sub.add_parser('grafana', help='Sync repo dashboards and alerts to Grafana Cloud')
    commands = parser.add_subparsers(dest='action', required=True)
    sync_cmd = commands.add_parser('sync', help='Push repo dashboards and runtime-gated alerts to Grafana Cloud')
    sync_cmd.add_argument('--check', action='store_true', help='Preview changes without writing')
    scope = sync_cmd.add_mutually_exclusive_group()
    scope.add_argument('--dashboards-only', action='store_true', help='Sync dashboards only')
    scope.add_argument('--alerts-only', action='store_true', help='Sync alert rules only')
    sync_cmd.add_argument('--oci-only', action='store_true', help='Sync OCI dashboard and alerts only')
    sync_cmd.add_argument('--url', default=os.getenv('GRAFANA_CLOUD_URL', 'https://peacefulpenguin2735.grafana.net'))


def grafana(args):
    source = Path(__file__).resolve()
    root = source.parents[1] if source.parent.name == 'scripts' else Path.cwd()
    script = root/'observability/grafana/cloud/sync_all.py'
    require(script.is_file(), 'Run varavu grafana from the repository root.')
    cmd = [sys.executable, '-B', str(script), '--url', args.url]
    if args.check:
        cmd.append('--check')
    if args.dashboards_only:
        cmd.append('--dashboards-only')
    if args.alerts_only:
        cmd.append('--alerts-only')
    if args.oci_only:
        cmd.append('--oci-only')
    call(*cmd)


def oci_ssh(host):
    require(os.geteuid() != 0, 'Run varavu oci without sudo so SSH uses your own key and known hosts.')
    ssh = ['ssh', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12',
           '-o', 'ServerAliveInterval=30', '-o', 'IdentitiesOnly=yes']
    if host:
        require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]*', host), 'Expected a VM IP or DNS name')
        return [*ssh, '-i', str(Path.home()/'.ssh/varavu-oci-dev'), 'ubuntu@'+host]
    return [*ssh, 'varavu-oci']


def oci_data_ssh(ssh):
    """Keep standalone hosts independent of the laptop's default deployment."""
    host = os.getenv('OCI_DATA_HOST')
    if host:
        return oci_ssh(host)
    config = Path.home()/'.ssh/config'
    if ssh[-1] == 'varavu-oci' and config.is_file() and re.search(
            r'(?im)^\s*Host\s+varavu-data\s*$', config.read_text()):
        return [*ssh[:-1], 'varavu-data']
    return ssh


def oci_app_services(ssh, data):
    if data == ssh:
        return OCI_SERVICES
    return tuple(name for name in OCI_SERVICES if name not in OCI_DATA_SERVICES)


def oci_summary(ssh, project, services):
    try:
        running = output(*ssh, project + 'dc ps --services --status running')
        count = len(set(running.splitlines()).intersection(services))
        state = 'active' if count == len(services) else 'degraded' if count else 'stopped'
        print(f'OCI ({ssh[-1]}): {state} ({count}/{len(services)} containers)')
    except (OSError, sp.CalledProcessError) as exc:
        print(f'OCI ({ssh[-1]}): unreachable ({exc})')


def oci_start(ssh):
    data = oci_data_ssh(ssh)
    if data != ssh:
        call(*data, OCI_DATA_PROJECT + OCI_DATA_START + f"""
sudo -n docker start oci-data-host >/dev/null 2>&1 || true
sudo -n systemctl start {OCI_DATA_TIMERS} varavu-data-cpu-floor.service 2>/dev/null || true""")
        call(*ssh, 'sudo -n systemctl start varavu-link.service')
    call(*ssh, OCI_PROJECT + OCI_START_CMD + '\nsudo -n systemctl start varavu-oci-cpu-floor.service 2>/dev/null || true')


def oci_stop(ssh):
    data = oci_data_ssh(ssh)
    if data != ssh:
        call(*data, OCI_DATA_PROJECT + 'dc config -q')
    call(*ssh, OCI_PROJECT + OCI_STOP_CMD)
    if data != ssh:
        # Keep CPU floor services running so OCI VMs stay above the 20% idle floor.
        call(*data, OCI_DATA_PROJECT + f"""sudo -n systemctl stop {OCI_DATA_TIMERS} 2>/dev/null || true
sudo -n systemctl stop varavu-test-cleanup.service 2>/dev/null || true
dc stop""")


def pause_oci_writers(ssh):
    data = oci_data_ssh(ssh)
    if data != ssh:
        call(*data, OCI_DATA_PROJECT + 'dc config -q')
    writers = 'dc stop cloudflared edge-router auth-service command-service query-service'
    if data == ssh:
        writers += ' minio'
    call(*ssh, OCI_PROJECT + f"""sudo -n systemctl stop {OCI_TIMERS}
sudo -n systemctl stop varavu-oci-test.service varavu-oci.service
{writers}""")
    if data != ssh:
        call(*data, OCI_DATA_PROJECT + """sudo -n systemctl stop varavu-test-cleanup.timer varavu-test-cleanup.service 2>/dev/null || true
dc stop minio""")
    project = OCI_PROJECT if data == ssh else OCI_DATA_PROJECT
    call(*data, project + OCI_DATA_START + ' postgres-primary')
    return data, project


def run_pipe(left_cmd, right_cmd):
    left = sp.Popen(left_cmd, stdout=sp.PIPE)
    try:
        right = sp.Popen(right_cmd, stdin=left.stdout)
        left.stdout.close()
        right_rc = right.wait()
        left_rc = left.wait()
    except BaseException:
        left.kill()
        left.wait()
        raise
    if left_rc != 0:
        raise sp.CalledProcessError(left_rc, left_cmd)
    if right_rc != 0:
        raise sp.CalledProcessError(right_rc, right_cmd)


def oci_sync_images(ssh):
    require(os.geteuid() != 0, 'Run image sync without sudo so SSH uses your own key.')
    local_images = json.loads(output('sudo', str(local_script('runtime.sh')), 'live-images'))
    inspect_tags = ' '.join(shlex.quote(tag) for tag in OCI_IMAGE_TAGS.values())
    remote_raw = output(*ssh, f"""set -eu
for tag in {inspect_tags}; do
    id=$(sudo -n docker image inspect -f '{{{{.Id}}}}' "$tag" 2>/dev/null || true)
    printf '%s\t%s\n' "$tag" "$id"
done""")
    remote_ids = {}
    for line in remote_raw.splitlines():
        tag, _, img_id = line.partition('\t')
        remote_ids[tag] = img_id.strip()

    updated = []
    for app, oci_tag in OCI_IMAGE_TAGS.items():
        info = local_images[app]
        local_ref, local_id = info['ref'], info['id']
        if remote_ids.get(oci_tag) == local_id:
            print(f'OCI image up to date: {app} ({oci_tag})')
            continue
        print(f'Syncing {app} -> {oci_tag} ({local_ref})...', flush=True)
        remote_cmd = (f'gzip -dc | sudo -n docker load >/dev/null && '
                      f'sudo -n docker tag {shlex.quote(local_ref)} {shlex.quote(oci_tag)}')
        run_pipe(['bash', '-o', 'pipefail', '-c',
                  f'sudo docker save {shlex.quote(local_ref)} | gzip -1'],
                 [*ssh, remote_cmd])
        updated.append(app)
    return updated


def sync_fedora_to_oci_data(ssh):
    print('Stopping OCI writers and backing up current OCI database...', flush=True)
    data, project = pause_oci_writers(ssh)
    oci_backup(ssh)
    print('Streaming Fedora PostgreSQL and MinIO data to OCI...', flush=True)
    remote_import = project + """
umask 077
tmp=$(mktemp -d "/tmp/varavu-switch-in.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
cat >"$tmp/incoming.tar.gz"
test -s "$tmp/incoming.tar.gz"
mkdir -p "$tmp/imported"
tar xzf "$tmp/incoming.tar.gz" --no-same-owner -C "$tmp/imported"
(cd "$tmp/imported" && sha256sum -c database.sha256 >/dev/null && sha256sum --quiet -c minio.sha256)
dest=$(sudo -n docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' minio)
test -n "$dest" && sudo -n test -d "$dest/.minio.sys" || exit 1
test -d "$tmp/imported/minio/.minio.sys"
expected_users=$(tr -d '[:space:]' <"$tmp/imported/users.count")
expected_sessions=$(tr -d '[:space:]' <"$tmp/imported/sessions.count")
dc exec -T postgres-primary psql -X -U pfa_admin -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS pfa_oci_in;" \
  -c "CREATE DATABASE pfa_oci_in TEMPLATE template0;"
dc exec -T postgres-primary pg_restore -U pfa_admin -d pfa_oci_in \
  --single-transaction --exit-on-error --no-owner --no-privileges <"$tmp/imported/database.dump"
actual_users=$(dc exec -T postgres-primary psql -X -At -U pfa_admin -d pfa_oci_in -v ON_ERROR_STOP=1 \
  -c 'SELECT count(*) FROM auth.users')
actual_sessions=$(dc exec -T postgres-primary psql -X -At -U pfa_admin -d pfa_oci_in -v ON_ERROR_STOP=1 \
  -c 'SELECT count(*) FROM auth.refresh_sessions')
test "$actual_users" = "$expected_users" || { echo "OCI user count mismatch: $actual_users != $expected_users" >&2; exit 1; }
test "$actual_sessions" = "$expected_sessions" || { echo "OCI session count mismatch: $actual_sessions != $expected_sessions" >&2; exit 1; }
dc exec -T postgres-primary psql -X -U pfa_admin -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'pfa_oci' AND pid <> pg_backend_pid();" \
  -c "DROP DATABASE IF EXISTS pfa_oci_prev;" \
  -c "ALTER DATABASE pfa_oci RENAME TO pfa_oci_prev;" \
  -c "ALTER DATABASE pfa_oci_in RENAME TO pfa_oci;" \
  -c "DROP DATABASE IF EXISTS pfa_oci_prev;"
sudo -n find "$dest" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
sudo -n cp -a "$tmp/imported/minio/." "$dest/"
sudo -n chown -R 1000:1000 "$dest"
echo "Restored Fedora database ($actual_users users) and MinIO onto OCI."
"""
    run_pipe(['sudo', '/usr/bin/bash', str(local_script('oci-export.sh'))],
             [*data, remote_import])


def sync_oci_to_fedora_data(ssh):
    print('Stopping OCI writers and streaming OCI PostgreSQL + MinIO data to Fedora...', flush=True)
    data, project = pause_oci_writers(ssh)
    remote_export = project + """
umask 077
tmp=$(mktemp -d /tmp/varavu-oci-out.XXXXXXXX)
trap 'sudo -n rm -rf -- "$tmp"' EXIT
dc exec -T postgres-primary pg_dump -Fc --no-acl -U pfa_admin -d pfa_oci >"$tmp/database.dump"
dc exec -T postgres-primary psql -X -At -v ON_ERROR_STOP=1 -U pfa_admin -d pfa_oci \
  -c 'SELECT count(*) FROM auth.users' >"$tmp/users.count"
dc exec -T postgres-primary psql -X -At -v ON_ERROR_STOP=1 -U pfa_admin -d pfa_oci \
  -c 'SELECT count(*) FROM auth.refresh_sessions' >"$tmp/sessions.count"
src=$(sudo -n docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' minio)
test -n "$src" && sudo -n test -d "$src/.minio.sys" || exit 1
mkdir -p "$tmp/minio"
sudo -n cp -a "$src/." "$tmp/minio/"
(cd "$tmp" && sha256sum database.dump >database.sha256 && sudo -n find minio -type f -print0 | sort -z | sudo -n xargs -0 -r sha256sum >minio.sha256)
sudo -n tar czf - -C "$tmp" database.dump database.sha256 users.count sessions.count minio.sha256 minio
"""
    run_pipe([*data, remote_export],
             ['sudo', '/usr/bin/bash', str(local_script('oci-import.sh'))])
    oci_stop(ssh)


def remote_state(ssh, data):
    # An exporter or a partially started data VM cannot establish which DB is current.
    def services(host, project):
        return set(output(*host, project+'dc config -q && dc ps --services --status running').split())
    app = services(ssh, OCI_PROJECT)
    store = app if data == ssh else services(data, OCI_DATA_PROJECT)
    required = set(OCI_IMAGE_TAGS) | {'redis', 'cloudflared'}
    if not required.intersection(app) and not set(OCI_DATA_SERVICES).intersection(store):
        return False
    missing = (required - app) | (set(OCI_DATA_SERVICES) - store)
    require(not missing, f'OCI is partially running. Check varavu debug oci. Missing {sorted(missing)}')
    return True


def switch_plan(local, remote, target, skip_data=False, skip_images=False, offline_source=None):
    require(not (local != 'offline' and remote),
            'Fedora and OCI are both active. Verify the authoritative database before switching.')
    source = 'oci' if remote else local
    require(not offline_source or (source == 'offline' and not skip_data),
            '--data-from is only for stopped platforms and cannot be combined with --skip-data.')
    if source == target:
        return source, []
    actions = []
    if source == 'offline' and (not offline_source or offline_source == ('oci' if target == 'oci' else 'fedora')):
        actions.append('use existing '+('OCI' if target == 'oci' else 'Fedora')+' data (no transfer)')
    if target == 'oci':
        if local != 'offline':
            actions.append('stop Fedora')
        if not skip_images:
            actions.append('sync images to OCI')
        if (local != 'offline' or offline_source == 'fedora') and not skip_data:
            actions.append('copy PostgreSQL and MinIO to OCI')
    elif remote or offline_source == 'oci':
        actions.append('stop OCI' if skip_data else 'copy PostgreSQL and MinIO to Fedora and stop OCI')
    elif local != 'offline':
        actions.append('stop '+local)
    actions.append('start '+target)
    return source, actions


def check_k3s_runner():
    busy = output('gh', 'api', '--paginate', f'repos/{REPOSITORY}/actions/runners',
                  '--jq', '.runners[] | select(.name == "pfa-k3s-official" and .busy) | .name')
    require(not busy, 'K3s runner busy. Wait for the workflow to finish before switching.')


def switch_runtime(target, host=None, skip_data=False, skip_images=False, check=False, offline_source=None):
    if os.geteuid() == 0:
        require(target != 'oci' and not check and not skip_data and not skip_images and not host and not offline_source,
                'Run varavu switch without sudo for SSH, preview and transfer options.')
        print('Local recovery mode skips OCI checks. Verify OCI writers are stopped.', file=sys.stderr)
        require(not ci_active(), 'Run varavu ci stop before a local recovery switch.')
        if platform() != target:
            call(RUNTIME, target)
        return
    require(target == 'oci' or not skip_images, '--skip-images applies only to OCI.')
    ssh = oci_ssh(host)
    data = oci_data_ssh(ssh)
    local = platform()
    remote = remote_state(ssh, data)
    source, actions = switch_plan(local, remote, target, skip_data, skip_images, offline_source)
    if not actions:
        print(target, 'is already active. No changes.')
        return
    refresh_ci = local == 'k3s' and target != 'k3s'
    if refresh_ci:
        actions.insert(0, 'refresh CI snapshot')
        actions.insert(0, 'check K3s runner')
    resume_ci = ci_active()
    if resume_ci:
        actions.insert(int(refresh_ci), 'stop CI session')
        actions.append('restart CI session')
    print(source, '->', target, '|', ' -> '.join(actions), flush=True)
    if check:
        return
    call('sudo', '-v')
    if refresh_ci:
        check_k3s_runner()
    if resume_ci:
        ci_command('stop')
    try:
        if target == 'k3s':
            try:
                call('sudo', 'test', '!', '-e', '/run/varavu-ci/registry-in-use')
            except sp.CalledProcessError as error:
                raise ValueError('Check sudo access and run varavu ci stop before switching to K3s.') from error
        require(platform() == local and remote_state(ssh, data) == remote,
                'Runtime changed during preflight. Repeat the switch preview.')
        if refresh_ci:
            refresh_ci_snapshot()
            # A job may have started during image sync or snapshot preparation.
            check_k3s_runner()
    except (ValueError, OSError, sp.CalledProcessError):
        if resume_ci and platform() == local:
            ci_command('start')
        raise
    runtime_sh = str(local_script('runtime.sh'))
    if target == 'oci':
        if local != 'offline':
            call('sudo', runtime_sh, 'offline')
        if not skip_images:
            oci_sync_images(ssh)
        if (local != 'offline' or offline_source == 'fedora') and not skip_data:
            sync_fedora_to_oci_data(ssh)
        oci_start(ssh)
    else:
        if remote or offline_source == 'oci':
            if skip_data:
                oci_stop(ssh)
            else:
                sync_oci_to_fedora_data(ssh)
        call('sudo', runtime_sh, target)
        if target == 'compose' and PORTAINER.is_file():
            try:
                call('sudo', str(PORTAINER), 'start')
            except sp.CalledProcessError:
                print('App started. Check varavu portainer status.', file=sys.stderr)
    print(f'Switched active runtime to: {target}')
    if resume_ci:
        try:
            ci_command('start')
        except (OSError, sp.CalledProcessError) as error:
            raise ValueError(f'{target} is active but CI restart failed. Check varavu ci status.') from error


def oci_backup(ssh):
    directory = Path.home()/'varavu-backups'
    directory.mkdir(mode=0o700, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    dest = directory/f'oci-{stamp}.dump'
    command = 'dc exec -T postgres-primary pg_dump -Fc --no-acl -U pfa_admin -d pfa_oci'
    with tempfile.NamedTemporaryFile(dir=directory) as tmp:
        data = oci_data_ssh(ssh)
        project = OCI_PROJECT if data == ssh else OCI_DATA_PROJECT
        sp.run([*data, project + command], stdout=tmp, check=True)
        tmp.seek(0)
        require(tmp.read(5) == b'PGDMP', 'Expected a PostgreSQL custom-format dump')
        os.link(tmp.name, dest)
    print('PostgreSQL only (MinIO uploads excluded):', dest)


def oci_stats(ssh, project, sort):
    print(ssh[-1], flush=True)
    report = output(*ssh, project + """
ids=$(dc ps --status running -q)
test -n "$ids" || { echo 'OCI stack is stopped' >&2; exit 1; }
sudo -n docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' $ids
echo '--- VM ---'
free -h
df -h /
""")
    raw, _, host = report.partition('--- VM ---')
    rows = []
    for line in raw.splitlines():
        name, cpu, mem = line.split('\t')
        rows.append((name, parse_cpu_m(cpu), parse_mem_mi(mem)))
    print_workload_stats(rows, sort)
    print(host.strip())


def repo_root():
    source = Path(__file__).resolve()
    root = source.parents[1] if source.parent.name == 'scripts' else Path.cwd()
    require((root/'compose.oci-dev.yml').is_file(), 'Run this command from the trusted repository root.')
    return root


def oci(args):
    action = args.action or 'status'
    if action == 'urls':
        print('https://verginjose.cloud')
        print('https://peacefulpenguin2735.grafana.net/d/varavu-oci-overview')
        print('https://peacefulpenguin2735.grafana.net/d/varavu-oci-data')
        return
    if action == 'backups':
        dumps = sorted((Path.home()/'varavu-backups').glob('oci-*.dump'), reverse=True)
        for dump in dumps:
            print(f'{dump} ({dump.stat().st_size:,} bytes)')
        if not dumps:
            print('No local OCI database dumps.')
        return
    ssh = oci_ssh(args.host)
    data = oci_data_ssh(ssh)
    if action == 'ssh':
        if args.target == 'data':
            require(data != ssh, 'Configure Host varavu-data in ~/.ssh/config or set OCI_DATA_HOST.')
            return call(*data)
        return call(*ssh)
    if action == 'backup':
        return oci_backup(ssh)
    if action == 'stats':
        oci_stats(ssh, OCI_PROJECT, args.sort)
        if data != ssh:
            oci_stats(data, OCI_DATA_PROJECT, args.sort)
        return
    if action == 'stop':
        return oci_stop(ssh)
    if action == 'start':
        require(platform() == 'offline', 'Use varavu switch oci while Fedora is active.')
        return oci_start(ssh)
    project = OCI_PROJECT
    services = oci_app_services(ssh, data)
    if data != ssh:
        if action in ('logs', 'restart') and args.service in OCI_DATA_SERVICES:
            ssh, project = data, OCI_DATA_PROJECT
        if action == 'doctor':
            call(*data, OCI_DATA_PROJECT + f"""
for service in postgres-primary minio; do
    test "$(sudo -n docker inspect -f '{{{{.State.Health.Status}}}}' "$service")" = healthy
done
for unit in {OCI_DATA_TIMERS} varavu-data-cpu-floor.service; do
    systemctl is-active --quiet "$unit" || {{ echo "Inactive $unit"; exit 1; }}
done""")
            call(*ssh, 'systemctl is-active --quiet varavu-link.service && systemctl is-active --quiet varavu-oci-cpu-floor.service')
    if action in ('status', 'ps'):
        command = "dc ps -a --format 'table {{.Service}}\t{{.Status}}\t{{.Ports}}'"
        if data != ssh:
            print(data[-1], flush=True)
            call(*data, OCI_DATA_PROJECT + command)
            print(ssh[-1], flush=True)
        if action == 'status':
            command += '\nsystemctl list-timers --all --no-pager ' + OCI_TIMERS
    elif action == 'logs':
        require(0 <= args.lines <= 10000, 'Use 0 to 10000 log lines')
        units = {'cluster-test': 'varavu-oci-test.service', 'monitor': 'varavu-oci.service'}
        follow = ['-f'] if args.follow else []
        if args.service in units:
            words = ['sudo', '-n', 'journalctl', *follow, '--no-pager', '-u', units[args.service], '-n', str(args.lines)]
        else:
            words = ['dc', 'logs', *follow, '--no-color', '--tail', str(args.lines)]
            if args.service:
                words.append(args.service)
        command = shlex.join(words)
    elif action == 'restart':
        command = shlex.join(['dc', 'restart', '--timeout', '90', args.service])
    elif action == 'test':
        command = ('sudo -n systemctl start varavu-oci-test.service || '
                   '{ sudo -n journalctl --no-pager -u varavu-oci-test.service -n 12; exit 1; }\n'
                   'sudo -n cat /var/lib/varavu-oci-test/result.json; echo')
    elif action == 'doctor':
        command = f"""dc config -q
running=$(dc ps --services --status running)
for service in {' '.join(services)}; do
    echo "$running" | grep -Fxq "$service" || {{ echo "Missing $service" >&2; exit 1; }}
done
for timer in {OCI_TIMERS}; do systemctl is-active --quiet "$timer" || {{ echo "Inactive $timer"; exit 1; }}; done
for path in /api/auth/health /api/query/health /api/query/analytics/health; do
    code=$(curl --max-time 15 -sS -o /dev/null -w '%{{http_code}}' "http://127.0.0.1:8080$path")
    echo "http://127.0.0.1:8080$path $code"
    test "$code" = 200
done
for path in / /api/auth/health /api/query/health /api/query/analytics/health; do
    code=$(curl --max-time 15 -sS -o /dev/null -w '%{{http_code}}' "https://verginjose.cloud$path")
    echo "https://verginjose.cloud$path $code"
    test "$code" = 200
done
curl -fsS --max-time 10 http://127.0.0.1:9090/api/v1/targets | python3 -c '
import json,sys
targets = json.load(sys.stdin)["data"]["activeTargets"]
for target in targets:
    print(target["labels"]["job"], target["health"])
sys.exit(0 if len(targets) == {7 if data != ssh else 6} and all(t["health"] == "up" for t in targets) else 1)'
"""
    else:
        raise ValueError('Unknown OCI command')
    call(*ssh, project + command)


def debug_commands(scope):
    # No environment dumps, Secret objects, full container inspections or raw logs.
    probes = {}
    def add(group, name, *args):
        if scope in ('all', group):
            probes[group+'.'+name] = list(args)

    add('host', 'units', 'systemctl', 'show', '-p', 'Id,ActiveState,SubState', 'varavu', 'k3s',
        'docker', 'varavu-promote.timer', 'varavu-promote.service')
    add('host', 'disk', 'df', '-h', '/', '/srv/varavu')
    add('host', 'memory', 'free', '-h')
    add('host', 'cpu', 'uptime')
    for path in ('auth/health', 'query/health', 'query/analytics/health'):
        add('host', path, 'curl', '-fsS', '--max-time', '8', '-o', '/dev/null',
            '-w', 'HTTP %{http_code} in %{time_total}s', 'https://verginjose.cloud/api/'+path)
    for name in ('compose', 'ci'):
        project = 'varavu' if name == 'compose' else 'varavu-ci'
        add(name, 'containers', 'sudo', '-n', 'docker', 'ps', '-a', '--filter',
            'label=com.docker.compose.project='+project, '--format', '{{.Names}} {{.Status}} {{.Image}}')
    add('compose', 'usage', 'sudo', '-n', 'docker', 'stats', '--no-stream',
        '--format', '{{.Name}} {{.CPUPerc}} {{.MemUsage}}')
    add('ci', 'runs', 'gh', 'run', 'list', '-R', 'verginjose/Personal-Finance-Assistant',
        '-w', 'build.yml', '--limit', '5', '--json', 'databaseId,status,conclusion,headSha')
    add('ci', 'runners', 'gh', 'api', 'repos/verginjose/Personal-Finance-Assistant/actions/runners',
        '--jq', '.runners[] | [.name,.status,.busy]')
    add('ci', 'portainer', 'curl', '-kfsS', '--max-time', '4', '-o', '/dev/null',
        '-w', 'HTTP %{http_code}', 'https://127.0.0.1:9443/api/status')
    add('k3s', 'pods', *KUBE, 'get', 'pods', '-o', 'wide')
    add('k3s', 'argocd', 'kubectl', '-n', 'argocd', 'get', 'applications')
    add('k3s', 'warnings', *KUBE, 'get', 'events', '--field-selector=type=Warning',
        '--sort-by=.lastTimestamp', '-o', 'custom-columns=WHEN:.lastTimestamp,OBJECT:.involvedObject.name,REASON:.reason')
    sql = "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'"
    for name, prefix in [('k3s', [*KUBE, 'exec', 'postgres-primary-0', '-c', 'postgres', '--']),
                         ('compose', ['sudo', '-n', 'docker', 'exec', 'postgres-primary'])]:
        add(name, 'streaming_standbys', *prefix, 'psql', '-X', '-U', 'pfa_admin', '-d', 'postgres', '-Atqc', sql)
    if scope in ('all', 'oci'):
        ssh = oci_ssh(os.getenv('OCI_DEV_HOST'))
        data = oci_data_ssh(ssh)
        for role, host, project in [('app', ssh, OCI_PROJECT), ('data', data, OCI_DATA_PROJECT)]:
            if role == 'data' and data == ssh:
                continue
            floor = 'oci' if role == 'app' else 'data'
            add('oci', role, *host[:-1], '-o', 'BatchMode=yes', host[-1], project+
                'dc ps -a; df -h /; free -h; uptime; systemctl is-active varavu-'+floor+'-cpu-floor.service')
    return probes


def debug(args):
    from concurrent.futures import ThreadPoolExecutor

    def probe(item):
        name, cmd = item
        try:
            result = sp.run(cmd, text=True, capture_output=True, timeout=20)
            value = result.stdout.strip()[-5000:]
            ok = result.returncode == 0
            if name.endswith('.streaming_standbys'):
                ok = ok and value == '1'
            if not ok and not value:
                value = 'Unavailable (exit %s)' % result.returncode
                if cmd[0] == 'sudo':
                    value += '. Run sudo -v and retry.'
            return name, dict(ok=ok, output=value)
        except (OSError, sp.TimeoutExpired) as error:
            return name, dict(ok=False, output=type(error).__name__)

    require(args.watch is None or args.watch >= 2, 'Use --watch 2 or longer.')
    try:
        while True:
            probes = debug_commands(args.scope)
            with ThreadPoolExecutor(max_workers=5) as workers:
                results = dict(workers.map(probe, probes.items()))
            stamp = datetime.now(timezone.utc).isoformat(timespec='seconds')
            if args.json:
                print(json.dumps(dict(time=stamp, checks=results)), flush=True)
            else:
                print(stamp)
                for name, result in results.items():
                    print('[OK]' if result['ok'] else '[CHECK]', name, result['output'], flush=True)
            if args.watch is None:
                if any(not result['ok'] for result in results.values()):
                    raise SystemExit(1)
                return
            time.sleep(args.watch)
    except KeyboardInterrupt:
        return


def operator_lock():
    # Coordinate the full SSH transfer as well as the shorter host-side locks.
    state = Path.home()/'.local/state/varavu'
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    handle = (state/'operation.lock').open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        handle.close()
        raise ValueError('Another CLI operation is in progress.') from error
    return handle


def install_cli():
    require(os.geteuid() != 0, 'Run ./scripts/varavu install without sudo. It requests sudo as needed.')
    root = repo_root()
    source = root/'scripts'
    runpy.run_path(str(source/'runtime_spec.py'))['parity'](root)
    for script in ('ci/activate-ci.sh', 'portainer.sh'):
        call('bash', '-n', str(source/script))
    call('sudo', '-v')
    if ci_active() or sp.run(['sudo', 'test', '-e', '/run/varavu-ci/registry-in-use']).returncode == 0:
        print('Stopping previous CI session before installation.', flush=True)
        ci_command('stop')
    if PORTAINER.parent.is_dir():
        call('sudo', 'install', '-m', '755', str(source/'portainer.sh'), str(PORTAINER))
    call('sudo', str(source/'varavu'), 'update')
    local = Path.home()/'.local/bin/varavu'
    if local.is_file() and not local.samefile(CLI):
        with tempfile.NamedTemporaryFile(dir=local.parent, prefix='varavu.previous.', delete=False) as backup:
            shutil.copy2(local, backup.name)
        print('Previous user CLI saved at', backup.name)
        with tempfile.TemporaryDirectory(dir=local.parent) as folder:
            link = Path(folder)/'varavu'
            link.symlink_to(CLI)
            link.replace(local)
    print('Installed', CLI, '— CI remains stopped.')


def ci_active():
    return sp.run(['systemctl', 'is-active', '--quiet', 'varavu-promote.timer']).returncode == 0


REPOSITORY = 'verginjose/Personal-Finance-Assistant'
IMAGE_SERVICES = (*OCI_IMAGE_TAGS, 'ocr-service')


def require_ci_session():
    require(ci_active(), 'Run varavu ci start first.')
    if platform() != 'k3s':
        require(sp.run(['sudo', 'test', '-e', '/run/varavu-ci/registry-in-use']).returncode == 0,
                'Compose CI is stopped. Run varavu ci stop then varavu ci start.')


def dispatch_images(operation, **inputs):
    # Refuse to dispatch the legacy workflow that promoted every build.
    name = output('gh', 'api', f'repos/{REPOSITORY}/actions/workflows/build.yml', '--jq', '.name')
    require(name == 'Application images', 'Merge the manual deployment workflow into master first.')
    command = ['gh', 'workflow', 'run', 'build.yml', '--repo', REPOSITORY, '--ref', 'master']
    for key, value in dict(operation=operation, **inputs).items():
        command.extend(['-f', f'{key}={value}'])
    call(*command)


def build_images(service):
    require_ci_session()
    dispatch_images('build', service=service)
    print('Build requested. Find its run ID with varavu runs build. No deployment requested.')


def deploy_images(build_id, check):
    require(re.fullmatch(r'[1-9][0-9]{0,18}', build_id), 'Use the numeric run ID from varavu runs build.')
    if not check:
        require_ci_session()
    validator = runpy.run_path(str(repo_root()/'k8s/ci/image-workflow.py'))
    run = json.loads(output('gh', 'api', f'repos/{REPOSITORY}/actions/runs/{build_id}'))
    sha, attempt = validator['validate_run'](run, REPOSITORY, build_id)
    with tempfile.TemporaryDirectory() as folder:
        try:
            call('gh', 'run', 'download', build_id, '--repo', REPOSITORY,
                 '--name', f'image-digests-{attempt}', '--dir', folder)
        except sp.CalledProcessError as error:
            raise ValueError('Cannot download this build. Check GitHub access and select a recent run '
                             'that published images.') from error
        batch = validator['images'](Path(folder))
    print(f'Build {build_id}, attempt {attempt}, master commit {sha}', flush=True)
    for service, digest in sorted(batch.items()):
        targets = 'K3s, Fedora Compose' + (', OCI' if service in OCI_IMAGE_TAGS else '')
        print(f'{service}  {digest}  [{targets}]', flush=True)
    if check:
        print('Preview only. Deployment verifies registry availability before submitting the PR workflow.')
        return
    for service, digest in sorted(batch.items()):
        # Retention may remove an older build before its GitHub artifact expires.
        sp.run(['sudo', 'skopeo', 'inspect', '--raw', '--cert-dir', '/etc/rancher/k3s/registry-certs',
                f'docker://127.0.0.1:30500/finance/{service}@{digest}'], stdout=sp.DEVNULL, check=True)
    dispatch_images('deploy', build_id=build_id, attempt=attempt)
    print('Deployment requested. Follow varavu runs deploy and varavu ci logs sync -f.')


def list_runs(kind):
    print(f'{"RUN ID":<15} {"RESULT":<14} {"COMMIT":<12}  {"CREATED (UTC)":<20}  TITLE')
    rows = output('gh', 'run', 'list', '--repo', REPOSITORY, '--workflow', 'build.yml',
                  '--branch', 'master', '--limit', '100',
                  '--json', 'databaseId,displayTitle,status,conclusion,headSha,createdAt')
    prefix = 'Deploy build ' if kind == 'deploy' else 'Build '
    matches = [row for row in json.loads(rows) if row['displayTitle'].startswith(prefix)]
    if not matches:
        print(f'No {kind} runs in the last 100 master image runs.')
    for row in matches[:15]:
        result = row['conclusion'] or row['status']
        print(f"{row['databaseId']:<15} {result:<14} {row['headSha'][:12]}  "
              f"{row['createdAt']:<20}  {row['displayTitle']}")


def ci_command(action):
    require(os.geteuid() != 0, 'Run varavu ci as your GitHub and SSH user.')
    call(str(repo_root()/'scripts/ci/activate-ci.sh'), action)


def refresh_ci_snapshot():
    # Leaving K3s with CI stopped is the only moment the cluster's CI config,
    # certificates and registry path can be staged for a later varavu ci start.
    try:
        ci_command('prepare')
    except (sp.CalledProcessError, OSError):
        print('CI refresh failed. Checking the previous snapshot.', file=sys.stderr)
        try:
            ci_command('validate')
        except (OSError, sp.CalledProcessError) as error:
            raise ValueError('No verified CI snapshot. Fix varavu ci prepare before switching.') from error


def release_parser(sub):
    build = sub.add_parser('build', help='Build registry images from master without deploying')
    build.add_argument('service', choices=[*IMAGE_SERVICES, 'all'])
    deploy = sub.add_parser('deploy', help='Promote a successful image build by GitHub run ID')
    deploy.add_argument('build_id', metavar='RUN_ID', help='Numeric ID from varavu runs build')
    deploy.add_argument('--check', action='store_true', help='Preview the artifact without requesting deployment')
    sub.add_parser('runs', help='List GitHub run IDs and results').add_argument('kind', choices=['build','deploy'])
    sub.add_parser('web', help='Build local web assets or publish the existing bundle to Cloudflare').add_argument(
        'action', choices=['build', 'publish'])
    sub.add_parser('modal', help='Publish the separate hosted OCR worker').add_argument('action', choices=['publish'])


def ci_parser(sub):
    ci = sub.add_parser('ci', help='Manage runner infrastructure and sync logs')
    controls = ci.add_subparsers(dest='action', required=True)
    for name, description in (
        ('prepare', 'Stage registry configuration while K3s runs'),
        ('start', 'Start a manual CI session'),
        ('stop', 'End a manual CI session'),
        ('status', 'Show CI and deployment timer status'),
    ):
        controls.add_parser(name, help=description)
    logs = controls.add_parser('logs', help='Show Compose CI or deployment sync logs')
    components = ['registry', 'registry-proxy', 'cargo-proxy', 'buildkitd', 'ci-runner', 'sync']
    logs.add_argument('service', nargs='?', choices=components)
    logs.add_argument('-n', '--lines', type=int, default=60)
    logs.add_argument('-f', '--follow', action='store_true')


def release(args):
    cmd = args.command
    require(os.geteuid() != 0, 'Run this command as your regular developer account.')
    if cmd == 'runs':
        return list_runs(args.kind)
    with operator_lock():
        if cmd == 'build':
            return build_images(args.service)
        if cmd == 'deploy':
            return deploy_images(args.build_id, args.check)
        root = repo_root()
        if cmd == 'modal':
            return call('uvx', 'modal', 'deploy', str(root/'ocr-service/modal_app.py'))
        if args.action == 'build':
            return call('bash', str(root/'frontend/build-pages.sh'))
        require((root/'frontend/dist/index.html').is_file(), 'Run varavu web build before publishing.')
        return call('npx', 'wrangler', 'deploy', '--config', str(root/'wrangler.jsonc'))


def ci(args):
    if args.action == 'logs':
        require(0 < args.lines <= 10000, 'Choose 1 to 10000 lines.')
        if args.service == 'sync':
            return call('sudo', 'journalctl', '--no-pager', '-u', 'varavu-promote.service',
                        '-n', str(args.lines), *(['-f'] if args.follow else []))
        return call('sudo', 'docker', 'compose', '-p', 'varavu-ci', '--env-file', '/etc/varavu-ci/images.env',
                    '-f', str(repo_root()/'k8s/ci/compose.yml'), 'logs', '--tail', str(args.lines),
                    *(['-f'] if args.follow else []), *([args.service] if args.service else []))
    if args.action == 'status':
        return ci_command(args.action)
    with operator_lock():
        return ci_command(args.action)


def main():
    parser = argparse.ArgumentParser(prog='varavu', description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for cmd, help_text in [('status','Show runtime and timer states'), ('doctor','Check live storage, images and routes'),
                           ('parity','Compare deployment files in this checkout'),
                           ('ps','List running Varavu pods or containers'),
                           ('backups','List available PostgreSQL dumps and offline full archives'),
                           ('urls','Show public and local Varavu endpoints'),
                           ('stop','Stop the active stack, including the whole node on K3s')]:
        sub.add_parser(cmd, help=help_text)
    diag = sub.add_parser('debug', help='Read-only checks, live refresh or JSON output')
    diag.add_argument('scope', nargs='?', choices=['all', 'host', 'ci', 'compose', 'k3s', 'oci'], default='all')
    diag.add_argument('--watch', type=int, nargs='?', const=5, metavar='SECONDS')
    diag.add_argument('--json', action='store_true')
    sub.add_parser('install', help='Install this CLI and move existing CI to manual control')
    viewer = sub.add_parser('portainer', help='Control the shared local Docker viewer')
    viewer.add_argument('action', choices=['start', 'stop', 'status'])
    release_parser(sub)
    ci_parser(sub)
    st = sub.add_parser('stats', help='Show Varavu workload and platform usage (excludes host OS)')
    st.add_argument('-s', '--sort', choices=['name', 'cpu', 'mem'], default='name',
                    help='Sort workloads by name, cpu (desc), or mem (desc)')
    sw = sub.add_parser('switch', help='Switch active runtime between k3s, compose, and oci')
    sw.add_argument('target', choices=['k3s', 'compose', 'oci'])
    sw.add_argument('--data-from', choices=['fedora', 'oci'], help='Explicit source when both platforms are stopped')
    sw.add_argument('--check', action='store_true', help='Preview the switch without changing services or data')
    sw.add_argument('--host', default=os.getenv('OCI_DEV_HOST'),
                    help='OCI VM address override (default: varavu-oci SSH alias or OCI_DEV_HOST)')
    sw.add_argument('--skip-data', action='store_true',
                    help='Skip PostgreSQL + MinIO sync when switching between Fedora and OCI')
    sw.add_argument('--skip-images', action='store_true',
                    help='Skip pushing latest K3s images when switching to OCI')
    sub.add_parser('boot', help='Set which runtime auto-starts on boot (or off)').add_argument('target', choices=['compose','k3s','off'])
    sub.add_parser('update', help='Install managed files from this checkout').add_argument('--check', action='store_true')
    sub.add_parser('backup', help='Dump PostgreSQL, or archive stopped shared data').add_argument('--full', action='store_true')
    rec = sub.add_parser('restore', help='Extract and verify a trusted full archive offline')
    rec.add_argument('archive', type=Path)
    rec.add_argument('--activate', action='store_true', help='Exchange live and restored data, retaining the old copy')
    lg = sub.add_parser('logs', help='Recent or live stack/service logs')
    lg.add_argument('service', nargs='?')
    lg.add_argument('-n', '--lines', type=int, default=60, help='Number of trailing log lines (default: 60)')
    lg.add_argument('-f', '--follow', action='store_true', help='Stream new log lines live')
    sub.add_parser('restart', help='Restart a Compose service').add_argument('service')
    oci_parser(sub)
    grafana_parser(sub)
    args = parser.parse_args()
    cmd = args.command
    if cmd == 'debug':
        return debug(args)
    if cmd == 'install':
        with operator_lock():
            return install_cli()
    if cmd == 'portainer':
        return call('sudo', str(PORTAINER),
                    'pause' if args.action == 'stop' else args.action)
    if cmd in ('build', 'deploy', 'runs', 'web', 'modal'):
        return release(args)
    if cmd == 'ci':
        return ci(args)
    if cmd == 'oci':
        if args.action in ('start', 'stop', 'restart'):
            with operator_lock():
                return oci(args)
        return oci(args)
    if cmd == 'grafana':
        return grafana(args)
    if cmd == 'urls':
        show_urls()
        return
    if cmd == 'switch':
        with (nullcontext() if args.check or os.geteuid() == 0 else operator_lock()):
            return switch_runtime(args.target, host=args.host, skip_data=args.skip_data,
                                  skip_images=args.skip_images, check=args.check, offline_source=args.data_from)
    if cmd == 'status':
        call('systemctl', 'show', '-p', 'Id,ActiveState,UnitFileState', 'k3s', 'varavu')
        call('systemctl', 'list-timers', '--all', '--no-pager', 'varavu-*')
        if os.geteuid() != 0:
            try:
                ssh = oci_ssh(os.getenv('OCI_DEV_HOST'))
                data = oci_data_ssh(ssh)
                oci_summary(ssh, OCI_PROJECT, oci_app_services(ssh, data))
                if data != ssh:
                    oci_summary(data, OCI_DATA_PROJECT, OCI_DATA_SERVICES)
            except (ValueError, OSError, sp.CalledProcessError) as exc:
                print(f'OCI (varavu-oci): unreachable ({exc})')
        return
    if cmd in ('parity','update'):
        source = Path(__file__).resolve()
        root = source.parents[1] if source.parent.name == 'scripts' else Path.cwd()
        require((root/'scripts/varavu').is_file(), 'Run from the trusted repository root.')
        runpy.run_path(str(root/'scripts/runtime_spec.py'))['parity'](root)
        if cmd == 'parity':
            return
    if cmd in ('stop', 'doctor', 'ps', 'logs', 'stats', 'restart', 'backups') and os.geteuid() != 0:
        return call('sudo', str(Path(__file__).resolve()), *sys.argv[1:])
    require(os.geteuid() == 0, 'Run this command with sudo.')
    os.umask(0o077)
    os.environ.update(HOME='/root', KUBECONFIG='/etc/rancher/k3s/k3s.yaml',
                      PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin')
    for key in ('DOCKER_HOST','DOCKER_CONTEXT','COMPOSE_FILE','COMPOSE_PROJECT_NAME','TAR_OPTIONS'):
        os.environ.pop(key, None)
    require(APP.is_dir() and not APP.is_symlink() and APP.stat().st_uid == 0 and not APP.stat().st_mode & 0o022,
            'Expected a private, root-owned Compose installation.')
    require(RUNTIME.is_file(), 'No migrated installation found. See scripts/shared-runtime.md')
    if cmd == 'update':
        with lock('switch'), lock('migration'):
            upgrade(managed(root), args.check)
        return
    if cmd == 'stop':
        require(platform() != 'k3s' or not ci_active(), 'Run varavu ci stop first.')
        call(RUNTIME, 'offline')
        return
    if cmd == 'boot':
        with lock('switch'):
            boot_mode(args.target)
        return
    inventory = runpy.run_path(str(APP/'scripts/runtime_spec.py'))
    if cmd == 'doctor':
        doctor(inventory['SPEC'])
    elif cmd == 'restore':
        with lock('switch'), lock('migration'):
            restore(args.archive.resolve(), inventory['STORAGE'], args.activate)
    elif cmd == 'backup':
        if args.full:
            BACKUPS.mkdir(mode=0o700, exist_ok=True)
            os.environ['BACKUP_DIR'] = str(BACKUPS)
            call(RUNTIME, 'backup')
        else:
            active = platform()
            require(active != 'offline', 'Use backup --full when offline.')
            call(APP/'k8s/host/backup-postgres.sh', '--'+active)
    elif cmd == 'stats':
        stats(args.sort)
    elif cmd == 'ps':
        active = platform()
        require(active != 'offline', 'Both runtimes are stopped.')
        if active == 'k3s':
            call(*KUBE, 'get', 'pods', '-o', 'wide')
        else:
            call('docker', 'ps', '-a', '--filter', 'label=com.docker.compose.project=varavu',
                 '--format', 'table {{.Names}}\t{{.Status}}\t{{.Image}}')
    elif cmd == 'backups':
        show_backups()
    else:
        active = platform()
        if not args.service:
            jcmd = ['journalctl', '--no-pager', '-n', str(args.lines), '-u', 'k3s' if active == 'k3s' else 'varavu']
            if args.follow:
                jcmd.append('-f')
            call(*jcmd)
            return
        require(args.service in inventory['SERVICES'], 'Unknown Varavu service')
        if active == 'k3s':
            require(cmd == 'logs', 'Restart is available on Compose only.')
            kcmd = [*KUBE, 'logs', '-l', 'app='+args.service, '--all-containers', f'--tail={args.lines}']
            if args.follow:
                kcmd.append('-f')
            call(*kcmd)
        else:
            require(active == 'compose', 'Compose is stopped')
            ids = output('docker','ps','-aq','--filter','label=com.docker.compose.project=varavu',
                         '--filter','label=com.docker.compose.service='+args.service).split()
            require(len(ids) == 1, 'Expected one container for this service')
            if cmd == 'logs':
                dcmd = ['docker', 'logs', '--tail', str(args.lines)]
                if args.follow:
                    dcmd.append('-f')
                call(*dcmd, ids[0])
            else:
                call('docker','restart','--timeout','90',ids[0])
