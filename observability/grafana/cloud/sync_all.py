#!/usr/bin/env python3
"""Sync repo OCI Grafana dashboards and alerts to Grafana Cloud."""
import argparse
import getpass
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import oci_rules

DEFAULT_URL = 'https://peacefulpenguin2735.grafana.net'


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


def build_desired_rules(org_id, existing_by_uid):
    """Build updated OCI alert payloads from repo sources while preserving live pause state."""
    desired = {}
    for rule in oci_rules.rules(org_id):
        uid = rule['uid']
        if uid in existing_by_uid:
            rule['isPaused'] = existing_by_uid[uid].get('isPaused', False)
        desired[uid] = rule
    return desired


def rule_changed(live, candidate):
    keys = ('title', 'for', 'noDataState', 'labels', 'annotations', 'data', 'folderUID')
    return any(live.get(k) != candidate.get(k) for k in keys)


def sync(client, *, check=False, dashboards_only=False, alerts_only=False, oci_only=True):
    org_id = client.request('GET', '/api/org')['id']
    actions = []

    if not alerts_only:
        for filename in ('oci-dashboard.json', 'oci-data-dashboard.json', 'oci-logs-dashboard.json'):
            oci_dash = json.loads((HERE / filename).read_text())
            actions.append(('dashboard', 'varavu-oci', oci_dash['uid']))
            if not check:
                client.request('POST', '/api/dashboards/db',
                               {'dashboard': oci_dash, 'folderUid': 'varavu-oci', 'overwrite': True})

    if not dashboards_only:
        existing = {r['uid']: r for r in client.request('GET', '/api/v1/provisioning/alert-rules')}
        desired = build_desired_rules(org_id, existing)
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
    parser.add_argument('--oci-only', action='store_true', help='Sync OCI dashboards and alerts (default)')
    args = parser.parse_args(argv)
    if args.dashboards_only and args.alerts_only:
        parser.error('Choose at most one of --dashboards-only and --alerts-only')

    token = os.getenv('GRAFANA_CLOUD_ADMIN_TOKEN') or getpass.getpass('Grafana service account token: ')
    if not token.strip():
        raise SystemExit('Empty Grafana Cloud token')
    client = Grafana(args.url, token.strip())
    actions = sync(client, check=args.check, dashboards_only=args.dashboards_only,
                   alerts_only=args.alerts_only)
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
