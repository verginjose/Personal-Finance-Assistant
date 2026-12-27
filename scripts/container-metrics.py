"""Sample only Varavu's Compose services. Do not expose Docker's socket over HTTP."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

SERVICES = ('auth-service command-service query-service ocr-service edge-router frontend '
            'postgres-primary postgres-replica redis minio rabbitmq prometheus '
            'postgres-exporter cloudflared laptop-metrics').split()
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


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True, timeout=10)


def inspect_rows():
    ids = docker('ps','-aq','--filter','label=com.docker.compose.project=varavu').split()
    fmt = ('{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{.State.Status}} '
           '{{with index .State "Health"}}{{.Status}}{{else}}none{{end}} {{.RestartCount}}')
    return docker('inspect','--type=container','--format',fmt,*ids) if ids else ''


if __name__ == '__main__':
    output = '\n'.join(sample(inspect_rows())) + '\n'
    with tempfile.NamedTemporaryFile(dir=OUT, delete=False, mode='w') as f:
        f.write(output)
        os.fchmod(f.fileno(), 0o644)
    os.replace(f.name, OUT/'compose.prom')
