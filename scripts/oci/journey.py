"""Run isolated pairs of synthetic users through the shared Cluster Test."""
from concurrent.futures import ThreadPoolExecutor, wait
import contextlib
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import sys
import time

root = Path(__file__).resolve().parent
os.environ['TARGET_URL'] = 'http://127.0.0.1:8080'
os.environ['SEED'] = (Path(os.environ['CREDENTIALS_DIRECTORY'])/'seed').read_text().strip()
if not os.environ['SEED']:
    raise SystemExit('Missing OCI test seed')
pairs = {
    'primary': ('oci-primary', 'oci-peer'),
    'second': ('oci-second', 'oci-second-peer'),
    'third': ('oci-third', 'oci-third-peer'),
    **{str(i): (f'oci-{i}', f'oci-{i}-peer') for i in range(4, 11)},
}


def cleanup_key():
    # The database host can validate disposable identities without the login seed.
    return hmac.digest(os.environ['SEED'].encode(), b'oci-signup-cleanup-v1', 'sha256').hex()


def register_client(client, *, fresh=False):
    # The installer enters the router network namespace for this one request.
    connection = http.client.HTTPConnection('127.0.0.1', 8085, timeout=30)
    try:
        body = json.dumps(dict(email=client.email, username=client.name, password=client.password))
        connection.request('POST', '/api/auth/register', body, {'Content-Type': 'application/json'})
        status = connection.getresponse().status
        # A previous install may have registered the account before interruption.
        # The installer requires a successful login before enabling the timer.
        if status != 201 and (fresh or status != 400):
            if fresh:
                raise RuntimeError(f'Test registration HTTP {status}')
            raise SystemExit(f'Test registration HTTP {status}')
    finally:
        connection.close()


def register(slot):
    test = runpy.run_path(str(root/'check.py'))
    with contextlib.closing(test['Client'](slot)) as client:
        register_client(client)


def onboarding(test):
    # Use an independent account for first-login checks only. It owns no ledger data.
    stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    name = f'oci_{stamp}_{secrets.token_hex(4)}'
    proof = hashlib.sha256(f'{name}:{cleanup_key()}'.encode()).hexdigest()[:32]
    with contextlib.closing(test['Client'](name)) as guest:
        guest.name = name
        guest.email = f'journey_{proof}@example.invalid'
        guest.benchmark = True
        register_client(guest, fresh=True)
        guest.login()
        try:
            identity = guest.call('/api/auth/me')
            if identity.get('email') != guest.email:
                raise RuntimeError('Onboarding identity mismatch')
        finally:
            guest.logout()


def ocr_batch(test, client):
    fixture = ('receipt.png', 'image/png', (root / 'receipt.png').read_bytes())
    started = time.monotonic()

    def upload():
        sent = time.monotonic()
        response = client.call(f'/api/bill/process/{client.uid}', upload=fixture)
        return response['receiptId'], sent

    # Keep both upload slots busy. Poll in parallel so a slow fifth upload
    # does not set a lower bound on the first receipt's measured latency.
    accepted = {}
    completed = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        uploads = [pool.submit(upload) for _ in range(5)]
        outstanding = set(uploads)
        while len(completed) < len(uploads):
            remaining = 180 - (time.monotonic() - started)
            if remaining <= 0:
                raise TimeoutError('OCR batch timed out')
            interval = min(0.5, remaining)
            if outstanding:
                done, outstanding = wait(outstanding, timeout=interval)
                for future in done:
                    receipt_id, sent = future.result()
                    if not receipt_id or receipt_id in accepted:
                        raise RuntimeError('Expected five distinct receipt IDs')
                    accepted[receipt_id] = sent
            else:
                time.sleep(interval)
            pending = accepted.keys() - completed.keys()
            if not pending:
                continue
            rows = client.call('/api/command/notifications')['items']
            observed = time.monotonic()
            if observed - started > 180:
                raise TimeoutError('OCR batch timed out')
            for row in rows:
                payload = row.get('payload') or ''
                if not any(receipt_id in payload for receipt_id in pending):
                    continue
                event = json.loads(payload)
                receipt_id = event.get('receiptId')
                if receipt_id not in pending:
                    continue
                test['require'](row['status'] == 'SUCCESS', 'statement processing failed')
                if float(event['data']['amount']) != 10:
                    raise RuntimeError('Unexpected OCR amount')
                completed[receipt_id] = observed
                pending.remove(receipt_id)

    # Futures retain submission order, independent of acceptance and result order.
    durations = [round(completed[rid] - sent, 2) for rid, sent in (f.result() for f in uploads)]
    return round(max(completed.values()) - started, 2), durations


def wait_for_health(test, client, api):
    # The router can come up before its upstreams during a container restart.
    deadline = time.monotonic() + 15
    while True:
        try:
            test['health'](client, api)
            return
        except ConnectionRefusedError:
            pass
        except test['CheckError'] as exc:
            if str(exc) not in ('HTTP 502', 'HTTP 503', 'HTTP 504', 'service not up'):
                raise
        if time.monotonic() >= deadline:
            raise TimeoutError(f'{api} health check timed out')
        time.sleep(1)


def journey(slot, other):
    test = runpy.run_path(str(root/'check.py'))
    client = test['Client'](slot)
    stage = 'auth'
    ocr_seconds = None
    ocr_success = None
    try:
        # Keep authenticated bodies out of both journald and Loki. Record latency
        # separately from correctness on the burstable Micro instance.
        client.benchmark = True
        with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink):
            for api in ('auth', 'query', 'query/analytics'):
                stage = api
                wait_for_health(test, client, api)
            if '--signup' in sys.argv:
                stage = 'onboarding'
                onboarding(test)
            stage = 'login'
            client.login()
            try:
                if not client.email.endswith('@example.invalid'):
                    raise RuntimeError('Not a synthetic user')
                if '--recovery' in sys.argv:
                    stage = 'recovery_routes'
                    test[stage](client)
                if '--ocr' in sys.argv:
                    stage = 'ocr'
                    ocr_success = 0
                    batch_seconds, ocr_seconds = ocr_batch(test, client)
                    ocr_success = 1
                readers = '--reports' in sys.argv
                stages = ('session', 'reports') if readers else (
                    'session', 'ledger', 'reports', 'bulk', 'planning', 'recurring', 'directory')
                for stage in stages:
                    test[stage](client)
                    if test['FAILURES']:
                        raise RuntimeError('Journey check failed')
                stage = 'peer login'
                peer = test['Client'](other)
                peer.benchmark = True
                try:
                    peer.login()
                    try:
                        if not peer.email.endswith('@example.invalid') or peer.email == client.email:
                            raise RuntimeError('Invalid synthetic peer')
                        if readers:
                            stage = 'peer reports'
                            test['reports'](peer)
                        else:
                            for stage in ('friends', 'group'):
                                test[stage](client, peer)
                        stage = 'peer inbox'
                        test['inbox'](peer)
                    finally:
                        peer.logout()
                finally:
                    peer.close()
                stage = 'inbox'
                test['inbox'](client)
                if test['FAILURES']:
                    raise RuntimeError('Journey check failed')
                stage = 'logout'
            finally:
                client.logout()
            if test['FAILURES']:
                raise RuntimeError('Logout failed')
        success = 1
    except Exception as exc:
        reason = type(exc).__name__
        if isinstance(exc, test.get('CheckError', ())):
            message = str(exc)
            if message in ('missing completion notification', 'statement processing failed',
                           'processing latency', 'service not up'):
                reason = message
            elif message.startswith(('HTTP ', 'unexpected HTTP ')) and message.split()[-1].isdigit():
                reason = 'HTTP ' + message.split()[-1]
        print('Failed:', slot, stage, reason, test['FAILURES'][:3], file=sys.stderr)
        success = 0
    finally:
        client.close()
    payload = dict(success=success, requests=len(test['TIMINGS']),
                   max_ms=round(max(test['TIMINGS'], default=0), 1))
    if ocr_success is not None:
        payload['ocr_success'] = ocr_success
    if ocr_seconds is not None:
        payload['ocr_seconds'] = batch_seconds
        payload['ocr_mean_seconds'] = round(sum(ocr_seconds) / len(ocr_seconds), 2)
        payload['ocr_upload_to_result_seconds'] = ocr_seconds
    return payload


# Run two rotating pairs per cycle (1 full read+write, 1 read+signup) to avoid
# saturating the burstable Micro CPU; the Nice=19 CPU floor maintains >20% baseline.
PAIRS_PER_RUN = 2
PAIR_SPACING = 5
OCR_INTERVAL = 3600


def run_pairs(recovery, turn, ocr=False):
    # The shared K3s module tracks failures and coverage in process globals.
    # A separate interpreter per pair also keeps their cookies and run IDs isolated.
    with contextlib.ExitStack() as stack:
        children = []
        names = list(pairs)
        for index in range(PAIRS_PER_RUN):
            if index:
                time.sleep(PAIR_SPACING)
            name = names[(turn + index) % len(names)]
            cmd = [sys.executable, '-IB', __file__, '--pair', name]
            # Rotate the lead through all twenty users while keeping friends together.
            if turn >= len(names):
                cmd.append('--swap')
            if index != 0:
                cmd.append('--reports')
            if index == 1:
                cmd.append('--signup')
            if index == 0 and recovery:
                cmd.append('--recovery')
            if index == 0 and ocr:
                cmd.append('--ocr')
            child = subprocess.Popen(cmd,
                                     stdout=subprocess.PIPE, text=True)
            stack.enter_context(child)
            children.append(child)
        results = []
        for child in children:
            stdout, _ = child.communicate()
            if child.returncode:
                raise RuntimeError('Test worker exited unexpectedly')
            results.append(json.loads(stdout))
        return results


def main():
    state = Path(os.environ['STATE_DIRECTORY'])/'result.json'
    previous = json.loads(state.read_text()) if state.exists() else {}
    result = {'success': 0, 'last_success': previous.get('last_success', 0)}
    start = time.monotonic()
    try:
        # Recovery checks share a 20-request/10-minute IP budget with registration.
        now = int(time.time())
        last_recovery = previous.get('last_recovery', 0)
        recovery = now - last_recovery >= 600
        result['last_recovery'] = now if recovery else last_recovery
        last_ocr = previous.get('last_ocr', 0)
        ocr = (root / 'receipt.png').exists() and (now - last_ocr >= OCR_INTERVAL)
        result['last_ocr'] = now if ocr else last_ocr
        if 'ocr_success' in previous:
            result['ocr_success'] = previous['ocr_success']
        timing_keys = ('ocr_seconds', 'ocr_mean_seconds', 'ocr_upload_to_result_seconds')
        if not ocr:
            result.update({key: previous[key] for key in timing_keys if key in previous})
        turn = previous.get('next_turn', 0)
        result['next_turn'] = (turn + 1) % (2 * len(pairs))
        runs = run_pairs(recovery, turn, ocr=ocr)
        for r in runs:
            if 'ocr_success' in r:
                result['ocr_success'] = r['ocr_success']
            result.update({key: r[key] for key in timing_keys if key in r})
        result.update(requests=sum(r['requests'] for r in runs),
                      max_ms=max(r['max_ms'] for r in runs), users=2 * len(runs))
        if all(r['success'] for r in runs):
            result.update(success=1, last_success=int(time.time()))
    finally:
        result.setdefault('requests', 0)
        result.setdefault('max_ms', 0)
        result.update(last_run=int(time.time()), seconds=round(time.monotonic()-start, 3))
        tmp = state.with_suffix('.tmp')
        tmp.write_text(json.dumps(result))
        tmp.replace(state)
        print(json.dumps(result))
    return 0 if result['success'] else 1


if sys.argv[1:] == ['--cleanup-key']:
    print(cleanup_key())
elif sys.argv[1:] == ['--cleanup-users']:
    test = runpy.run_path(str(root/'check.py'))
    for pair in pairs.values():
        for account in pair:
            client = test['Client'](account)
            print(client.email)
            client.close()
elif sys.argv[1:] == ['--registration']:
    register(pairs['primary'][0])
    sys.exit()
elif sys.argv[1:] == ['--registration-peer']:
    register(pairs['primary'][1])
    sys.exit()
elif sys.argv[1:] == ['--registration-extra']:
    for name, accounts in pairs.items():
        if name not in ('primary', 'second', 'third'):
            for account in accounts:
                register(account)
elif sys.argv[1:] in (['--registration-second'], ['--registration-third']):
    for account in pairs[sys.argv[1].removeprefix('--registration-')]:
        register(account)
elif sys.argv[1:2] == ['--pair']:
    accounts = pairs[sys.argv[2]]
    if '--swap' in sys.argv:
        accounts = accounts[::-1]
    print(json.dumps(journey(*accounts)))
elif not sys.argv[1:]:
    sys.exit(main())
else:
    raise SystemExit('Unknown journey argument')
