"""Read Compose status and bounded logs via Docker's local Unix socket."""
import http.client
import json
from pathlib import Path
import re
import runpy
import socket
import struct
import time
import urllib.parse

ROOT = Path(__file__).resolve().parent
SERVICES = runpy.run_path(str(ROOT / 'runtime_spec.py'))['SERVICES']


def get(path, **params):
    connection = http.client.HTTPConnection('localhost', timeout=12)
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(12)
        sock.connect('/var/run/docker.sock')
        connection.sock = sock
        connection.request('GET', path+'?'+urllib.parse.urlencode(params))
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f'Docker returned {response.status}')
        return response.read(4 * 1024 * 1024)


def entries():
    filters = json.dumps({'label': ['com.docker.compose.project=varavu']})
    for item in json.loads(get('/containers/json', filters=filters)):
        name = item['Labels'].get('com.docker.compose.service')
        cid = item['Id']
        if name in SERVICES and re.fullmatch('[a-f0-9]{64}', cid):
            yield name, cid, item['State'], item['Status']


def frames(data):
    offset = 0
    while len(data) >= offset+8:
        length = struct.unpack_from('>I', data, offset+4)[0]
        offset += 8
        if offset+length > len(data):
            return
        yield data[offset:offset+length].decode(errors='replace').rstrip()
        offset += length


if __name__ == '__main__':
    import collections
    import os
    loki = runpy.run_path(str(ROOT / 'compose-loki.py'))
    cfg = json.loads((Path(os.environ['CREDENTIALS_DIRECTORY'])/'compose-loki').read_text())
    cursor = Path('/var/lib/varavu-oci-logs/cursor')
    end = int(time.time()) - 2
    start = max(end-300, int(cursor.read_text()) if cursor.exists() else end-30)
    streams = collections.defaultdict(list)
    for name, cid, _, _ in entries():
        data = get(f'/containers/{cid}/logs', stdout=1, stderr=1, timestamps=1,
                   since=start, until=end, tail=200)
        for line in frames(data):
            entry = loki['parse'](line)
            if entry and start*10**9 <= entry[0] < end*10**9:
                ts, level, message = entry
                streams[name, level].append([str(ts), message])
    if not cursor.exists() or start//300 != end//300:
        streams['oci-forwarder', 'INFO'].append([str(end*10**9), 'OCI log collector heartbeat'])
    if streams:
        loki['post'](cfg, streams)
    cursor.write_text(str(end))
