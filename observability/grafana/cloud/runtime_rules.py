"""Runtime-aware dashboards and Grafana-managed rules for one Varavu host."""
import argparse
import copy
import getpass
import json
import os
from pathlib import Path

from import_cloud import Grafana, FOLDER_UID

FOLDERS = {'shared': FOLDER_UID, 'compose': 'varavu-compose', 'k3s': 'varavu-k3s'}
DS = 'grafanacloud-prom'
# Legacy K3s has no runtime label. Match only the known self-scrape.
def heartbeat(runtime):
    label = 'runtime="compose"' if runtime == 'compose' else 'runtime=~"k3s|"'
    up = 'up{job="prometheus",instance="127.0.0.1:9090",' + label + '}'
    return f'(max(({up} == 1) and (time() - timestamp({up}) < 100)) or vector(0))'


C, K = heartbeat('compose'), heartbeat('k3s')
TOTAL = f'({C} + {K})'
ACTIVE = {'compose': f'({C} == 1 unless on() {K} == 1)',
          'k3s': f'({K} == 1 unless on() {C} == 1)', 'shared': f'({TOTAL} == 1)'}
# On this development laptop, silence is expected during sleep and shutdown.
HEARTBEAT_RULE = 'pfa-cloud-collector-missing'
RETIRED = {'pfa-cloud-logs-volume-low', 'pfa-cloud-metrics-volume-low'}
DEPENDENT = {'pfa-laptop-collector', 'pfa-laptop-nvme-stale', 'pfa-backup-overdue',
             'pfa-web-down', 'pfa-laptop-power', 'pfa-laptop-cpu-load',
             'pfa-cloud-remote-write-lag'}
KUBE = {'pfa-target-down', 'pfa-istio-routing', 'pfa-istio-missing', 'pfa-synthetic-overdue',
        'pfa-log-errors-spike'}
CONTAINERS = 'varavu_container_up{runtime="compose"}'
STAMP = 'varavu_container_sample_seconds{runtime="compose"}'
FRESH = f'(time() - max({STAMP}) < 100)'
MEM = 'varavu_container_memory_bytes{runtime="compose"}'
LIMIT = 'varavu_container_limit_bytes{runtime="compose"}'
CPU = 'rate(varavu_container_cpu_seconds_total{runtime="compose"}[3m])'
RESTARTS = 'increase(varavu_container_restarts_total{runtime="compose"}[10m])'


def platform(rule):
    uid = rule['uid']
    if uid.startswith('varavu-compose-'):
        return 'compose'
    if uid in KUBE or uid.startswith('pfa-cloud-loki-') or rule['ruleGroup'] == 'production-pods':
        return 'k3s'
    return 'shared'


def host_signal(uid):
    # These shared rules were ungated in migration v1.
    return (uid not in DEPENDENT and uid != HEARTBEAT_RULE
            and uid.startswith(('pfa-laptop-', 'pfa-web-', 'pfa-backup-', 'pfa-cloud-'))
            and not uid.startswith('pfa-cloud-loki-'))


def gated(rule, runtime):
    rule = copy.deepcopy(rule)
    rule['folderUID'] = FOLDERS[runtime]
    rule['labels']['runtime'] = runtime
    query = rule['data'][0]
    gate = ACTIVE[runtime]
    if host_signal(rule['uid']):
        # Host faults still matter during an overlap.
        gate = f'({TOTAL} > 0)'
    if rule['uid'] == 'pfa-cloud-loki-missing':
        # LogQL cannot join a PromQL vector. Gate its numeric result with
        # Grafana math before the existing threshold is evaluated.
        rule['data'][1:1] = [
            {'refId':'R','datasourceUid':DS,'relativeTimeRange':{'from':300,'to':0},
             'model':{'refId':'R','expr':f'({gate}) or vector(0)','instant':True,'range':False}},
            {'refId':'G','datasourceUid':'__expr__','relativeTimeRange':{'from':0,'to':0},
             'model':{'refId':'G','type':'math','expression':'$A * $R',
                      'datasource':{'uid':'__expr__','type':'__expr__'}}}]
        rule['data'][-1]['model']['expression'] = 'G'
    else:
        expr = query['model']['expr']
        if rule['uid'] == 'pfa-redis-memory':
            expr += f' or max(100 * {MEM[:-1]},service="redis"}} / ({LIMIT[:-1]},service="redis"}} > 0))'
        if rule['noDataState'] == 'Alerting':
            # Missing input on the selected platform must still breach.
            ev = rule['data'][-1]['model']['conditions'][0]['evaluator']
            assert ev['type'] in ('gt','lt')
            missing = ev['params'][0] + (1 if ev['type'] == 'gt' else -1)
            expr = f'({expr}) or on() vector({missing})'
        query['model']['expr'] = f'({expr}) and on() {gate}'
    rule['noDataState'] = 'OK'
    return rule


TEST_LABELS = '{runtime="compose",job="workload-state",namespace="pfa",cronjob="cluster-test"}'
TEST_AGE = (f'time() - max(kube_cronjob_status_last_successful_time{TEST_LABELS} '
            f'or kube_cronjob_created{TEST_LABELS})')


def additions(template):
    down = ' or '.join(f'absent(up{{runtime="compose",job="{name}"}})' for name in
                       ('edge-router','auth-service','command-service','query-service','ocr-service',
                        'rabbitmq','postgres-health','laptop'))
    for key, title, expr, threshold, delay, severity in [
        ('conflict', 'Both Varavu runtimes reporting', TOTAL, 1, '2m', 'critical'),
        ('compose-collector', 'Compose container collector stale',
         f'(time() - max({STAMP})) or vector(999)', 100, '2m', 'critical'),
        ('compose-down', 'Compose container unavailable', f'(1 - {CONTAINERS}) and on() {FRESH}', 0, '5m', 'critical'),
        ('compose-target', 'Compose scrape unavailable', '(1 - up{runtime="compose"}) or '+down, 0, '2m', 'critical'),
        ('compose-synthetic-overdue', 'Compose Cluster Test failed or overdue',
         TEST_AGE, 2700, '1m', 'warning'),
        ('compose-restarts', 'Compose repeated restarts', RESTARTS, 2, '1m', 'warning'),
        ('compose-memory', 'Compose memory above 85% of limit', f'100 * {MEM} / ({LIMIT} > 0)', 85, '5m', 'warning'),
        ('compose-cpu', 'Compose sustained CPU above one core', CPU, 1, '5m', 'warning')]:
        r = copy.deepcopy(template)
        r.update(uid='varavu-'+key, title=title, ruleGroup='runtime-health',
                 labels={'category':'pods','severity':severity}, annotations={'summary':title},
                 noDataState='OK', isPaused=False)
        r['for'] = delay
        r['data'][0]['model']['expr'] = expr
        r['data'][-1]['model']['conditions'][0]['evaluator'] = {'type':'gt','params':[threshold]}
        if key == 'compose-synthetic-overdue':
            r['labels']['category'] = 'application'
            r['annotations']['description'] = (
                'No successful journey within 45 minutes. Check journalctl -u varavu-cluster-test.service.')
        if key == 'conflict':
            r['labels']['runtime'] = 'shared'
            yield r
        else:
            yield gated(r, 'compose')


def dashboards():
    for runtime, title, panels in [
        ('shared','Varavu — Active runtime',[
            ('Compose heartbeat',C,'','short'), ('K3s heartbeat',K,'','short'),
            ('Reporting runtimes · expected 1',TOTAL,'','short'),
            ('Scrape health','up{runtime="compose"} and on() '+ACTIVE['compose']+
             ' or up{runtime=~"k3s|"} and on() '+ACTIVE['k3s'],'{{job}}','short')]),
    ]:
        ds = {'type':'prometheus','uid':DS}
        dash = {'uid':'varavu-runtime-'+runtime,'title':title,'schemaVersion':39,'refresh':'30s',
                'time':{'from':'now-3h','to':'now'},'panels':[]}
        for i,(name,expr,legend,unit) in enumerate(panels):
            stat = i < 3
            dash['panels'].append({'id':i+1,'title':name,'type':'stat' if stat else 'timeseries',
                'datasource':ds, 'fieldConfig':{'defaults':{'unit':unit},'overrides':[]},
                'gridPos':{'x':8*i if stat else 12*((i-3)%2),'y':0 if stat else 5+8*((i-3)//2),
                           'w':8 if stat else (24 if len(panels)==4 else 12),'h':5 if stat else 8},
                'targets':[{'refId':'A','expr':expr,'legendFormat':legend,'instant':stat,
                            'range':not stat,'datasource':ds}]})
        yield {'folderUid':FOLDERS[runtime],'dashboard':dash}


    from compose_dashboards import render
    yield from render()


def migrate(old, loki_uid='grafanacloud-logs'):
    rule = copy.deepcopy(old)
    if rule['uid'] == HEARTBEAT_RULE:
        # The forwarder emits every five minutes. Require continuing evidence
        # beyond the six-minute lookback so a final log cannot page on shutdown.
        rule['for'] = '10m'
        rule['noDataState'] = 'OK'
        rule['annotations'].update(summary='Metrics stopped while logs are still arriving',
                                   description='Check Prometheus and remote write on the active runtime.')
        rule['labels'].update(category='pods', runtime='shared')
        rule['data'][0]['model']['expr'] = f'1 - {TOTAL}'
        rule['data'][1:1] = [
            {'refId': 'L', 'datasourceUid': loki_uid,
             'relativeTimeRange': {'from': 360, 'to': 0},
             'model': {'refId': 'L', 'queryType': 'instant',
                       'expr': 'sum(count_over_time({service=~"varavu-forwarder|vector-heartbeat"}[6m])) or vector(0)'}},
            {'refId': 'G', 'datasourceUid': '__expr__',
             'relativeTimeRange': {'from': 0, 'to': 0},
             'model': {'refId': 'G', 'type': 'math', 'expression': '$A * ($L > 0)',
                       'datasource': {'uid': '__expr__', 'type': '__expr__'}}}]
        rule['data'][-1]['model']['expression'] = 'G'
        return rule
    return gated(rule, platform(rule))


def plan(client):
    from import_cloud import alerts
    groups = list(alerts(DS, 1, True, 'loki'))
    ids = [r['uid'] for g in groups for r in g['rules']]
    existing = {r['uid']:r for r in client.request('GET','/api/v1/provisioning/alert-rules')
                if r['uid'] in ids or r['uid'] in RETIRED or r['uid'].startswith('varavu-')}
    if set(ids) - existing.keys():
        raise ValueError('Missing managed rules: '+str(set(ids)-existing.keys()))
    for folder in FOLDERS.values():
        client.request('GET','/api/folders/'+folder)
    changes = []
    for uid in sorted(RETIRED & existing.keys()):
        old = existing[uid]
        if old['folderUID'] not in (FOLDER_UID, FOLDERS['k3s']) or old['ruleGroup'] != 'cloud-collector':
            raise ValueError('Unexpected retired rule location: '+uid)
        changes.append(('DELETE', copy.deepcopy(old)))
    for uid in ids:
        old = existing[uid]
        if old['folderUID'] not in (FOLDER_UID,FOLDERS[platform(old)]):
            raise ValueError('Unexpected folder for '+uid)
        version = 'v2' if uid in DEPENDENT or host_signal(uid) else 'v1'
        if uid == HEARTBEAT_RULE:
            version = 'v4'
        previous = old.get('annotations',{}).get('varavu_switch')
        if previous == version:
            continue
        if previous not in (None, 'v1') and not (uid == HEARTBEAT_RULE and previous in ('v2', 'v3')):
            raise ValueError('Unexpected migration version for '+uid)
        if old['data'][0]['datasourceUid'] != DS and uid != 'pfa-cloud-loki-missing':
            raise ValueError('Unexpected datasource for '+uid)
        if len(old['data']) != 2 or old['data'][0]['refId']!='A' or old['condition']!='C':
            raise ValueError('Unexpected query layout for '+uid)
        rule = migrate(old, existing['pfa-cloud-loki-missing']['data'][0]['datasourceUid'])
        rule['annotations']['varavu_switch'] = version
        changes.append(('PUT',rule))
    template = next(r for r in groups[-1]['rules'] if r['uid']=='pfa-cloud-collector-missing')
    template['orgID'] = existing[ids[0]].get('orgID') or client.request('GET','/api/org')['id']
    for rule in additions(template):
        uid = rule['uid']
        if uid in existing:
            if existing[uid]['folderUID'] != rule['folderUID'] or existing[uid]['ruleGroup'] != 'runtime-health':
                raise ValueError('UID collision: '+uid)
            old = existing[uid]
            if uid == 'varavu-compose-down' and old['for'] in ('2m', '2m0s', '120s'):
                changes.append(('PUT', dict(old, **{'for': rule['for']})))
            continue
        changes.insert(0,('POST',rule))
    return existing, changes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--dashboards',action='store_true')
    parser.add_argument('--url',default='https://peacefulpenguin2735.grafana.net')
    args=parser.parse_args()
    if args.dashboards:
        print(json.dumps(list(dashboards())))
        return
    token = os.environ.get('GRAFANA_CLOUD_ADMIN_TOKEN')
    if not token:
        token = getpass.getpass('Grafana service account token: ')
    if not token:
        raise SystemExit('Missing token')
    client=Grafana(args.url,token)
    existing, changes=plan(client)
    for method, rule in changes:
        print(method,rule['folderUID'],rule['title'])
    if not args.apply or not changes:
        return
    # Only transition live rules once the replacement data has reached Grafana.
    from urllib.parse import urlencode
    check = (f'count({CONTAINERS}) == 15 and on() {FRESH} and on() {ACTIVE["compose"]} '
             'and on() (up{job="laptop",runtime="compose"} == 1)')
    result = client.request('GET','/api/datasources/proxy/uid/'+DS+'/api/v1/query?'+urlencode({'query':check}))
    import time
    for _ in range(18):
        if result['data']['result']:
            break
        time.sleep(5)
        result = client.request('GET','/api/datasources/proxy/uid/'+DS+'/api/v1/query?'+urlencode({'query':check}))
    if not result['data']['result']:
        raise SystemExit('Compose host and container metrics are not fresh. Retry after they reach Grafana.')
    from datetime import datetime, timezone
    path=Path.home()/'.local/state/varavu'/datetime.now(timezone.utc).strftime('before-alerts-%Y%m%dT%H%M%SZ.json')
    path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    with path.open('x') as f:
        json.dump(existing,f,indent=2)
    print('Previous rules saved at',path)
    for method,rule in changes:
        for key in ('id','updated','provenance','version','record'):
            rule.pop(key,None)
        endpoint='/api/v1/provisioning/alert-rules'
        if method in ('PUT', 'DELETE'):
            endpoint+='/'+rule['uid']
        print('Applying',rule['uid'],flush=True)
        client.request(method,endpoint,None if method == "DELETE" else rule)
    _, remaining=plan(client)
    for method,rule in changes:
        if method == 'DELETE':
            continue
        readback=client.request('GET','/api/v1/provisioning/alert-rules/'+rule['uid'])
        if (readback['annotations'].get('varavu_switch') != rule['annotations'].get('varavu_switch')
                or readback['data'][0]['model']['expr'] != rule['data'][0]['model']['expr']
                or readback['noDataState'] != rule['noDataState']
                or (rule['uid'] == HEARTBEAT_RULE and (
                    readback['for'] not in ('10m', '10m0s', '600s')
                    or readback['data'][1]['model']['expr'] != rule['data'][1]['model']['expr']
                    or readback['data'][2]['model']['expression'] != '$A * ($L > 0)'
                    or readback['data'][-1]['model']['expression'] != 'G'))):
            raise SystemExit('Unexpected runtime alert configuration: '+rule['uid'])
        if readback['folderUID']!=rule['folderUID'] or readback.get('isPaused',False)!=rule.get('isPaused',False):
            raise SystemExit('Unexpected folder or pause state: '+rule['uid'])
    if remaining:
        raise SystemExit('Some changes were not saved. Rerun the plan.')
    print('Verified managed runtime rules.')


if __name__ == '__main__':
    os.umask(0o077)
    main()
