"""Prepare private Compose inputs from the local cluster. Never print secrets."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
from urllib.parse import quote

etc = Path('/etc/varavu')
apps = ('frontend', 'edge-router', 'auth-service', 'command-service', 'query-service', 'ocr-service')


def get(kind, name):
    return json.loads(sp.check_output(['kubectl', '-n', 'pfa', 'get', kind, name, '-o', 'json']))


def secret(name):
    return {k: base64.b64decode(v, validate=True).decode()
            for k, v in get('secret', name)['data'].items()}


def write(name, value, mode=0o600):
    if not value:
        raise ValueError(f'Empty {name}')
    path = etc / name
    path.write_text(value)
    path.chmod(mode)


def dotenv(values):
    lines = []
    for key, value in values.items():
        if not value or any(c in value for c in "\r\n\x00"):
            raise ValueError(f'Invalid {key}')
        lines.append(key + '=' + json.dumps(value.replace('$', '$$'), ensure_ascii=False))
    return '\n'.join(lines) + '\n'


def prepare():
    for folder in ('metrics', 'postgres-tls', 'pg-security'):
        (etc / folder).mkdir(exist_ok=True)
        (etc / folder).chmod(0o755)
    tls = secret('postgres-tls')
    for key in ('tls.crt', 'ca.crt', 'tls.key'):
        write('postgres-tls/' + key, tls[key], 0o600 if key == 'tls.key' else 0o644)
    os.chown(etc / 'postgres-tls/tls.key', 999, 999)
    pg = get('configmap', 'postgres-security')['data']
    # Allow only authenticated TLS clients on this private Docker network.
    hba = pg['pg_hba.conf']
    if '10.42.0.0/16' not in hba or 'trust' in hba:
        raise ValueError('Review changed pg_hba rules')
    write('pg-security/pg_hba.conf', hba.replace('10.42.0.0/16', 'samenet'), 0o644)
    write('pg-security/pg_ident.conf', pg['pg_ident.conf'], 0o644)
    passwd = sp.check_output(['kubectl', '-n', 'pfa', 'exec', 'postgres-primary-0',
                              '-c', 'postgres', '--', 'cat', '/etc/passwd'], text=True)
    if ':999:999:' not in passwd:
        raise ValueError('Unexpected PostgreSQL UID')
    write('pg-security/passwd', passwd, 0o644)
    metrics = secret('grafana-cloud-metrics')
    write('metrics/token', metrics['token'], 0o444)
    write('metrics/postgres-password', secret('postgres-grafana-secrets')['DB_PASSWORD'], 0o444)
    config = sp.check_output([sys.executable, '-I', 'observability/prometheus/render-cloud.py'],
                             env=dict(os.environ, GRAFANA_CLOUD_REMOTE_WRITE_URL=metrics['url'],
                                      GRAFANA_CLOUD_METRICS_USER=metrics['username']), text=True)
    write('metrics/prometheus.yml', config, 0o444)
    write('rabbitmq.conf', get('configmap', 'rabbitmq-config')['data']['rabbitmq.conf'], 0o644)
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
        obj = get('deployment' if app == 'edge-router' else 'rollout', app)
        containers = obj['spec']['template']['spec']['containers']
        image = next(c['image'] for c in containers if c['name'] == app)
        if not re.fullmatch(r'127\.0\.0\.1:30500/finance/' + app + r':[\w.-]+@sha256:[a-f0-9]{64}', image):
            raise ValueError(f'Unexpected image for {app}')
        # Read from the mTLS registry before pausing K3s. Keep local tags
        # independent of the registry so reboot works while K3s is offline.
        repo, digest = image.split('@')
        image = 'varavu/' + app + ':' + digest.split(':')[1]
        sp.run(['skopeo', 'copy', '--src-cert-dir', '/etc/rancher/k3s/registry-certs',
                'docker://' + repo.rsplit(':', 1)[0] + '@' + digest,
                'docker-daemon:' + image], check=True)
        svc = services[app] = {'image': image, 'pull_policy': 'never'}
        if app == 'frontend':
            svc['networks'] = {'finance-network': {'aliases': [
                'frontend.pfa', 'frontend.pfa.svc', 'frontend.pfa.svc.cluster.local']}}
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
            svc.update(environment=env, volumes=['/etc/varavu/postgres-tls/ca.crt:/etc/postgres-ca.crt:ro,z'])
    write('compose.env', dotenv(values))
    write('live.json', json.dumps({'services': services}))


if __name__ == '__main__':
    os.umask(0o077)
    prepare()
