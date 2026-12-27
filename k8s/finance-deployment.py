#!/usr/bin/env python3
"""Stop or restore the local Finance deployment while retaining its volumes."""
import argparse
import base64
import copy
import gzip
import fcntl
import json
import os
from pathlib import Path
import subprocess
import time

NAMESPACES = ('pfa', 'pfa-system')
ROOT_APP = 'pfa-root'
PROJECT = 'finance'  # Keep the existing stop snapshot and paused-state keys.
STATE_NS = 'workspace-system'
ANNOTATION = 'argocd.argoproj.io/skip-reconcile'

def kubectl(*args, body=None):
    result = subprocess.run(['kubectl', '--request-timeout=30s', *args], input=json.dumps(body) if body is not None else None,
                            text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr.strip())
    return json.loads(result.stdout) if result.stdout.strip().startswith(('{', '[')) else result.stdout.strip()

def items(kind, namespace):
    return kubectl('-n', namespace, 'get', kind, '-o', 'json')['items']

def app_names():
    return [a for a in items('applications', 'argocd') if
            a['metadata']['name'].startswith('pfa-') or a['metadata']['name'] == 'pfa']

def patch(kind, name, namespace, value):
    kubectl('-n', namespace, 'patch', kind, name, '--type=merge', '-p', json.dumps(value))

def save(state):
    kubectl('apply', '-f', '-', body={'apiVersion':'v1', 'kind':'ConfigMap', 'metadata':{'name':'project-selection','namespace':STATE_NS}, 'data':{'state.json':json.dumps(state)}})

def load():
    data=kubectl('-n', STATE_NS, 'get','configmap','project-selection','--ignore-not-found','-o','json')
    return json.loads(data['data']['state.json']) if data else {'selected':None,'paused':{}}

def running():
    return [p['metadata']['namespace']+'/'+p['metadata']['name'] for ns in NAMESPACES
            for p in items('pods',ns) if p.get('status',{}).get('phase') not in ('Succeeded','Failed')]

def snapshot(obj):
    kind=obj['kind']; spec=obj['spec']
    if kind in ('Deployment','Rollout','StatefulSet'): return {'spec':{'replicas':spec.get('replicas',1)}}
    if kind in ('CronJob','Job'): return {'spec':{'suspend':spec.get('suspend',False)}}
    if kind=='DaemonSet': return {'spec':{'template':{'spec':{'nodeSelector':spec['template']['spec'].get('nodeSelector')}}}}
    if kind=='Application': return {'metadata':{'annotations':{ANNOTATION:obj['metadata'].get('annotations',{}).get(ANNOTATION)}}}
    raise ValueError(kind)

def paused_patch(kind):
    if kind in ('Deployment','Rollout','StatefulSet'): return {'spec':{'replicas':0}}
    if kind in ('CronJob','Job'): return {'spec':{'suspend':True}}
    if kind=='DaemonSet': return {'spec':{'template':{'spec':{'nodeSelector':{'workspace.pfa.io/paused':'never-schedule'}}}}}
    return {'metadata':{'annotations':{ANNOTATION:'true'}}}

def pause(state):
    records=state['paused'].setdefault(PROJECT,{})
    apps=sorted(app_names(),key=lambda a:a['metadata']['name']!=ROOT_APP)
    for ns in NAMESPACES:
        if items('hpa',ns): raise RuntimeError('Pause autoscalers before stopping Finance: '+ns)
    # Record originals before each mutation so retrying a partial stop is safe.
    for obj in apps:
        meta=obj['metadata']; key='argocd/Application/'+meta['name']
        if key not in records: records[key]=snapshot(obj); save(state)
        patch('Application',meta['name'],'argocd',paused_patch('Application'))
    # Do not race an already running sync; skipping reconciliation prevents new ones.
    deadline=time.monotonic()+120
    while any(a.get('status',{}).get('operationState',{}).get('phase') in ('Running','Terminating') or a.get('operation') for a in app_names()):
        if time.monotonic()>deadline: raise RuntimeError('An Argo sync is still running; retry after it finishes')
        time.sleep(2)
    protect_storage()
    available = available_kinds()
    for ns in NAMESPACES:
        for kind in ('CronJob','Job','Deployment','Rollout','DaemonSet','StatefulSet'):
            if kind not in available: continue
            for obj in items(kind,ns):
                if kind=='Job' and (obj.get('status',{}).get('succeeded') or obj.get('status',{}).get('failed')): continue
                meta=obj['metadata']; key=ns+'/'+kind+'/'+meta['name']
                if key not in records: records[key]=snapshot(obj); save(state)
                patch(kind,meta['name'],ns,paused_patch(kind))
    deadline=time.monotonic()+240
    retry = time.monotonic() + 10
    while running():
        if time.monotonic()>deadline: raise RuntimeError('Finance pods have not stopped: '+', '.join(running()))
        # A final Argo sync can restore replicas after the pause annotation.
        # Retry only recorded workloads, without replacing the resume snapshot.
        if time.monotonic() >= retry:
            for ns in NAMESPACES:
                for kind in ('Deployment', 'Rollout', 'StatefulSet'):
                    if kind not in available:
                        continue
                    for obj in items(kind, ns):
                        name = obj['metadata']['name']
                        if f'{ns}/{kind}/{name}' in records and obj['spec'].get('replicas', 1):
                            patch(kind, name, ns, paused_patch(kind))
            retry = time.monotonic() + 15
        time.sleep(2)
    print('Finance workloads stopped; data volumes preserved.', flush=True)

# Only these namespaced resource types are removed. Shared controllers, CRDs,
# cluster RBAC, namespaces and storage are deliberately outside this allowlist.
RESOURCE_KINDS = (
    'ServiceAccount', 'Secret', 'ConfigMap', 'Role', 'RoleBinding',
    'Service', 'NetworkPolicy', 'Ingress', 'PodDisruptionBudget',
    'SealedSecret', 'Deployment', 'Rollout', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job',
)


def available_kinds():
    resources = kubectl('api-resources', '--namespaced=true', '-o', 'name').splitlines()
    optional = {'SealedSecret': 'sealedsecrets.bitnami.com', 'Rollout': 'rollouts.argoproj.io'}
    return [kind for kind in RESOURCE_KINDS if kind not in optional or optional[kind] in resources]


def merge(target, value):
    for key, item in value.items():
        if item is None:
            target.pop(key, None)
        elif isinstance(item, dict):
            merge(target.setdefault(key, {}), item)
        else:
            target[key] = item


def portable(obj):
    obj = copy.deepcopy(obj)
    obj.pop('status', None)
    obj.pop('operation', None)
    meta = obj['metadata']
    if obj['kind'] == 'Secret' and any(o['kind'] == 'SealedSecret' for o in meta.get('ownerReferences', [])):
        meta.setdefault('annotations', {})['sealedsecrets.bitnami.com/managed'] = 'true'
    for key in ('uid', 'resourceVersion', 'generation', 'creationTimestamp',
                'deletionTimestamp', 'deletionGracePeriodSeconds', 'managedFields',
                'ownerReferences', 'finalizers'):
        meta.pop(key, None)
    meta.get('annotations', {}).pop('kubectl.kubernetes.io/last-applied-configuration', None)
    if obj['kind'] == 'Service' and obj['spec'].get('clusterIP') != 'None':
        for key in ('clusterIP', 'clusterIPs'):
            obj['spec'].pop(key, None)
    if obj['kind'] == 'Job' and not obj['spec'].get('manualSelector'):
        obj['spec'].pop('selector', None)
        for labels in (meta.get('labels', {}), obj['spec']['template']['metadata'].get('labels', {})):
            for key in ('controller-uid', 'job-name', 'batch.kubernetes.io/controller-uid', 'batch.kubernetes.io/job-name'):
                labels.pop(key, None)
    return obj


def protect_storage():
    for ns in NAMESPACES:
        for obj in items('StatefulSet', ns):
            patch('StatefulSet', obj['metadata']['name'], ns, {'spec': {
                'persistentVolumeClaimRetentionPolicy': {'whenDeleted': 'Retain', 'whenScaled': 'Retain'}}})
        for obj in items('pvc', ns):
            if obj['metadata'].get('deletionTimestamp'):
                raise RuntimeError('PVC is already being deleted: '+ns+'/'+obj['metadata']['name'])
            # Remove only workload ownership; leave unrelated owner references alone.
            owners = obj['metadata'].get('ownerReferences', [])
            if owners:
                if any(o['kind'] not in ('StatefulSet', 'Pod') for o in owners):
                    raise RuntimeError('Unexpected PVC owner; refusing cleanup: '+obj['metadata']['name'])
                patch('pvc', obj['metadata']['name'], ns, {'metadata': {'ownerReferences': None}})
            volume = obj.get('spec', {}).get('volumeName')
            if volume:
                kubectl('patch', 'pv', volume, '--type=merge', '-p',
                        json.dumps({'spec': {'persistentVolumeReclaimPolicy': 'Retain'}}))


def archive():
    obj = kubectl('-n', STATE_NS, 'get', 'secret', 'snapshot-' + PROJECT,
                  '--ignore-not-found', '-o', 'json')
    if not obj:
        return None
    return json.loads(gzip.decompress(base64.b64decode(obj['data']['resources.gz'])))


def stop(state):
    # Under the deployment lock, before pausing Argo or removing any pods.
    backup = Path(__file__).resolve().parent / 'host' / 'backup-postgres.sh'
    subprocess.run(['bash', str(backup), '--before-stop'], check=True)
    pause(state)
    saved = archive()
    if saved is None:
        objects = app_names()
        available = available_kinds()
        for ns in NAMESPACES:
            for kind in RESOURCE_KINDS:
                if kind not in available:
                    continue
                for obj in items(kind, ns):
                    if kind == 'Secret' and obj.get('type') == 'kubernetes.io/service-account-token':
                        continue
                    if kind == 'Job' and (obj.get('status', {}).get('succeeded') or obj.get('status', {}).get('failed')):
                        continue
                    objects.append(obj)
        saved = []
        for obj in objects:
            clean = portable(obj)
            key = clean['metadata']['namespace']+'/'+clean['kind']+'/'+clean['metadata']['name']
            original = state['paused'].get(PROJECT, {}).get(key, {})
            if clean['kind'] == 'DaemonSet':
                clean['spec']['template']['spec'].pop('nodeSelector', None)
            merge(clean, original)
            saved.append(clean)
        payload = base64.b64encode(gzip.compress(json.dumps(saved).encode())).decode()
        if len(payload) > 900000:
            raise RuntimeError('Snapshot exceeds safe Secret size; project remains paused, no resources deleted')
        # Server-side apply avoids a duplicate last-applied annotation containing secrets.
        kubectl('apply', '--server-side', '--field-manager=workspace', '-f', '-', body={
            'apiVersion': 'v1', 'kind': 'Secret', 'metadata': {
                'name': 'snapshot-' + PROJECT, 'namespace': STATE_NS},
            'type': 'Opaque', 'data': {'resources.gz': payload}})
    # Applications are detached without cascading; never invoke Argo deletion hooks.
    for obj in sorted(app_names(), key=lambda a: a['metadata']['name'] != ROOT_APP):
        name = obj['metadata']['name']
        patch('Application', name, 'argocd', {'metadata': {'finalizers': None}})
        kubectl('-n', 'argocd', 'delete', 'Application', name, '--cascade=orphan', '--wait=true', '--timeout=60s')
    available = available_kinds()
    for ns in NAMESPACES:
        # Delete controllers before their configuration, and never use `delete all`.
        for kind in reversed(RESOURCE_KINDS):
            if kind in available:
                kubectl('-n', ns, 'delete', kind, '--all', '--ignore-not-found', '--wait=true', '--timeout=120s')
        kubectl('-n', ns, 'delete', 'pod,replicaset', '--all', '--wait=true', '--timeout=120s')
    if running() or app_names():
        raise RuntimeError('Finance cleanup incomplete')
    state['paused'].pop(PROJECT, None)
    if state['selected'] == PROJECT:
        state['selected'] = None
    save(state)
    print('Finance removed from Argo CD; namespaces and data volumes retained.', flush=True)


def restore(state):
    saved = archive()
    if saved is None:
        if state['paused'].get(PROJECT):
            resume(state)
        return
    # A previous stop/restore may have failed midway. Finish removing partial
    # controllers before re-creating immutable Jobs or applying saved replicas.
    available = available_kinds()
    if app_names() or any(items(kind, ns) for ns in NAMESPACES
                                 for kind in ('Deployment', 'Rollout', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job') if kind in available):
        stop(state)
    apps = [obj for obj in saved if obj['kind'] == 'Application']
    resources = [obj for obj in saved if obj['kind'] != 'Application']
    # Keep all GitOps reconciliation held until the saved live state is restored.
    for obj in apps:
        held = copy.deepcopy(obj)
        merge(held, paused_patch('Application'))
        kubectl('apply', '--server-side', '--field-manager=workspace', '-f', '-', body=held)
    for obj in resources:
        kubectl('apply', '--server-side', '--field-manager=workspace', '-f', '-', body=obj)
    for obj in sorted(apps, key=lambda a: a['metadata']['name'] == ROOT_APP):
        patch('Application', obj['metadata']['name'], 'argocd', snapshot(obj))
    state['paused'].pop(PROJECT, None)
    state['selected'] = PROJECT
    save(state)
    kubectl('-n', STATE_NS, 'delete', 'secret', 'snapshot-' + PROJECT)
    print('Finance deployment restored.', flush=True)


def resume(state):
    records=state['paused'].get(PROJECT,{})
    # Restore services first, GitOps children next, and app-of-apps last.
    ordered=sorted(records, key=lambda k: (k.split('/')[1]=='Application', k.endswith('/'+ROOT_APP)))
    for key in ordered:
        ns,kind,name=key.split('/')
        if not kubectl('-n',ns,'get',kind,name,'--ignore-not-found','-o','name'): continue
        value=records[key]
        if kind=='DaemonSet':
            # JSON merge would retain the pause key when restoring other selectors.
            patch(kind,name,ns,{'spec':{'template':{'spec':{'nodeSelector':None}}}})
        patch(kind,name,ns,value)
    state['paused'].pop(PROJECT,None)
    state['selected'] = PROJECT
    save(state)
    print('Finance deployment resumed.', flush=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['stop', 'restore', 'pause', 'resume'])
    args = parser.parse_args()
    state_dir = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state')) / 'pfa'
    state_dir.mkdir(parents=True, exist_ok=True)
    with (state_dir / 'deployment.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = load()
        if args.action == 'stop':
            kubectl('apply', '-f', '-', body={
                'apiVersion': 'v1', 'kind': 'Namespace', 'metadata': {'name': STATE_NS},
            })
            stop(state)
        elif args.action == 'pause':
            pause(state)
        elif args.action == 'resume':
            resume(state)
        else:
            restore(state)


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error))
