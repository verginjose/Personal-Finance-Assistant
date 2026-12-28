"""Render the Compose folder using the same source panels as K3s."""
import json
import re

from import_cloud import dashboards
from runtime_rules import DS, FOLDERS, CPU, MEM, LIMIT, RESTARTS, CONTAINERS, FRESH, STAMP

PROM = {'uid': DS, 'type': 'prometheus'}
APPS = 'frontend|edge-router|auth-service|command-service|query-service|ocr-service'
NAME = 'Varavu Compose · '
NAV = [('Overview','overview'), ('System health','health'), ('Containers','containers'),
       ('Laptop','laptop'), ('Investigation','logs'), ('Metrics delivery','delivery')]


def uid(key):
    return 'varavu-runtime-compose' if key == 'containers' else 'varavu-compose-' + key


def scoped(expr):
    return re.sub(r'\{(?!runtime=)', '{runtime="compose",', expr)


def panel(pid, title, expr, unit, x, y, w=12, legend='', stat=False):
    return dict(id=pid,title=title,type='stat' if stat else 'timeseries',datasource=PROM,
                gridPos=dict(x=x,y=y,w=w,h=4 if stat else 8),
                fieldConfig={'defaults':{'unit':unit},'overrides':[]},
                targets=[dict(refId='A',datasource=PROM,expr=expr,legendFormat=legend,
                              instant=stat,range=not stat)])


def source(dash):
    panels = {}
    for p in dash['panels']:
        panels[p['id']] = p
        p['targets'] = [t for t in p.get('targets',[]) if 'ocr_job_' not in t.get('expr','')]
        for t in p['targets']:
            if 'expr' in t:
                t['expr'] = scoped(t['expr']).replace('$__rate_interval','3m')
    return panels


def grid(spec):
    return [panel(i+1,title,expr,unit,6*i if i<4 else 12*(i%2),
                  0 if i<4 else 4+8*((i-4)//2),6 if i<4 else 12,legend,i<4)
            for i,(title,expr,unit,legend) in enumerate(spec)]


def render():
    src = {d['uid']:d for d in dashboards(DS,loki_uid='grafanacloud-logs')}
    overview = source(src['finance-assistant'])
    errors = 'sum by (job) (increase(http_server_requests_seconds_count{runtime="compose",status=~"5.."}[5m]))'
    overview[1]['description']='Each backend counts once when its scrape succeeds.'
    p99 = overview[11]['targets'][0]
    p99['expr'] = p99['expr'].replace('> 1)', '> 0)')
    overview[11]['description']='Gateway p99 in milliseconds over three minutes with traffic. Estimates vary at low request volumes.'
    zeros = ' or on(job) (0 * max by(job) (http_server_requests_seconds_count{runtime="compose"}))'
    overview[7]['targets'][0]['expr'] += zeros
    errors += zeros
    panels = {'overview': [overview[i] for i in (1,2,3,11,6,7,8)]}
    panels['overview'].extend([
        panel(30,'Public routes · 1 is up','laptop_website_up{runtime="compose"}','short',0,20,12,'{{path}}'),
        panel(31,'Gateway traffic by response code','sum by (code) (rate(traefik_entrypoint_requests_total{runtime="compose"}[3m]))','reqps',12,20,12,'HTTP {{code}}')])
    for pid in (15, 13, 14):
        test = overview[pid]
        test['gridPos']['y'] += 8
        panels['overview'].append(test)
    overview[15].update(title='Cluster Test schedule',
                        description='Compose timer status from the host sampler. Times are in seconds.')
    overview[15]['transformations'][1]['options']['excludeByName']['runtime'] = True
    overview[13].update(title='Cluster Test · age since success or startup',
                        description='Uses the Compose session start until the first successful journey.')
    overview[14]['description'] = 'Within 45 minutes of a successful run or Compose startup.'
    h = source(src['pfa-health'])
    app = f'varavu_container_up{{runtime="compose",service=~"{APPS}"}}'
    infra = app.replace('service=~','service!~')
    redis = '100 * varavu_container_memory_bytes{service="redis"} / (varavu_container_limit_bytes{service="redis"} > 0)'
    for i,title,expr in [
            (2,'Application containers down',f'sum(1 - {app}) and on() {FRESH}'),
            (3,'Infrastructure containers down',f'sum(1 - {infra}) and on() {FRESH}'),
            (4,'Scrape health · all nine targets','(min(up{runtime="compose"}) and on() (count(up{runtime="compose"}) == 9)) or vector(0)'),
            (7,'Redis · container memory limit', scoped(redis)),
            (11,'Container restarts · 15m', 'sum(increase(varavu_container_restarts_total{runtime="compose"}[15m]))')]:
        h[i].update(title=title,description='')
        h[i]['targets'][0]['expr']=expr
    h[20]=panel(20,'Streaming replicas','pfa_postgres_streaming_replicas{runtime="compose"}','short',18,16,6,stat=True)
    for i in (21,22):
        h[i]['options']['alertInstanceLabelFilter']=h[i]['options']['alertInstanceLabelFilter'].replace('}',',runtime=~"compose|shared"}')
    h[23]=panel(23,'Application containers · 1 is up',app,'short',0,28,12,'{{service}}')
    h[24]=panel(24,'Prometheus targets · 1 is up','up{runtime="compose"}','short',12,28,12,'{{job}}')
    panels['health']=list(h.values())
    panels['laptop']=list(source(src['pfa-laptop']).values())
    laptop=src['pfa-laptop']['templating']
    v=laptop['list'][0]
    v['definition']=v['query']['query']=scoped(v['definition'])
    legend='{{service}}'
    panels['containers']=grid([
        ('Running / healthy',f'sum({CONTAINERS}) and on() {FRESH}','short',''),
        ('CPU cores',f'sum({CPU})','short',''),
        ('Working set',f'sum({MEM})','bytes',''),
        ('Restarts · 1 hour',f'sum({RESTARTS.replace("10m","1h")})','short',''),
        ('Container status · 1 is up',CONTAINERS,'short',legend),
        ('Memory · % of configured limit',f'100 * {MEM} / ({LIMIT} > 0)','percent',legend),
        ('CPU cores by service',CPU,'short',legend),
        ('Memory by service',MEM,'bytes',legend),
        ('Restarts · 10 minutes',RESTARTS,'short',legend),
        ('CPU · % of one core',f'100 * {CPU}','percent',legend)])
    write='prometheus_remote_storage_'
    def remote(metric):
        return write+metric+'{runtime="compose"}'
    panels['delivery']=grid([
        ('Targets up','sum(up{runtime="compose"})','short',''),
        ('Sampler age',f'time() - max({STAMP})','s',''),
        ('Samples pending',f'sum({remote("samples_pending")})','short',''),
        ('Last sent · age',f'time() - max({remote("queue_highest_sent_timestamp_seconds")})','s',''),
        ('Remote write · samples per second',f'sum(rate({remote("samples_total")}[3m]))','short','Sent'),
        ('Failed samples · 5 minutes',f'sum(increase({remote("samples_failed_total")}[5m]))','short','Failed'),
        ('Retries · 5 minutes',f'sum(increase({remote("samples_retried_total")}[5m]))','short','Retries'),
        ('Dropped samples by reason · 5 minutes',f'sum by (reason) (increase({remote("samples_dropped_total")}[5m]))','short','{{reason}}')])
    logs=src['logs-explorer']
    for p in logs['panels']:
        p['gridPos']['y']+=11
        for t in p['targets']:
            t['expr']=t['expr'].replace('namespace=~".+"','runtime="compose"')
    for v in logs['templating']['list']:
        if isinstance(v.get('query'),dict):
            v['query']['stream']='{runtime="compose"}'
    panels['logs']=[
        panel(50,'Backend 5xx · 5 minutes',errors,'short',0,0,12,'{{job}}'),
        panel(51,'Restarts · 10 minutes',RESTARTS,'short',12,0,12,legend),
        dict(id=52,title='Container logs',type='text',gridPos=dict(x=0,y=8,w=24,h=3),
             options={'mode':'markdown','content':'[Open Portainer](https://portainer.verginjose.cloud) → Containers → Logs. The panels below require Loki streams labeled `runtime="compose"`. Empty panels do not confirm zero errors.'}),
        *logs['panels']]
    for title,key in NAV:
        dash=dict(uid=uid(key),title=NAME+title,schemaVersion=39,refresh='30s',
                  tags=['varavu','compose'],time={'from':'now-3h','to':'now'},
                  panels=panels[key],templating={'laptop':laptop,'logs':logs['templating']}.get(key,{'list':[]}),
                  links=[dict(title=t,type='link',url='/d/'+uid(k),keepTime=True,includeVars=False)
                         for t,k in NAV if k!=key])
        for p in dash['panels']:
            defaults = p.get('fieldConfig',{}).get('defaults',{})
            for link in defaults.get('links',[]):
                for old,new in [('pfa-pods','containers'),('pfa-laptop','laptop'),('pfa-health','health'),
                                ('finance-assistant','overview'),('logs-explorer','logs')]:
                    link['url']=link['url'].replace('/d/'+old,'/d/'+uid(new))
        yield {'folderUid':FOLDERS['compose'],'dashboard':dash}


if __name__=='__main__':
    print(json.dumps(list(render()),ensure_ascii=False))
