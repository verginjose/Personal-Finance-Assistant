#!/usr/bin/env python3
"""Hand off the single local registry between K3s and a dedicated Compose project."""
import argparse
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

import yaml

ROOT = Path(__file__).resolve().parents[2]
CI = ROOT / 'k8s/ci'
STATE = Path('/etc/varavu-ci')
RUN = Path('/run/varavu-ci')
OWNER = RUN / 'registry-in-use'
GUARD = Path('/etc/systemd/system/k3s.service.d/varavu-ci.conf')
COMPOSE = ['docker', 'compose', '-p', 'varavu-ci', '--env-file', str(STATE/'images.env'),
           '-f', str(CI/'compose.yml')]


def output(*cmd):
    return subprocess.check_output(cmd, text=True).strip()


def kube(namespace, kind, name):
    return json.loads(output('kubectl', '--kubeconfig=/etc/rancher/k3s/k3s.yaml',
                             '-n', namespace, 'get', kind, name, '-o', 'json'))


def registry_path(claim, volume):
    # Fail closed on a new, empty or unrelated local-path volume.
    spec = volume['spec']
    ref = spec['claimRef']
    path = Path(spec.get('local', spec.get('hostPath', {})).get('path', ''))
    if (claim['status']['phase'] != 'Bound' or claim['spec']['volumeName'] != volume['metadata']['name']
            or ref['namespace'] != 'pfa' or ref['name'] != 'registry-data'
            or ref['uid'] != claim['metadata']['uid']
            or path.parent != Path('/var/lib/rancher/k3s/storage')
            or not re.fullmatch(r'pvc-[0-9a-f-]+_pfa_registry-data', path.name)):
        raise ValueError('Expected the bound local registry-data PVC')
    return path


def store(path, contents, gid):
    # The root-only parent protects the host copy. The mounted leaf must be
    # searchable by its non-root container group, including under umask 077.
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.parent != STATE:
        os.chown(path.parent, 0, gid)
        path.parent.chmod(0o750)
    path.unlink(missing_ok=True)
    path.write_bytes(contents)
    os.chown(path, 0, gid)
    path.chmod(0o440)


def ensure_buildkit_dns(path):
    # BuildKit strips loopback nameservers (Docker's 127.0.0.11) from RUN
    # container resolv.conf and falls back to public DNS, breaking internal
    # Compose aliases like cargo-proxy.pfa.svc.cluster.local.
    if not path.is_file():
        return
    text = path.read_text()
    if '[dns]' not in text:
        store(path, (text.rstrip() + '\n\n[dns]\n  nameservers = ["127.0.0.11"]\n').encode(), 1000)


def prepare(validate=False):
    STATE.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=STATE) as tmp:
        stage = Path(tmp)
        render_snapshot(stage, validate)
        if validate:
            for expected in stage.rglob('*'):
                if expected.is_file():
                    current = STATE/expected.relative_to(stage)
                    if current.read_bytes() != expected.read_bytes():
                        raise ValueError(f'Stale CI snapshot file: {current}')
            verify_guard()
            print('Previous CI snapshot verified.')
            return
        GUARD.parent.mkdir(parents=True, exist_ok=True)
        GUARD.write_text(f'[Service]\nExecStartPre=/usr/bin/test ! -e {OWNER}\n')
        subprocess.run(['systemctl', 'daemon-reload'], check=True)
        verify_guard()
        # Publish the inventory last. Leave promotion state and master.git alone.
        inventory = STATE/'images.env'
        inventory.unlink(missing_ok=True)
        for directory in stage.iterdir():
            if directory.name != 'images.env':
                target = STATE/directory.name
                if target.exists():
                    shutil.rmtree(target)
                directory.rename(target)
        (stage/'images.env').rename(inventory)
    print('CI prepared. Stop K3s through the runtime CLI before starting Compose CI.')


def render_snapshot(stage, validate):
    if OWNER.exists():
        raise SystemExit('Stop Compose CI before preparing the registry')
    subprocess.run(['systemctl', 'is-active', '--quiet', 'k3s'], check=True)
    claim = kube('pfa', 'pvc', 'registry-data')
    path = registry_path(claim, kube('pfa', 'pv', claim['spec']['volumeName']))
    if path.is_symlink() or not (path/'docker/registry/v2/repositories').is_dir():
        raise SystemExit('Missing registry repositories. Check the claim and its contents.')
    images = {'REGISTRY_DATA': str(path)}
    # Keep the existing CA split, allowlist, cache GC policies and pinned images.
    # Only the mounted leaf credentials are copied. Never export a CA signing
    # key, runner App key, service account token or kubeconfig.
    for name, image_key, gid in [('registry', 'REGISTRY_IMAGE', 1000),
                                 ('registry-proxy', 'NGINX_IMAGE', 101),
                                 ('cargo-proxy', 'NGINX_IMAGE', 101),
                                 ('runner', 'RUNNER_IMAGE', 121),
                                 ('buildkit', 'BUILDKIT_IMAGE', 1000)]:
        source = ROOT/'k8s/system' if name == 'buildkit' else CI
        resources = [x for x in yaml.safe_load_all((source/f'{name}.yaml').read_text()) if x]
        deployment = next(x for x in resources if x['kind'] == 'Deployment')
        directory = stage/deployment['metadata']['name']
        spec = deployment['spec']['template']['spec']
        container = spec['containers'][0]
        image = container['image']
        if not re.fullmatch(r'[\w./:-]+@sha256:[0-9a-f]{64}', image):
            raise ValueError(f'Unpinned CI image: {name}')
        if image_key == 'NGINX_IMAGE':
            # Bootstrap the proxy before the registry moves to Docker.
            local = 'varavu-ci-nginx:' + image.split('sha256:')[1]
            if image_key in images and images[image_key] != local:
                raise ValueError('Proxies must share the pinned Nginx digest')
            if image_key not in images and not validate:
                # containers/image accepts a digest or a tag, never both.
                source_ref = re.sub(r':[^/:@]+@', '@', image)
                subprocess.run(['skopeo', 'copy', '--src-cert-dir', '/etc/rancher/k3s/registry-certs',
                                'docker://'+source_ref, 'docker-daemon:'+local], check=True)
            image = local
        images[image_key] = image
        if name == 'runner':
            images['REPO_URL'] = next(e['value'] for e in container['env'] if e['name'] == 'REPO_URL')
        for cm in (x for x in resources if x['kind'] == 'ConfigMap'):
            for filename, config in cm['data'].items():
                config = config.replace('kube-dns.kube-system.svc.cluster.local', '127.0.0.11')
                folder = directory/'config' if name == 'registry' else directory
                store(folder/filename, config.encode(), gid)
        for vol in spec['volumes']:
            if 'secret' not in vol:
                continue
            secret = vol['secret']['secretName']
            if not secret.startswith('ci-tls-'):
                raise ValueError(f'Unexpected credential volume: {secret}')
            data = kube(deployment['metadata']['namespace'], 'secret', secret)['data']
            if not data or not all(data.values()):
                raise ValueError(f'Empty CI credentials: {secret}')
            for key, value in data.items():
                if Path(key).name != key or key in ('.', '..'):
                    raise ValueError('Invalid credential filename')
                store(directory/vol['name']/key, base64.b64decode(value, validate=True), gid)
    store(stage/'buildkitd/seccomp.json', (ROOT/'k8s/system/seccomp/buildkitd.json').read_bytes(), 0)
    ensure_buildkit_dns(stage/'buildkitd/buildkitd.toml')
    store(stage/'images.env', ''.join(f'{k}={v}\n' for k, v in images.items()).encode(), 0)
    for cert in stage.rglob('*'):
        if cert.suffix in ('.crt', '.cert'):
            subprocess.run(['openssl', 'x509', '-in', str(cert), '-noout', '-checkend', '0'], check=True,
                           stdout=subprocess.DEVNULL)
    subprocess.run(['docker', 'image', 'inspect', images['NGINX_IMAGE']], check=True,
                   stdout=subprocess.DEVNULL)
    compose = COMPOSE.copy()
    compose[compose.index('--env-file') + 1] = str(stage/'images.env')
    subprocess.run([*compose, 'config', '-q'], check=True)


def verify_guard():
    if str(OWNER) not in output('systemctl', 'show', '-p', 'ExecStartPre', 'k3s.service'):
        raise SystemExit('Prepare the K3s service guard first')


def up():
    verify_guard()
    path = next(line.split('=', 1)[1] for line in (STATE/'images.env').read_text().splitlines()
                if line.startswith('REGISTRY_DATA='))
    if Path(path).is_symlink() or not (Path(path)/'docker/registry/v2/repositories').is_dir():
        raise SystemExit('Shared registry is missing or empty. Check the registry PVC.')
    token = sys.stdin.buffer.readline(256).strip()
    if not re.fullmatch(rb'[A-Za-z0-9_-]{10,250}', token):
        raise SystemExit('Pipe a short-lived runner registration token to up')
    # Claim ownership before inspecting K3s so a concurrent start cannot race the check.
    OWNER.touch(exist_ok=False)
    try:
        if (output('systemctl', 'show', '-p', 'ActiveState', '--value', 'k3s.service') != 'inactive'
                or subprocess.run(['pgrep', '-f', r'containerd-shim[^ ]* .*namespace k8s\.io\b'],
                                  stdout=subprocess.DEVNULL).returncode != 1):
            raise SystemExit('K3s or its containers are still running')
    except BaseException:
        OWNER.unlink()
        raise
    registration = RUN/'registration/token'
    try:
        # Docker's Mount API ignores bind.selinux on long-syntax bind mounts,
        # leaving K3s PVC files labeled container_var_lib_t (denied to container_t).
        if (shutil.which('chcon') and shutil.which('selinuxenabled')
                and subprocess.run(['selinuxenabled']).returncode == 0):
            subprocess.run(['chcon', '-R', '-t', 'container_file_t', '-l', 's0', path], check=True)
        ensure_buildkit_dns(STATE/'buildkitd/buildkitd.toml')
        store(registration, token, 121)
        subprocess.run([*COMPOSE, 'up', '-d', '--wait', '--wait-timeout', '120'], check=True)
        subprocess.run(['curl', '-fsS', '--retry', '4', '--retry-connrefused', '--max-time', '10',
                        '--cacert', '/etc/rancher/k3s/registry-certs/ca.crt',
                        '--cert', '/etc/rancher/k3s/registry-certs/client.cert',
                        '--key', '/etc/rancher/k3s/registry-certs/client.key',
                        'https://127.0.0.1:30500/v2/_catalog'], check=True)
    except BaseException:
        # Release the guard only when the registry has actually stopped.
        down()
        raise
    finally:
        registration.unlink(missing_ok=True)


def down():
    subprocess.run([*COMPOSE, 'down', '--timeout', '60'], check=True)
    OWNER.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'validate', 'up', 'down', 'status'])
    args = parser.parse_args()
    if os.geteuid() != 0:
        sys.exit('Run with sudo')
    os.umask(0o077)
    # Shell variables take precedence over --env-file during interpolation.
    for key in list(os.environ):
        if key.startswith(('DOCKER_', 'COMPOSE_')) or key.endswith('_IMAGE') or key in ('REGISTRY_DATA', 'REPO_URL'):
            del os.environ[key]
    os.environ['HOME'] = '/root'
    RUN.mkdir(mode=0o700, exist_ok=True)
    with open('/run/varavu-switch.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action in ('prepare', 'validate'):
            prepare(validate=args.action == 'validate')
        elif args.action == 'up':
            up()
        elif args.action == 'down':
            down()
        else:
            subprocess.run([*COMPOSE, 'ps', '-a'], check=True)
