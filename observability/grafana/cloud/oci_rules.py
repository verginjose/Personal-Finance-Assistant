"""Provision OCI alerts and migrate their critical labels to the existing PagerDuty route."""
import argparse
import copy
import getpass
import os

from import_cloud import Grafana, alerts

STACK = 'https://peacefulpenguin2735.grafana.net'
FOLDER = 'varavu-oci'
API = '/api/v1/provisioning/alert-rules'
SAMPLE = 'max(oci_varavu_container_sample_seconds{runtime="oci"})'
FRESH = f'(time() - {SAMPLE} < 180)'


def rules(org_id):
    template = next(rule for group in alerts('grafanacloud-prom', org_id, True)
                    for rule in group['rules'] if rule['uid'] == 'pfa-cloud-collector-missing')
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
        rule = copy.deepcopy(template)
        rule.update(uid='oci-varavu-'+key, folderUID=FOLDER, ruleGroup='oci-health',
                    title='OCI · '+description, noDataState='OK',
                    labels={'runtime': 'oci', 'severity': severity, 'category': 'pods' if severity == 'critical' else 'availability'},
                    annotations={'summary': description, 'description': STACK+'/d/varavu-oci-overview'})
        rule['for'] = delay
        rule['data'][0]['model']['expr'] = expr if key == 'monitor' else f'({expr}) and on() {FRESH}'
        yield rule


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
