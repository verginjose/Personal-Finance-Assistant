"""Emit promtool test rules for the actual canary queries. See README.md."""
from pathlib import Path
import yaml

root = Path(__file__).resolve().parents[2]
template = yaml.safe_load((root / 'k8s/apps/canary-analysis.yaml').read_text())
queries = [metric['provider']['prometheus']['query']
           .replace('{{args.service}}', 'query-service').replace('{{args.revision}}', 'new')
           for metric in template['spec']['metrics'] if 'prometheus' in metric['provider']]


def series(metric, label, step, revision='new', source='edge-router'):
    labels = ('job="istio-proxy",reporter="destination",destination_app="query-service",'
              f'revision="{revision}",source_app="{source}",{label}')
    return {'series': metric + '{' + labels + '}', 'values': f'0+0x5 {step}+0x35 {2 * step}+0x12'}


def scenario(name, good, bad, slow, expected):
    requests = 'istio_requests_total'
    bucket = 'istio_request_duration_milliseconds_bucket'
    total = good + bad
    samples = [
        series(requests, 'response_code="200"', good),
        series(requests, 'response_code="500"', 100, revision='stable'),
        series(requests, 'response_code="200"', 100, source='unknown'),
        series(bucket, 'le="500"', 0 if slow else total),
        series(bucket, 'le="1000"', total),
        series(bucket, 'le="+Inf"', total),
    ]
    if bad:
        samples.append(series(requests, 'response_code="500"', bad))
    tests = [{'expr': query, 'eval_time': '270s',
              'exp_samples': [] if value is None else [{'labels': '{}', 'value': value}]}
             for query, value in zip(queries, expected)]
    return {'name': name, 'interval': '5s', 'input_series': samples, 'promql_expr_test': tests}


print(yaml.safe_dump({'evaluation_interval': '5s', 'tests': [
    scenario('healthy', 10, 0, False, [0, 475]),
    scenario('errors', 9, 1, False, [0.1, 475]),
    scenario('slow', 10, 0, True, [0, 975]),
    scenario('two five-request bursts', 5, 0, False, [0, 475]),
    scenario('below minimum', 4, 0, False, [None, None]),
    scenario('sparse', 1, 0, False, [None, None]),
    scenario('no traffic', 0, 0, False, [None, None]),
]}))
