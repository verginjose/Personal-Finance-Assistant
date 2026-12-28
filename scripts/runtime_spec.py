"""Shared Varavu host inventory. Also usable from isolated Python and Bash."""
import sys

SPEC = {
  "apps": {
    "edge-router": [9090, "/ping"],
    "auth-service": [9090, "/actuator/health/readiness"],
    "command-service": [8081, "/actuator/health/readiness"],
    "query-service": [8084, "/actuator/health/readiness"],
    "ocr-service": [8100, "/ready"]
  },
  "storage": {
    "postgres-primary": "/var/lib/postgresql/data",
    "postgres-replica": "/var/lib/postgresql/data",
    "redis": "/data",
    "rabbitmq": "/var/lib/rabbitmq",
    "minio": "/data",
    "paddle-model-cache": "/root/.paddleocr"
  },
  "auxiliary": ["prometheus", "postgres-exporter", "cloudflared", "laptop-metrics"],
  "targets": ["auth-service", "command-service", "query-service", "edge-router", "ocr-service", "prometheus", "postgres-health", "rabbitmq", "laptop"],
  "frontend_checks": ["/", "/api/auth/health", "/api/query/health", "/api/query/analytics/health"],
  "api_checks": ["/api/auth/health", "/api/query/health", "/api/query/analytics/health"]
}
APPS = tuple(SPEC['apps'])
STORAGE = tuple(SPEC['storage'])
SERVICES = (*APPS, *(s for s in STORAGE if s != 'paddle-model-cache'), *SPEC['auxiliary'])
CHECKS = [f'8080{path}' for path in SPEC['api_checks']]
CHECKS += [f'{port}{path}' for service, (port, path) in SPEC['apps'].items()
           if service in ('command-service', 'query-service', 'ocr-service')]

def parity(root):
    """Compare the checked-in deployment inputs offline, including image conversion."""
    import runpy
    import yaml

    def read(name):
        return yaml.safe_load((root/name).read_text())

    def workload(folder, name):
        docs = yaml.safe_load_all((root/f'k8s/{folder}/{name}.yaml').read_text())
        return next(d for d in docs if d and d['kind'] in ('StatefulSet', 'Deployment', 'Rollout')
                    and d['metadata']['name'] == name)

    def check(ok, description):
        if not ok:
            raise ValueError(f'Runtime drift: {description}')

    base = read('docker-compose.yml')['services']
    shared = read('compose.shared.yml')['services']
    services = set(base) | set(shared) | set(read('compose.monitoring.yml')['services'])
    check(set(SERVICES) <= services, 'missing Compose service')
    prepare = runpy.run_path(str(root/'scripts/prepare-runtime.py'))
    for name, expected in SPEC['apps'].items():
        obj = workload('apps', name)
        container = next(c for c in obj['spec']['template']['spec']['containers'] if c['name'] == name)
        probe = container['readinessProbe']['httpGet']
        check([probe['port'], probe['path']] == expected, name+' readiness')
        # Compose imports the deployed image by digest, independently of its mutable tag.
        source, local = prepare['image_refs'](name, container['image'])
        check(local == 'varavu/'+name+':'+source.split('@sha256:')[1], name+' image')
        check(name in base, name+' absent from Compose')
    for name, mount in SPEC['storage'].items():
        cache = name == 'paddle-model-cache'
        service = 'ocr-service' if cache else name
        obj = workload('apps' if cache else 'infrastructure', service)
        pod = obj['spec']['template']['spec']
        container = pod['containers'][0]
        if cache:
            volume = next(v['name'] for v in pod['volumes']
                          if v.get('persistentVolumeClaim', {}).get('claimName') == name)
        else:
            check(container['image'] == base[name]['image'] and '@sha256:' in container['image'],
                  name+' infrastructure digest')
            volume = obj['spec']['volumeClaimTemplates'][0]['metadata']['name']
            check(volume == 'data', name+' claim name')
        check(any(v['name'] == volume and v['mountPath'] == mount for v in container['volumeMounts']),
              name+' Kubernetes mount')
        check(f'/srv/varavu/{name}:{mount}:z' in shared[service]['volumes'], name+' Compose mount')
    for endpoint in CHECKS:
        port = endpoint.split('/')[0]
        check(any(f':{port}:' in mapping or mapping.endswith(':'+port)
                  for svc in base.values() for mapping in svc.get('ports', [])), endpoint+' port')
    render = runpy.run_path(str(root/'observability/prometheus/render-cloud.py'))['render']
    compose = render('https://example.grafana.net/api/prom/push', '1')['scrape_configs']
    kube = read('k8s/optional/grafana-cloud-cutover/canary-prometheus.yml')['scrape_configs']
    check({j['job_name'] for j in compose} == set(SPEC['targets']), 'Compose scrape jobs')
    check(set(SPEC['targets']) <= {j['job_name'] for j in kube}, 'K3s scrape jobs')
    for job in compose:
        name = job['job_name']
        if name in APPS:
            original = next(j for j in kube if j['job_name'] == name)
            check(job.get('metrics_path', '/metrics') == original.get('metrics_path', '/metrics'),
                  name+' metrics path')
    print(f'Parity OK for {len(APPS)} apps, {len(STORAGE)} mounts and {len(compose)} scrape jobs.')


if __name__ == '__main__':
    for item in {'storage': STORAGE, 'checks': CHECKS}[sys.argv[1]]:
        print(item)
