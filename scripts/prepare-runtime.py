"""Prepare private Compose inputs from the local cluster. Never print secrets."""
import base64
import json
import os
from pathlib import Path
import re
import runpy
import subprocess as sp
import sys
import tempfile
import time
from urllib.parse import quote

etc = Path('/etc/varavu')
runtime = Path('/run/varavu')
apps = runpy.run_path(str(Path(__file__).with_name('runtime_spec.py')))['APPS']


def get(kind, name):
    return json.loads(sp.check_output(['kubectl', '-n', 'pfa', 'get', kind, name, '-o', 'json']))


def secret(name):
    return {k: base64.b64decode(v, validate=True).decode()
            for k, v in get('secret', name)['data'].items()}


def seal(name, value, *, directory=None):
    if not value:
        raise ValueError(f'Empty {name}')
    # Bind the ciphertext to its purpose. Plaintext only crosses stdin.
    label = name.replace('/', '.')
    sp.run(['systemd-creds', 'encrypt', '--with-key=host', '--name=' + label,
            '-', str((directory or etc) / (label + '.cred'))], input=value.encode(), check=True)


def dotenv(values):
    lines = []
    for key, value in values.items():
        if not value or any(c in value for c in "\r\n\x00"):
            raise ValueError(f'Invalid {key}')
        lines.append(key + '=' + json.dumps(value.replace('$', '$$'), ensure_ascii=False))
    return '\n'.join(lines) + '\n'


def app_image(app, *, require_ready=False):
    kind = 'deployment' if app == 'edge-router' else 'rollout'
    obj = get(kind, app)
    if require_ready:
        status = obj.get('status', {})
        replicas = obj['spec'].get('replicas', 1)
        observed = str(status.get('observedGeneration')) == str(obj['metadata']['generation'])
        ready = replicas > 0 and status.get('updatedReplicas') == replicas
        if kind == 'rollout':
            ready = ready and status.get('phase') == 'Healthy' and status.get('stableRS') and (
                status.get('stableRS') == status.get('currentPodHash'))
        else:
            ready = ready and status.get('availableReplicas') == replicas and status.get('replicas') == replicas
        if not observed or not ready:
            raise RuntimeError(f'{app} has not finished deploying. Retry the switch when it is healthy.')
    containers = obj['spec']['template']['spec']['containers']
    image = next(c['image'] for c in containers if c['name'] == app)
    return image_refs(app, image)


def image_refs(app, image):
    if not re.fullmatch(r'127\.0\.0\.1:30500/finance/' + app + r':[\w.-]+@sha256:[a-f0-9]{64}', image):
        raise ValueError(f'Unexpected image for {app}')
    repo, digest = image.split('@')
    return repo.rsplit(':', 1)[0] + '@' + digest, 'varavu/' + app + ':' + digest.split(':')[1]


def copy_image(source, local):
    # The registry goes offline with K3s. Copy by digest into the host Docker daemon.
    sp.run(['skopeo', 'copy', '--src-cert-dir', '/etc/rancher/k3s/registry-certs',
            'docker://' + source, 'docker-daemon:' + local], check=True)


DEPLOY_WAIT_SECONDS = 300
DEPLOY_POLL_SECONDS = 5


def deployed_images():
    return {app: app_image(app, require_ready=True) for app in apps}


def wait_for_deployed_images(wait_seconds=None):
    if wait_seconds is None:
        wait_seconds = DEPLOY_WAIT_SECONDS
    deadline = time.monotonic() + wait_seconds
    last_notice = None
    while True:
        try:
            return deployed_images()
        except RuntimeError as error:
            if time.monotonic() >= deadline:
                raise
            notice = str(error)
            if notice != last_notice:
                print(f'Waiting: {notice}', flush=True)
                last_notice = notice
            time.sleep(min(DEPLOY_POLL_SECONDS, max(0.0, deadline - time.monotonic())))


def refresh_images():
    if os.environ.get('RUNTIME_DIRECTORY') != str(runtime):
        raise RuntimeError('Image refresh requires the systemd runtime directory')
    live = runtime / 'live.json'
    config = json.loads(live.read_text())
    services = config['services']
    images = wait_for_deployed_images()
    for stale in [name for name in services if name not in images]:
        services.pop(stale)
    for app, (source, local) in images.items():
        service = services[app]
        if service['image'] != local or sp.run(
                ['docker', 'image', 'inspect', local], stdout=sp.DEVNULL, stderr=sp.DEVNULL).returncode:
            print(f'Syncing {app} to {local}', flush=True)
            copy_image(source, local)
        service.update(image=local, pull_policy='never')

    # Only edit the transient copy decrypted by runtime.sh. A failed refresh
    # leaves the persistent credential intact and systemd cleans up the tmpfs.
    sp.run(['docker', 'image', 'inspect', *(local for _, local in images.values())],
           stdout=sp.DEVNULL, check=True)
    payload = json.dumps(config)
    live.write_text(payload)
    sp.run(['bash', 'scripts/runtime.sh', 'config'], check=True)
    with tempfile.TemporaryDirectory(dir=etc) as directory:
        candidate = Path(directory) / 'live.json.cred'
        seal('live.json', payload, directory=candidate.parent)
        if not candidate.stat().st_size:
            raise RuntimeError('Empty encrypted Compose configuration')
        candidate.chmod(0o600)
        if deployed_images() != images:
            raise RuntimeError('K3s images changed during refresh. Retry the switch.')
        os.replace(candidate, etc / candidate.name)


def prepare():
    tls = secret('postgres-tls')
    for key in ('tls.crt', 'ca.crt', 'tls.key'):
        seal('postgres-tls/' + key, tls[key])
    pg = get('configmap', 'postgres-security')['data']
    # Allow only authenticated TLS clients on this private Docker network.
    hba = pg['pg_hba.conf']
    if '10.42.0.0/16' not in hba or 'trust' in hba:
        raise ValueError('Review changed pg_hba rules')
    seal('pg-security/pg_hba.conf', hba.replace('10.42.0.0/16', 'samenet'))
    seal('pg-security/pg_ident.conf', pg['pg_ident.conf'])
    passwd = sp.check_output(['kubectl', '-n', 'pfa', 'exec', 'postgres-primary-0',
                              '-c', 'postgres', '--', 'cat', '/etc/passwd'], text=True)
    if ':999:999:' not in passwd:
        raise ValueError('Unexpected PostgreSQL UID')
    seal('pg-security/passwd', passwd)
    metrics = secret('grafana-cloud-metrics')
    seal('metrics/token', metrics['token'])
    seal('metrics/postgres-password', secret('postgres-grafana-secrets')['DB_PASSWORD'])
    config = sp.check_output([sys.executable, '-I', 'observability/prometheus/render-cloud.py'],
                             env=dict(os.environ, GRAFANA_CLOUD_REMOTE_WRITE_URL=metrics['url'],
                                      GRAFANA_CLOUD_METRICS_USER=metrics['username']), text=True)
    seal('metrics/prometheus.yml', config)
    seal('rabbitmq.conf', get('configmap', 'rabbitmq-config')['data']['rabbitmq.conf'])
    values = dict(API_GATEWAY_PORT='8080', UPSERT_SERVICE_PORT='8081', ANALYTICS_SERVICE_PORT='8084')
    for name, keys in {
        'postgres-secrets': 'DB_NAME DB_USER DB_PASSWORD',
        'auth-service-secrets': 'JWT_SECRET JWT_EXPIRATION',
        'command-service-secrets': 'INTERNAL_API_TOKEN',
        'redis-secrets': 'REDIS_PASSWORD',
        'rabbitmq-secrets': 'RABBITMQ_USER RABBITMQ_PASSWORD',
        'minio-secrets': 'MINIO_ROOT_PASSWORD',
        'cloudflared-secrets': 'CLOUDFLARE_TUNNEL_TOKEN',
        'auth-recovery-mail': 'BREVO_API_KEY BREVO_SENDER_EMAIL',
    }.items():
        data = secret(name)
        values.update({key: data[key] for key in keys.split()})
    values['MINIO_ROOT_USER'] = secret('minio-secrets')['MINIO_ACCESS_KEY']
    user, password = [quote(values['RABBITMQ_' + k], safe='') for k in ('USER', 'PASSWORD')]
    values['PFA_RABBITMQ_URL'] = f'amqp://{user}:{password}@rabbitmq:5672/'
    services = {}
    for app in apps:
        source, image = app_image(app)
        copy_image(source, image)
        svc = services[app] = {'image': image, 'pull_policy': 'never'}
        if app == 'ocr-service':
            svc['environment'] = get('configmap', 'ocr-service-config')['data']
        if app in ('auth-service', 'command-service', 'query-service'):
            data = secret(app + '-secrets')
            env = {'PGSSLMODE': 'verify-full', 'PGSSLROOTCERT': '/etc/postgres-ca.crt'}
            for key in ('DB_USER', 'DB_PASSWORD', 'DB_NAME', 'AUTH_DB_SCHEMA', 'FINANCE_DB_SCHEMA', 'INTERNAL_API_TOKEN'):
                if key in data:
                    env[key] = data[key].replace('$', '$$')
            if not data['DB_USER'] or not data['DB_PASSWORD']:
                raise ValueError(f'Missing DB credentials for {app}')
            svc.update(environment=env, volumes=['/run/varavu/postgres-tls/ca.crt:/etc/postgres-ca.crt:ro,z'])
    seal('compose.env', dotenv(values))
    seal('live.json', json.dumps({'services': services}))


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1:] == ['--refresh-images']:
        refresh_images()
    elif len(sys.argv) == 1:
        prepare()
    else:
        sys.exit('Usage: prepare-runtime.py [--refresh-images]')
