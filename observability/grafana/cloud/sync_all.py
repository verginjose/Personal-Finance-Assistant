#!/usr/bin/env python3
"""Sync repo Grafana dashboards and runtime-gated alerts to Grafana Cloud."""
import argparse
import getpass
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import import_cloud
import oci_rules
import runtime_rules

DEFAULT_URL = 'https://peacefulpenguin2735.grafana.net'
METRICS_UID = 'grafanacloud-prom'
LOKI_UID = 'grafanacloud-logs'


def build_desired_rules(org_id, existing_by_uid, *, oci_only=False):
    """Build updated alert payloads from repo sources while preserving live runtime gates."""
    desired = {}
    if not oci_only:
        for group in import_cloud.alerts(METRICS_UID, org_id, True, LOKI_UID):
            for rule in group['rules']:
                uid = rule['uid']
                if uid not in existing_by_uid or uid in runtime_rules.RETIRED:
                    continue
                live = existing_by_uid[uid]
                if live.get('annotations', {}).get('varavu_switch'):
                    candidate = runtime_rules.gated(rule, runtime_rules.platform(rule))
                    candidate['annotations']['varavu_switch'] = live['annotations']['varavu_switch']
                    candidate['folderUID'] = live['folderUID']
                    candidate['isPaused'] = live.get('isPaused', False)
                    if uid == runtime_rules.HEARTBEAT_RULE:
                        # Keep runtime_rules's custom heartbeat gate intact.
                        continue
                else:
                    candidate = rule
                    candidate['folderUID'] = live['folderUID']
                    candidate['isPaused'] = live.get('isPaused', False)
                desired[uid] = candidate

    for rule in oci_rules.rules(org_id):
        uid = rule['uid']
        if uid in existing_by_uid:
            rule['isPaused'] = existing_by_uid[uid].get('isPaused', False)
        desired[uid] = rule
    return desired


def rule_changed(live, candidate):
    keys = ('title', 'for', 'noDataState', 'labels', 'annotations', 'data', 'folderUID')
    return any(live.get(k) != candidate.get(k) for k in keys)


def sync(client, *, check=False, dashboards_only=False, alerts_only=False, oci_only=False):
    org_id = client.request('GET', '/api/org')['id']
    actions = []

    if not alerts_only:
        for filename in ('oci-dashboard.json', 'oci-data-dashboard.json', 'oci-logs-dashboard.json'):
            oci_dash = json.loads((HERE / filename).read_text())
            actions.append(('dashboard', 'varavu-oci', oci_dash['uid']))
            if not check:
                client.request('POST', '/api/dashboards/db',
                               {'dashboard': oci_dash, 'folderUid': 'varavu-oci', 'overwrite': True})
        if not oci_only:
            for dash in import_cloud.dashboards(METRICS_UID, None, LOKI_UID):
                actions.append(('dashboard', 'varavu-k3s', dash['uid']))
                if not check:
                    client.request('POST', '/api/dashboards/db',
                                   {'dashboard': dash, 'folderUid': 'varavu-k3s', 'overwrite': True})

    if not dashboards_only:
        existing = {r['uid']: r for r in client.request('GET', '/api/v1/provisioning/alert-rules')}
        desired = build_desired_rules(org_id, existing, oci_only=oci_only)
        for uid, candidate in desired.items():
            live = existing.get(uid)
            if live is not None and not rule_changed(live, candidate):
                continue
            method = 'PUT' if live is not None else 'POST'
            actions.append((f'alert:{method}', candidate['folderUID'], uid))
            if not check:
                payload = dict(candidate)
                for key in ('id', 'updated', 'provenance', 'version', 'record'):
                    payload.pop(key, None)
                endpoint = '/api/v1/provisioning/alert-rules' + (f'/{uid}' if method == 'PUT' else '')
                client.request(method, endpoint, payload)

    return actions


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default=os.getenv('GRAFANA_CLOUD_URL', DEFAULT_URL))
    parser.add_argument('--check', action='store_true', help='Preview changes without writing to Grafana Cloud')
    parser.add_argument('--dashboards-only', action='store_true', help='Sync dashboards only')
    parser.add_argument('--alerts-only', action='store_true', help='Sync alert rules only')
    parser.add_argument('--oci-only', action='store_true', help='Sync OCI dashboard and OCI alerts only')
    args = parser.parse_args(argv)
    if args.dashboards_only and args.alerts_only:
        parser.error('Choose at most one of --dashboards-only and --alerts-only')

    token = os.getenv('GRAFANA_CLOUD_ADMIN_TOKEN') or getpass.getpass('Grafana service account token: ')
    if not token.strip():
        raise SystemExit('Empty Grafana Cloud token')
    client = import_cloud.Grafana(args.url, token.strip())
    actions = sync(client, check=args.check, dashboards_only=args.dashboards_only,
                   alerts_only=args.alerts_only, oci_only=args.oci_only)
    prefix = '[check] ' if args.check else ''
    for kind, folder, uid in actions:
        print(f'{prefix}{kind} {folder}/{uid}')
    if not actions:
        print('Grafana Cloud is already up to date.')
    else:
        verb = 'Planned' if args.check else 'Synced'
        print(f'{verb} {len(actions)} Grafana Cloud item(s).')


if __name__ == '__main__':
    main()
