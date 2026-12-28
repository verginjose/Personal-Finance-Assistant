"""Bounded OCI journey using the shared Cluster Test with a dedicated test user."""
import contextlib
import http.client
import json
import os
from pathlib import Path
import runpy
import sys
import time

root = Path(__file__).resolve().parent
os.environ['TARGET_URL'] = 'http://127.0.0.1:3001'
os.environ['SEED'] = (Path(os.environ['CREDENTIALS_DIRECTORY'])/'seed').read_text().strip()
if not os.environ['SEED']:
    raise SystemExit('Missing OCI test seed')
test = runpy.run_path(str(root/'check.py'))
client = test['Client']('oci-primary')
if sys.argv[1:] == ['--registration']:
    # The installer enters the router network namespace for this one request.
    connection = http.client.HTTPConnection('127.0.0.1', 8085, timeout=30)
    try:
        body = json.dumps(dict(email=client.email, username=client.name, password=client.password))
        connection.request('POST', '/api/auth/register', body, {'Content-Type': 'application/json'})
        status = connection.getresponse().status
        # A previous install may have registered the account before interruption.
        # The installer requires a successful login before enabling the timer.
        if status not in (201, 400):
            raise SystemExit(f'Test registration HTTP {status}')
    finally:
        connection.close()
        client.close()
    sys.exit()

state = Path(os.environ['STATE_DIRECTORY'])/'result.json'
previous = json.loads(state.read_text()) if state.exists() else {}
result = {'success': 0, 'last_success': previous.get('last_success', 0)}
start = time.monotonic()
stage = 'frontend'
try:
    # Keep authenticated bodies out of both journald and Loki. Record latency
    # separately from correctness on the burstable Micro instance.
    client.benchmark = True
    with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink):
        test['homepage'](client)
        for api in ('auth', 'query', 'query/analytics'):
            stage = api
            test['health'](client, api)
        stage = 'login'
        client.login()
        try:
            if client.email.split('@')[1] != 'example.invalid':
                raise RuntimeError('Not a synthetic user')
            for stage in ('session', 'ledger', 'reports'):
                test[stage](client)
                if test['FAILURES']:
                    raise RuntimeError('Journey check failed')
        finally:
            client.logout()
    result.update(success=1, last_success=int(time.time()))
except Exception as exc:
    print('Failed:', stage, type(exc).__name__, test['FAILURES'][:3], file=sys.stderr)
    sys.exit(1)
finally:
    client.close()
    result.update(last_run=int(time.time()), seconds=round(time.monotonic()-start, 3),
                  requests=len(test['TIMINGS']), max_ms=round(max(test['TIMINGS'],default=0), 1))
    tmp = state.with_suffix('.tmp')
    tmp.write_text(json.dumps(result))
    tmp.replace(state)
    print(json.dumps(result))
