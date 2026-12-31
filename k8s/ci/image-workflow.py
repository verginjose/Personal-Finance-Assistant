"""Select images to build or validate an existing build for promotion."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

SERVICES = {'auth-service', 'command-service', 'query-service', 'edge-router', 'ocr-service'}
REGISTRY = '127.0.0.1:30500/finance'


BUILD_INPUTS = {'k8s/ci/oci-build/Dockerfile', '.github/workflows/build.yml', 'k8s/ci/build-services.py',
                'k8s/ci/image-workflow.py', 'k8s/system/buildkit.yaml'}


def changed_services(paths):
    selected = {path.split('/', 1)[0] for path in paths if '/' in path} & SERVICES
    if BUILD_INPUTS.intersection(paths):
        selected.update(SERVICES - {'ocr-service'})
    return sorted(selected)


def select(env):
    services = select_services(env)
    if env.get('PFA_TARGET_PLATFORM') == 'linux/arm64':
        return [service for service in services if service != 'ocr-service']
    return services


def select_services(env):
    if env['GITHUB_EVENT_NAME'] == 'workflow_dispatch':
        if env.get('BUILD_ID') or env.get('ATTEMPT'):
            raise ValueError('Choose deploy to select an existing build.')
        service = env['INPUT_SERVICE']
        if service == 'all' and env.get('RECOVER_STALLED_RUN') != 'true':
            return sorted(SERVICES)
        if service not in SERVICES:
            raise ValueError('Select a single service for a recovery build.')
        return [service]

    # Compare the entire push. A newly created branch can have a zero before SHA.
    base = env['BEFORE']
    if not re.fullmatch('[a-f0-9]{40}', base) or subprocess.run(
            ['git', 'cat-file', '-e', base+'^{commit}'], stderr=subprocess.DEVNULL).returncode:
        base = 'HEAD^'
    paths = subprocess.check_output(['git', 'diff', '--name-only', '--no-renames', '-z',
                                     base, env['GITHUB_SHA'], '--'])
    return changed_services(os.fsdecode(paths).split('\0'))


def validate_run(run, repo, build_id):
    """Accept a completed build from this repository's protected branch."""
    expected = {
        'path': '.github/workflows/build.yml',
        'head_branch': 'master',
        'status': 'completed',
        'conclusion': 'success',
    }
    if str(run.get('id')) != build_id or any(run.get(k) != v for k, v in expected.items()):
        raise ValueError('Select a successful master image build from varavu runs build.')
    for key in ('repository', 'head_repository'):
        if (run.get(key) or {}).get('full_name') != repo:
            raise ValueError('The build belongs to another repository.')
    if not (run.get('display_title') or '').startswith('Build '):
        raise ValueError('Expected an image build ID. Use varavu runs build.')
    if run.get('event') not in ('push', 'workflow_dispatch'):
        raise ValueError('Unexpected build trigger.')
    sha = run.get('head_sha')
    attempt = run.get('run_attempt')
    if not isinstance(sha, str) or not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('Invalid build commit.')
    if type(attempt) is not int or attempt < 1:
        raise ValueError('Invalid build attempt.')
    return sha, attempt


def images(directory):
    """The artifact contains exactly one BuildKit metadata file per built service."""
    batch = {}
    for path in sorted(directory.iterdir()):
        if path.is_symlink() or not path.is_file() or path.stem not in SERVICES or path.suffix != '.json':
            raise ValueError('Unexpected file in the build artifact')
        data = json.loads(path.read_text())
        digest = data.get('containerimage.digest') if isinstance(data, dict) else None
        if not isinstance(digest, str) or not re.fullmatch('sha256:[0-9a-f]{64}', digest):
            raise ValueError('Invalid image digest for '+path.stem)
        batch[path.stem] = digest
    if not batch:
        raise ValueError('No images in this build')
    return batch


def update_manifests(apps, directory, sha):
    """Check the full batch before writing anything. Only replace the image line."""
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('Invalid source commit')
    updates = {}
    for service, digest in images(directory).items():
        path = apps / (service + '.yaml')
        prefix = f'{REGISTRY}/{service}:'
        pattern = rf'^( +image: ){re.escape(prefix)}[0-9a-f]{{12}}(?:@sha256:[0-9a-f]{{64}})?$'
        replacement = f'{prefix}{sha[:12]}@{digest}'
        content, count = re.subn(pattern, lambda m: m[1]+replacement, path.read_text(), flags=re.MULTILINE)
        if count != 1:
            raise ValueError(f'Expected exactly one pinned image in {path}')
        updates[path] = content
    for path, content in updates.items():
        path.write_text(content)


if __name__ == '__main__':
    mode = sys.argv[1]
    if mode == 'select':
        print('services='+json.dumps(select(os.environ)))
    elif mode == 'run':
        filename = sys.argv[2]
        sha, attempt = validate_run(json.loads(Path(filename).read_text()),
                                    os.environ['GITHUB_REPOSITORY'], os.environ['BUILD_ID'])
        if str(attempt) != os.environ['EXPECTED_ATTEMPT']:
            sys.exit('The build has been rerun. Preview it again.')
        print(f'sha={sha}\nattempt={attempt}')
    elif mode == 'apply':
        update_manifests(Path('k8s/apps'), Path(sys.argv[2]), os.environ['SOURCE_SHA'])
    else:
        sys.exit('Expected select, run or apply')
