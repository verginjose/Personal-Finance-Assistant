"""Forward a bounded window of Varavu Docker logs to Grafana Cloud Loki."""
import base64
import collections
import datetime
import getpass
import gzip
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlsplit

SERVICES = set(('auth-service command-service query-service ocr-service frontend edge-router '
                'postgres-primary postgres-replica rabbitmq redis minio cloudflared prometheus '
                'postgres-exporter laptop-metrics').split())
WINDOW = 300
LIMIT = 200
LEVEL = re.compile(r'\b(TRACE|DEBUG|INFO|WARN(?:ING)?|ERR(?:OR)?|CRITICAL|FATAL|PANIC)\b', re.I)
PRIVATE = re.compile(r'(?i)\b(?:password|passwd|secret|authorization|cookie|[\w-]*token|api[_-]?key|ticket|bearer|private.key|session[_-]?id|account.number|receipt|request.body|response.body|statement|parameters|otp)\b|://[^/\s]+@')
STAMP = re.compile(r'^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{1,9})Z (.*)$')


def parse(line):
    match = STAMP.match(line)
    if not match:
        return None
    seconds, nanos, msg = match.groups()
    ts = int(datetime.datetime.fromisoformat(seconds+'+00:00').timestamp())*10**9 + int(nanos.ljust(9,'0'))
    msg = re.sub(r'\x1b\[[0-9;]*m', '', msg)
    level = None
    if msg.startswith('{'):
        try:
            data = json.loads(msg)
        except ValueError:
            return None
        if not isinstance(data,dict):
            return None
        fields = data.get('fields')
        level = data.get('level')
        msg = data.get('message') or (fields.get('message') if isinstance(fields,dict) else None)
    if not isinstance(msg,str) or not msg.strip():
        return None
    found = LEVEL.search(msg)
    if not isinstance(level,str) or not LEVEL.fullmatch(level):
        level = found[0] if found else 'INFO'
    level = level.upper()
    level = {'ERR':'ERROR','CRITICAL':'ERROR','PANIC':'ERROR','FATAL':'ERROR','WARNING':'WARN'}.get(level,level)
    if level in ('TRACE','DEBUG'):
        return None
    if level == 'INFO' and re.search(r'/(?:metrics|actuator/|health\b|api/[^ ]*/health\b)',msg):
        return None
    if PRIVATE.search(msg):
        msg = '[sensitive message omitted]'
    msg = re.sub(r'\?[^\s"]+', '?[redacted]', msg)
    msg = re.sub(r'[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}', '[email]', msg)
    msg = re.sub(r'\b(?:\d{1,3}\.){3}\d{1,3}\b|\b\d{9,}\b|[a-zA-Z0-9_-]{32,}', '[redacted]', msg)
    return ts,level,msg[:2048]


def post(cfg, streams):
    url = urlsplit(cfg['url'])
    if (url.scheme != 'https' or not re.fullmatch(r'logs-[a-z0-9-]+\.grafana\.net', url.netloc)
            or url.path not in ('','/','/loki/api/v1/push') or url.query or url.fragment
            or not cfg['user'].isdecimal() or not cfg['token']):
        raise SystemExit('Expected public Grafana Cloud Logs HTTPS URL, numeric instance ID and logs:write token')
    auth = base64.b64encode((cfg['user']+':'+cfg['token']).encode()).decode()
    payload = {'streams':[{'stream':{'runtime':'compose','service':name,'level':level},
                           'values':sorted(values)} for (name,level),values in streams.items()]}
    conn = http.client.HTTPSConnection(url.hostname,timeout=12)
    try:
        conn.request('POST','/loki/api/v1/push',gzip.compress(json.dumps(payload).encode(),compresslevel=1),
                     {'Authorization':'Basic '+auth, 'Content-Type':'application/json','Content-Encoding':'gzip'})
        status = conn.getresponse().status
        if status != 204:
            raise SystemExit(f'Loki rejected batch (HTTP {status}). Check logs:write credentials and limits.')
    finally:
        conn.close()


def configure():
    cfg = dict(url=input('Grafana Cloud Logs push URL: ').strip(),
               user=input('Logs instance ID: ').strip(),token=getpass.getpass('Logs write token: ').strip())
    post(cfg,{('varavu-forwarder','INFO'):[[str(time.time_ns()),'Compose Loki setup check']]})
    dest = Path('/etc/varavu/compose-loki.cred')
    tmp = dest.with_suffix('.new')
    subprocess.run(['systemd-creds','encrypt','--with-key=host','--name=compose-loki','-',str(tmp)],
                   input=json.dumps(cfg).encode(),check=True)
    tmp.replace(dest)


def docker(*args):
    return subprocess.check_output(['docker',*args],text=True,errors='replace',timeout=8,
                                   stderr=subprocess.STDOUT)


def send():
    cfg = json.loads((Path(os.environ['CREDENTIALS_DIRECTORY'])/'compose-loki').read_text())
    cursor = Path(os.environ['STATE_DIRECTORY'])/'cursor'
    end = int(time.time())-2
    first = not cursor.exists()
    if first:
        cursor.write_text(str(end-30))
    start = max(end-WINDOW,int(cursor.read_text()))
    if start >= end:
        return
    ids = docker('ps','-aq','--no-trunc','--filter','label=com.docker.compose.project=varavu',
                 '--format','{{.ID}} {{.Label "com.docker.compose.service"}}')
    streams = collections.defaultdict(list)
    for row in ids.splitlines():
        cid, _, name = row.partition(' ')
        if name not in SERVICES or not re.fullmatch('[a-f0-9]{64}',cid):
            continue
        lines = docker('logs','--timestamps','--since',str(start),'--until',str(end),
                       '--tail',str(LIMIT),cid).splitlines()
        if len(lines)>=LIMIT:
            print(f'{name} reached the log window limit',file=sys.stderr)
        for line in lines:
            entry = parse(line)
            if entry and start*10**9 <= entry[0] < end*10**9:
                ts,level,message = entry
                streams[name,level].append([str(ts),message])
    if first or start//300 != end//300:
        streams['varavu-forwarder','INFO'].append([str(end*10**9),'Compose log collector heartbeat'])
    if streams:
        post(cfg,streams)
    tmp = cursor.with_suffix('.new')
    tmp.write_text(str(end))
    tmp.replace(cursor)


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1:] == ['configure']:
        configure()
    elif sys.argv[1:] == ['send']:
        send()
    else:
        raise SystemExit('Expected configure or send')
