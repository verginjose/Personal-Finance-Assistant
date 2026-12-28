"""Sample only Varavu's Compose services. Do not expose Docker's socket over HTTP."""
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import time

SERVICES = runpy.run_path(str(Path(__file__).with_name('runtime_spec.py')))['SERVICES']
ROOT = Path('/sys/fs/cgroup/system.slice')
OUT = Path('/run/varavu-laptop-metrics')


def sample(rows, root=ROOT):
    seen = {}
    for line in rows.splitlines():
        name, cid, state, health, restarts = line.split()
        if name not in SERVICES or not re.fullmatch('[a-f0-9]{64}', cid):
            continue
        path = root / f'docker-{cid}.scope'
        seen[name] = int(state == 'running' and health in ('healthy', 'none'))
        yield f'varavu_container_restarts_total{{service="{name}"}} {int(restarts)}'
        if state != 'running':
            continue
        try:
            cpu = dict(l.split() for l in (path/'cpu.stat').read_text().splitlines())
            mem = dict(l.split() for l in (path/'memory.stat').read_text().splitlines())
            used = int((path/'memory.current').read_text()) - int(mem['inactive_file'])
            limit = (path/'memory.max').read_text().strip()
        except FileNotFoundError:
            if not path.exists():
                continue
            raise
        yield f'varavu_container_cpu_seconds_total{{service="{name}"}} {int(cpu["usage_usec"])/1e6}'
        yield f'varavu_container_memory_bytes{{service="{name}"}} {max(0,used)}'
        if limit.isdecimal():
            yield f'varavu_container_limit_bytes{{service="{name}"}} {limit}'
    for name in SERVICES:
        yield f'varavu_container_up{{service="{name}"}} {seen.get(name,0)}'
    yield f'varavu_container_sample_seconds {int(time.time())}'


def cluster_test_samples(created, state, timer, service):
    labels = '{namespace="pfa",cronjob="cluster-test"}'
    yield f'kube_cronjob_created{labels} {int(created)}'
    yield f'kube_cronjob_status_active{labels} {int(service in ("activating", "active"))}'
    yield f'kube_cronjob_spec_suspend{labels} {int(timer != "active")}'
    for name, field in (("scheduled", "last_schedule_time"), ("success", "last_successful_time")):
        try:
            stamp = (state / name).stat().st_mtime
        except FileNotFoundError:
            continue
        # A previous Compose session must not pass this session's first test.
        if stamp >= created:
            yield f'kube_cronjob_status_{field}{labels} {int(stamp)}'


def cluster_test():
    if not Path('/etc/systemd/system/varavu-cluster-test.timer').exists():
        return
    try:
        timer, service = subprocess.check_output(
            ['systemctl', 'show', '-p', 'ActiveState', '--value',
             'varavu-cluster-test.timer', 'varavu-cluster-test.service'],
            text=True, timeout=5).split()
        yield from cluster_test_samples(Path('/run/varavu/live.json').stat().st_mtime,
                                        Path('/var/lib/varavu-cluster-test'), timer, service)
    except (OSError, ValueError, subprocess.SubprocessError):
        # Keep unrelated container samples available if systemd is unreachable.
        print('Cluster Test status unavailable', file=sys.stderr)


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True, timeout=10)


def inspect_rows():
    ids = docker('ps','-aq','--filter','label=com.docker.compose.project=varavu').split()
    fmt = ('{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{.State.Status}} '
           '{{with index .State "Health"}}{{.Status}}{{else}}none{{end}} {{.RestartCount}}')
    return docker('inspect','--type=container','--format',fmt,*ids) if ids else ''


if __name__ == '__main__':
    output = '\n'.join([*sample(inspect_rows()), *cluster_test()]) + '\n'
    with tempfile.NamedTemporaryFile(dir=OUT, delete=False, mode='w') as f:
        f.write(output)
        os.fchmod(f.fileno(), 0o644)
    os.replace(f.name, OUT/'compose.prom')
