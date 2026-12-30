"""Deployment accepts only an explicit, trusted build and a known image inventory."""
import json
from pathlib import Path
import runpy
import tempfile
import unittest

CI = Path(__file__).resolve().parents[1]
release = runpy.run_path(str(CI/'image-workflow.py'))


class ReleaseTest(unittest.TestCase):
    def test_only_successful_same_repository_master_builds(self):
        repo = {'full_name': 'owner/repo'}
        good = dict(id=21, display_title='Build changed services', run_attempt=3, path='.github/workflows/build.yml', repository=repo,
                    head_repository=repo, head_branch='master', event='workflow_dispatch',
                    conclusion='success', status='completed', head_sha='a'*40)
        validate = release['validate_run']
        self.assertEqual(validate(good, 'owner/repo', '21'), ('a'*40, 3))
        for key, value in dict(id=22, run_attempt=0, path='.github/workflows/uptime.yml', display_title='Deploy build 21',
                               head_repository={'full_name':'fork/repo'}, head_branch='topic',
                               status='queued', conclusion='failure', event='pull_request',
                               head_sha='abc').items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate(dict(good, **{key:value}), 'owner/repo', '21')

    def test_automatic_build_selection(self):
        select = release['changed_services']
        self.assertEqual(select(['README.md', 'k8s/apps/auth-service.yaml']), [])
        self.assertEqual(select(['auth-service/a', 'auth-service/b', 'query-service/c']),
                         ['auth-service', 'query-service'])
        self.assertEqual(set(select(['.github/workflows/build.yml'])), release['SERVICES'] - {'ocr-service'})
        self.assertEqual(set(select(['k8s/ci/image-workflow.py', 'ocr-service/a'])), release['SERVICES'])

    def test_manual_build_selection(self):
        env = dict(GITHUB_EVENT_NAME='workflow_dispatch', INPUT_SERVICE='all')
        self.assertEqual(set(release['select'](env)), release['SERVICES'])
        for field in ('BUILD_ID', 'ATTEMPT', 'RECOVER_STALLED_RUN'):
            with self.subTest(field=field), self.assertRaises(ValueError):
                release['select'](dict(env, **{field:'true'}))
        env.update(INPUT_SERVICE='edge-router', RECOVER_STALLED_RUN='true')
        self.assertEqual(release['select'](env), ['edge-router'])

    def test_inventory_checks(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            images = release['images']
            with self.assertRaises(ValueError):
                images(path)
            auth = path/'auth-service.json'
            auth.write_text(json.dumps({'containerimage.digest':'sha256:1234'}))
            with self.assertRaises(ValueError):
                images(path)
            digest = 'sha256:'+'b'*64
            auth.write_text(json.dumps({'containerimage.digest':digest}))
            self.assertEqual(images(path), {'auth-service':digest})
            auth.rename(path/'other.json')
            with self.assertRaises(ValueError):
                images(path)

    def test_build_workflow_cannot_promote(self):
        workflows = CI.parents[1]/'.github/workflows'
        workflow = (workflows/'build.yml').read_text()
        build, deploy = workflow.split('\n  promote:\n')
        self.assertIn("inputs.operation == 'build'", build)
        self.assertIn("github.event_name == 'workflow_dispatch' && inputs.operation == 'deploy' && github.ref == 'refs/heads/master'", deploy)
        self.assertIn('default: build', build)
        for token in ('contents: write', 'pull-requests: write', 'open-promotion-pr.sh', 'git push'):
            self.assertNotIn(token, build)
            self.assertIn(token, deploy)
        self.assertNotIn('  push:', deploy)
        self.assertNotIn('build-services.py', deploy)
        self.assertIn('run-id: ${{ inputs.build_id }}', deploy)

    def test_promote_real_manifests_preserves_other_fields(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            batch = root/'digests'
            batch.mkdir()
            services = release['SERVICES']
            for service in services:
                name = service+'.yaml'
                (root/name).write_text((CI.parent/'apps'/name).read_text())
                (batch/(service+'.json')).write_text(json.dumps({'containerimage.digest':'sha256:'+'b'*64}))
            release['update_manifests'](root, batch, 'c'*40)
            for service in services:
                name = service+'.yaml'
                original = (CI.parent/'apps'/name).read_text().splitlines()
                updated = (root/name).read_text().splitlines()
                self.assertEqual(len(original), len(updated))
                changed, = [after for before, after in zip(original, updated) if before != after]
                self.assertEqual(changed.strip(), f'image: 127.0.0.1:30500/finance/{service}:'+'c'*12+'@sha256:'+'b'*64)

    def test_service_catalog_agrees_with_workflow_and_cli(self):
        build = runpy.run_path(str(CI/'build-services.py'))
        cli = runpy.run_path(str(CI.parents[1]/'scripts/varavu'))
        workflow = (CI.parents[1]/'.github/workflows/build.yml').read_text()
        choices = next(line for line in workflow.splitlines() if 'options: [all,' in line)
        a1 = release['select'](dict(GITHUB_EVENT_NAME='workflow_dispatch', INPUT_SERVICE='all',
                                    PFA_TARGET_PLATFORM='linux/arm64'))
        self.assertEqual(set(a1), set(cli['OCI_IMAGE_TAGS']))
        self.assertNotIn('ocr-service', a1)
        self.assertEqual(set(choices.split('[')[1].split(']')[0].split(', ')), set(a1) | {'all'})
        self.assertEqual(set(cli['IMAGE_SERVICES']), release['SERVICES'])
        self.assertEqual(build['SERVICES'], release['SERVICES'])
