"""Standalone Fedora builder for the Tailscale-only OCI registry."""
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import yaml

ROOT = Path(__file__).resolve().parents[2]
CI = ROOT/'k8s/ci'
STATE = Path('/etc/varavu-oci-ci')
RUN = Path('/run/varavu-oci-ci')
NAME = 'registry.pfa.svc.cluster.local'
NGINX = 'docker.io/library/nginx@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8'


def address(value):
    ip = ipaddress.ip_address(value)
    if ip not in ipaddress.ip_network('100.64.0.0/10'):
        raise ValueError('Expected a private Tailscale IPv4 address')
    return str(ip)


def resources(name):
    folder = ROOT/'k8s/system' if name == 'buildkit' else CI
    return [r for r in yaml.safe_load_all((folder/f'{name}.yaml').read_text()) if r]


def image(name):
    deployment = next(r for r in resources(name) if r['kind'] == 'Deployment')
    ref = deployment['spec']['template']['spec']['containers'][0]['image']
    if not re.fullmatch(r'[\w./:-]+@sha256:[0-9a-f]{64}', ref):
        raise ValueError(f'Unpinned image for {name}')
    return ref


def project(ip):
    spec = yaml.safe_load((CI/'compose.yml').read_text())
    spec['name'] = 'varavu-oci-ci'
    del spec['x-proxy'], spec['x-restricted']
    services = spec['services']
    del services['registry'], spec['networks']['storage'], spec['networks']['host-pull']
    proxy = services['registry-proxy']
    del proxy['depends_on'], proxy['networks']['storage']
    proxy['extra_hosts'] = {NAME: address(ip)}
    for name in ('init-cache', 'registry-proxy', 'cargo-proxy'):
        services[name]['image'] = NGINX
    builder = services['buildkitd']
    builder['image'] = image('buildkit')
    builder['cpus'] = 2.0
    runner = services['ci-runner']
    runner['image'] = image('runner')
    runner['environment'].update(REPO_URL='https://github.com/verginjose/Personal-Finance-Assistant',
                                 PFA_TARGET_PLATFORM='linux/arm64')
    runner['command'][0] = runner['command'][0].replace('pfa-compose-fedora', 'pfa-oci-fedora').replace('pfa,compose', 'pfa,compose,varavu-oci')
    return json.dumps(spec).replace('/etc/varavu-ci/', str(STATE)+'/').replace('/run/varavu-ci/', str(RUN)+'/')


def store(path, data, gid):
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chown(path.parent, 0, gid)
    path.parent.chmod(0o750)
    path.write_bytes(data)
    os.chown(path, 0, gid)
    path.chmod(0o440)


def prepare(ip):
    config = project(ip)
    certs = ROOT/'.certs'
    for folder, gid, files in [
        ('registry-proxy/tls', 101, {'server.crt':'registry-proxy.crt', 'server.key':'registry-proxy.key'}),
        ('cargo-proxy/tls', 101, {'server.crt':'cargo-proxy.crt', 'server.key':'cargo-proxy.key'}),
        ('registry-proxy/registry-client', 101, {'client.cert':'registry-client.crt','client.key':'registry-client.key','ca.crt':'ca.crt'}),
        ('ci-runner/ci-tls', 121, {'client.cert':'client.crt','client.key':'client.key','ca.crt':'ca.crt'}),
        ('buildkitd/tls', 1000, {'server.crt':'buildkitd.crt','server.key':'buildkitd.key',
                               'client.crt':'client.crt','client.key':'client.key','ca.crt':'ca.crt'}),
    ]:
        for target, source in files.items():
            if source.endswith('.crt'):
                subprocess.run(['openssl','x509','-in',certs/source,'-noout','-checkend','0'],
                               stdout=subprocess.DEVNULL, check=True)
            store(STATE/folder/target, (certs/source).read_bytes(), gid)
    for name in ('registry-proxy','cargo-proxy','buildkit'):
        cm = next(r for r in resources(name) if r['kind'] == 'ConfigMap')
        for filename, data in cm['data'].items():
            data = data.replace('kube-dns.kube-system.svc.cluster.local','127.0.0.11')
            data = data.replace(NAME+':5000',NAME+':30500')
            if name == 'buildkit':
                data += '\n[dns]\n  nameservers = ["127.0.0.11"]\n'
                store(STATE/'buildkitd'/filename, data.encode(), 1000)
            else:
                store(STATE/name/filename, data.encode(), 101)
    store(STATE/'buildkitd/seccomp.json',(ROOT/'k8s/system/seccomp/buildkitd.json').read_bytes(),1000)
    (STATE/'compose.json').write_text(config)


def main(action, *args):
    if os.geteuid() != 0:
        sys.exit('Use scripts/varavu ci')
    os.umask(0o077)
    os.environ.clear()
    os.environ.update(PATH='/usr/sbin:/usr/bin:/sbin:/bin', HOME='/root')
    STATE.mkdir(mode=0o700, exist_ok=True)
    cmd = ['docker','compose','-p','varavu-oci-ci','-f',str(STATE/'compose.json')]
    def compose(*options):
        subprocess.run([*cmd,*options], check=True)
    if action == 'prepare':
        prepare(address(args[0]))
        compose('config','-q')
    elif action == 'start':
        token = sys.stdin.buffer.readline(256).strip()
        if not re.fullmatch(rb'[A-Za-z0-9_-]{10,250}', token):
            sys.exit('Invalid registration token')
        registration = RUN/'registration/token'
        store(registration,token,121)
        try:
            compose('up','-d','--wait','--wait-timeout','120')
        except BaseException:
            subprocess.run([*cmd,'logs','--tail','40'], check=False)
            compose('down')
            raise
        finally:
            registration.unlink(missing_ok=True)
    elif action == 'stop':
        compose('down','--timeout','60')
    elif action == 'status':
        compose('ps','-a')
    elif action == 'logs':
        compose('logs',*args)
    else:
        sys.exit('Unknown action')


if __name__ == '__main__':
    main(*sys.argv[1:])
