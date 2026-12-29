"""Publish OCI data VM container and disk metrics for node_exporter textfile collector."""
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import socket
import urllib.parse

ROOT = Path(__file__).resolve().parent
SERVICES = ('postgres-primary', 'minio')


def docker_get(path, **params):
    connection = http.client.HTTPConnection('localhost', timeout=12)
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(12)
        sock.connect('/var/run/docker.sock')
        connection.sock = sock
        query = '?' + urllib.parse.urlencode(params) if params else ''
        connection.request('GET', path + query)
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f'Docker returned {response.status}')
        return response.read(4 * 1024 * 1024)


def entries():
    for item in json.loads(docker_get('/containers/json', all='1')):
        names = [n.lstrip('/') for n in item.get('Names', [])]
        service = item.get('Labels', {}).get('com.docker.compose.service')
        name = service if service in SERVICES else next((n for n in names if n in SERVICES), None)
        cid = item.get('Id', '')
        if name and re.fullmatch('[a-f0-9]{64}', cid):
            yield name, cid, item['State'], item['Status']


def main():
    metrics = runpy.run_path(str(ROOT / 'container-metrics.py'))
    containers = []
    for name, cid, state, status in entries():
        health = 'unhealthy' if 'unhealthy' in status or 'health: starting' in status else 'none'
        containers.append(f'{name} {cid} {state} {health} 0')
    rows = [
        line for line in metrics['sample']('\n'.join(containers))
        if 'restarts_total' not in line
        and (
            not line.startswith('varavu_container_up{')
            or any(f'service="{svc}"' in line for svc in SERVICES)
        )
    ]
    disk = os.statvfs('/')
    rows.append(f'varavu_disk_available_bytes {disk.f_bavail * disk.f_frsize}')
    target = Path('/var/lib/varavu-data-metrics/host.prom')
    tmp = target.with_suffix('.tmp')
    tmp.write_text('\n'.join(rows) + '\n')
    tmp.chmod(0o644)
    tmp.replace(target)


if __name__ == '__main__':
    main()
