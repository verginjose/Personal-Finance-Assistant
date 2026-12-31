"""Provision OCI alerts and migrate their critical labels to the existing PagerDuty route."""
import argparse
import getpass
import json
import os
import urllib.parse
import urllib.request

STACK = 'https://peacefulpenguin2735.grafana.net'
FOLDER = 'varavu-oci'
API = '/api/v1/provisioning/alert-rules'
SAMPLE = 'max(oci_varavu_container_sample_seconds{runtime="oci"})'
FRESH = f'(time() - {SAMPLE} < 180)'


class Grafana:
    def __init__(self, url, token):
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme != 'https' or not parsed.hostname or not parsed.hostname.endswith('.grafana.net'):
            raise ValueError(f'Expected an https://*.grafana.net URL, got {url!r}')
        if parsed.username or parsed.password or parsed.path not in ('', '/'):
            raise ValueError(f'Unexpected credentials or path in Grafana URL: {url!r}')
        self.base = f'https://{parsed.hostname}'
        self.token = token

    def request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={
                'Authorization': f'Bearer {self.token}',
                'Content-Type': 'application/json',
                'Accept': 'application/json',
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode() or '{}')


def rules(org_id):
    specs = [
        ('https', 'Public API unavailable',
         '1 - max(oci_varavu_https_up{runtime="oci"})', '5m', 'critical'),
        ('containers', 'Container unavailable while HTTPS is healthy',
         '(1 - min(oci_varavu_container_up{runtime="oci"})) and on() '
         '(max(oci_varavu_https_up{runtime="oci"}) == 1)', '10m', 'critical'),
        ('disk', 'Less than 5 GiB of disk space free',
         '5368709120 - min(oci_varavu_disk_available_bytes{runtime="oci"})', '15m', 'warning'),
        ('monitor', 'Telemetry missing',
         f'(time() - {SAMPLE} - 180) or vector(1)', '10m', 'warning'),
    ]
    for key, description, expr, delay, severity in specs:
        query_expr = expr if key == 'monitor' else f'({expr}) and on() {FRESH}'
        yield {
            'uid': 'oci-varavu-' + key,
            'orgID': org_id,
            'folderUID': FOLDER,
            'ruleGroup': 'oci-health',
            'title': 'OCI · ' + description,
            'condition': 'C',
            'noDataState': 'OK',
            'execErrState': 'Error',
            'for': delay,
            'isPaused': False,
            'labels': {
                'runtime': 'oci',
                'severity': severity,
                'category': 'pods' if severity == 'critical' else 'availability',
            },
            'annotations': {
                'summary': description,
                'description': STACK + '/d/varavu-oci-overview',
            },
            'data': [
                {
                    'refId': 'A',
                    'relativeTimeRange': {'from': 300, 'to': 0},
                    'datasourceUid': 'grafanacloud-prom',
                    'model': {
                        'expr': query_expr,
                        'instant': True,
                        'intervalMs': 1000,
                        'maxDataPoints': 43200,
                        'refId': 'A',
                    },
                },
                {
                    'refId': 'C',
                    'relativeTimeRange': {'from': 300, 'to': 0},
                    'datasourceUid': '__expr__',
                    'model': {
                        'type': 'threshold',
                        'expression': 'A',
                        'refId': 'C',
                        'conditions': [
                            {
                                'evaluator': {'params': [0], 'type': 'gt'},
                                'operator': {'type': 'and'},
                                'query': {'params': ['C']},
                                'reducer': {'params': [], 'type': 'last'},
                                'type': 'query',
                            }
                        ],
                    },
                },
            ],
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    if not parser.parse_args().apply:
        for rule in rules(1):
            print(rule['title'], rule['for'], rule['labels']['severity'])
        return
    token = os.getenv('GRAFANA_CLOUD_ADMIN_TOKEN') or getpass.getpass('Grafana service account token: ')
    client = Grafana(STACK, token)
    client.request('GET', '/api/folders/'+FOLDER)
    existing = {r['uid']: r for r in client.request('GET', API)}
    for rule in rules(client.request('GET', '/api/org')['id']):
        uid = rule['uid']
        if uid not in existing:
            client.request('POST', API, rule)
        result = client.request('GET', API+'/'+uid)
        if (result['folderUID'] != FOLDER or result['labels'].get('runtime') != 'oci'
                or result['data'][0]['model']['expr'] != rule['data'][0]['model']['expr']
                or result.get('isPaused')):
            raise SystemExit('Review existing rule '+uid)
        expected = rule['labels']
        # Only migrate the original OCI critical labels. Preserve live queries,
        # durations, annotations and additional user labels.
        if (expected['severity'] == 'critical' and result['ruleGroup'] == 'oci-health'
                and result['labels'].get('severity') == 'critical'
                and result['labels'].get('category') == 'availability'):
            result['labels']['category'] = expected['category']
            for field in ('id', 'updated', 'provenance', 'version', 'record'):
                result.pop(field, None)
            client.request('PUT', API+'/'+uid, result)
            result = client.request('GET', API+'/'+uid)
        if any(result['labels'].get(k) != v for k, v in expected.items()):
            raise SystemExit('Unexpected routing labels for '+uid)
        print('Verified', uid, expected['category'], expected['severity'])


if __name__ == '__main__':
    main()
