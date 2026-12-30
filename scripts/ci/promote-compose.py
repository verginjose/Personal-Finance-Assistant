"""Follow merged image digests from master on the Fedora registry host."""
import json
import os
from pathlib import Path
import re
import runpy
import subprocess as sp
import sys
import tempfile

import yaml

HERE = Path(__file__).resolve().parent
if HERE.name == 'ci':
    HERE = HERE.parent
cli = runpy.run_path(str(HERE/'legacy_runtime.py'))
runtime = runpy.run_path(str(HERE/'prepare-runtime.py'))
OWNER = Path('/run/varavu-ci/registry-in-use')
STATE = Path('/etc/varavu-ci')
CACHE = STATE/'master.git'
BASELINE = STATE/'promoted.json'
REPO = 'https://github.com/verginjose/Personal-Finance-Assistant.git'
TAGS = cli['OCI_IMAGE_TAGS']
output, call = cli['output'], cli['call']
LIVE = Path('/run/varavu/live.json')
UP = 'up -d --no-deps --no-build --pull never --wait --wait-timeout 300'


def manifest(app, text):
    images = [c['image'] for doc in yaml.safe_load_all(text)
              if doc and doc.get('kind') in ('Rollout', 'Deployment')
              and doc['metadata']['name'] == app
              for c in doc['spec']['template']['spec']['containers'] if c['name'] == app]
    image, = images
    runtime['image_refs'](app, image)
    return image


def merged():
    # Never check out or execute code from the tracked branch.
    if not CACHE.exists():
        call('git', 'init', '--bare', str(CACHE))
    git = ['git', '--git-dir='+str(CACHE)]
    call(*git, 'fetch', '--quiet', '--no-tags', '--depth=1', REPO, 'refs/heads/master')
    sha = output(*git, 'rev-parse', 'FETCH_HEAD')
    return {app: manifest(app, output(*git, 'show', f'{sha}:k8s/apps/{app}.yaml'))
            for app in runtime['apps']}


def rollout(dc, apps):
    call(*dc, *UP.split(), *apps)
    for endpoint in spec['CHECKS']:
        call('curl', '-fsS', '--retry', '5', '--retry-all-errors', '--max-time', '10',
             '-o', '/dev/null', 'http://127.0.0.1:'+endpoint)


spec = runpy.run_path(str(HERE/'runtime_spec.py'))


def fedora(refs):
    os.chdir(cli['APP'])
    os.environ['PFA_METRICS_DIR'] = '/run/varavu/metrics'
    dc = ['docker', 'compose', '-p', 'varavu', '--env-file', '/run/varavu/compose.env',
          '-f', 'docker-compose.yml', '-f', 'compose.grafana-cloud.yml', '-f', 'compose.shared.yml',
          '-f', 'compose.monitoring.yml', '-f', str(LIVE), '--profile', 'observability']
    if not set(refs) <= set(output(*dc, 'ps', '--services', '--status', 'running').split()):
        raise RuntimeError('Fedora target services are stopped')
    old = LIVE.read_text()
    config = json.loads(old)
    for app, local in refs.items():
        config['services'][app].update(image=local, pull_policy='never')
    payload = json.dumps(config)
    etc = runtime['etc']
    with tempfile.TemporaryDirectory(dir=etc) as tmp:
        runtime['seal']('live.json', payload, directory=Path(tmp))
        candidate = Path(tmp)/'live.json.cred'
        try:
            LIVE.write_text(payload)
            call(*dc, 'config', '-q')
            rollout(dc, refs)
            candidate.replace(etc/candidate.name)
        except BaseException:
            LIVE.write_text(old)
            rollout(dc, refs)
            raise


def stage_fedora(refs):
    # Preserve every other encrypted setting while the application is offline.
    etc = runtime['etc']
    target = etc/'live.json.cred'
    config = json.loads(output('systemd-creds', 'decrypt', '--name=live.json', str(target), '-'))
    for app, local in refs.items():
        config['services'][app].update(image=local, pull_policy='never')
    with tempfile.TemporaryDirectory(dir=etc) as tmp:
        runtime['seal']('live.json', json.dumps(config), directory=Path(tmp))
        (Path(tmp)/target.name).replace(target)


def oci(ssh, refs, *, stage_only=False):
    project = cli['OCI_PROJECT']
    running = set(output(*ssh, project+'dc ps --services --status running').split())
    if running and (stage_only or not set(TAGS) <= running):
        raise RuntimeError('OCI application is partially paused or conflicts with Fedora')
    # Stage immutable tags first. Only change live tags after all transfers succeed.
    ids = {}
    for app, local in refs.items():
        image_id = output('docker', 'image', 'inspect', '-f', '{{.Id}}', local)
        if not re.fullmatch('sha256:[a-f0-9]{64}', image_id):
            raise ValueError('Unexpected Docker image ID')
        ids[app] = image_id
        cli['run_pipe'](['docker', 'save', local], [*ssh, 'sudo -n docker load >/dev/null'])
    if not running:
        # Verify all imports before retagging. Never call Compose up on a paused VM.
        commands = [project, 'test -z "$(dc ps --services --status running)"']
        commands.extend(f'test "$(sudo -n docker image inspect -f "{{{{.Id}}}}" {refs[app]})" = "{value}"'
                        for app, value in ids.items())
        commands.extend(f'sudo -n docker tag {value} {TAGS[app]}' for app, value in ids.items())
        call(*ssh, '\n'.join(commands))
        return
    commands = [project, 'old=""']
    for app, image_id in ids.items():
        commands.extend([
            f'current=$(sudo -n docker inspect -f "{{{{.Config.Image}}}}" "$(dc ps -q {app})")',
            f'test "$current" = "{TAGS[app]}" || test "$current" = "{TAGS[app].removesuffix(":latest")}"',
            f'test "$(sudo -n docker image inspect -f \'{{{{.Id}}}}\' {refs[app]})" = "{image_id}"',
            f'previous=$(sudo -n docker inspect -f \'{{{{.Image}}}}\' "$(dc ps -q {app})")',
            'test -n "$previous"',
            f'old="$old $previous={TAGS[app]}"'])
    up = f'dc {UP} ' + ' '.join(ids)
    commands.extend(['rollback() {', '  trap - EXIT', '  set +e',
                     '  for pair in $old; do sudo -n docker tag "${pair%=*}" "${pair#*=}"; done',
                     '  '+up, '}', 'trap rollback EXIT'])
    commands.extend(f'sudo -n docker tag {value} {TAGS[app]}' for app, value in ids.items())
    commands.append(up)
    commands.extend(f'test "$(sudo -n docker inspect -f "{{{{.Image}}}}" "$(dc ps -q {app})")" = "{value}"'
                    for app, value in ids.items())
    commands.extend('curl -fsS --max-time 10 --retry 5 --retry-all-errors -o /dev/null '
                    'http://127.0.0.1:8080'+path for path in spec['SPEC']['api_checks'])
    commands.append('trap - EXIT')
    call(*ssh, '\n'.join(commands))


def reconcile(user):
    platform = cli['platform']()
    if platform == 'k3s':
        if OWNER.exists():
            raise RuntimeError('Unexpected registry ownership')
    elif not OWNER.exists():
        return
    desired = merged()
    previous = json.loads(BASELINE.read_text())
    changed = {app: image for app, image in desired.items() if previous[app] != image}
    if changed:
        print('Syncing merged images:', ', '.join(changed), flush=True)
        refs = {}
        for app, image in changed.items():
            source, local = runtime['image_refs'](app, image)
            runtime['copy_image'](source, local)
            refs[app] = local
        if platform == 'compose':
            fedora(refs)
        else:
            stage_fedora(refs)
        remote = {app: local for app, local in refs.items() if app in TAGS}
        if remote:
            oci(['runuser', '-u', user, '--', 'ssh', '-o', 'BatchMode=yes', '-o',
                 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12', 'varavu-oci'],
                remote, stage_only=platform != 'offline')
    if previous != desired:
        temporary = BASELINE.with_suffix('.new')
        temporary.write_text(json.dumps(desired))
        temporary.replace(BASELINE)


if __name__ == '__main__':
    os.umask(0o077)
    with cli['lock']('switch'), cli['lock']('migration'):
        if sys.argv[1] == '--seed':
            if not BASELINE.exists():
                payload = json.dumps(merged())
                with BASELINE.open('x') as handle:
                    handle.write(payload)
        else:
            reconcile(sys.argv[1])
