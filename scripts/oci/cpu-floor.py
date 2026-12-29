"""Adaptive low-priority CPU floor daemon to keep OCI VM CPU above 20%."""
import hashlib
import os
import signal
import time

TARGET_PCT = float(os.environ.get('CPU_FLOOR_TARGET_PCT', '26.0'))
MAX_DUTY = float(os.environ.get('CPU_FLOOR_MAX_DUTY', '0.85'))
PERIOD = 1.0

running = True


def _stop(_signum, _frame):
    global running
    running = False


def read_cpu():
    with open('/proc/stat', 'r', encoding='ascii') as handle:
        parts = handle.readline().split()[1:]
    values = [int(v) for v in parts]
    idle = values[3] + (values[4] if len(values) > 4 else 0)
    return idle, sum(values)


def main():
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    prev_idle, prev_total = read_cpu()
    duty = 0.25
    payload = b'varavu-oci-cpu-floor' * 64
    while running:
        start = time.monotonic()
        busy_end = start + PERIOD * duty
        digest = payload
        while running and time.monotonic() < busy_end:
            for _ in range(128):
                digest = hashlib.sha256(digest).digest()
        remaining = (start + PERIOD) - time.monotonic()
        if running and remaining > 0:
            time.sleep(remaining)
        idle, total = read_cpu()
        d_total = total - prev_total
        d_idle = idle - prev_idle
        prev_idle, prev_total = idle, total
        if d_total > 0:
            busy_pct = 100.0 * (1.0 - (d_idle / d_total))
            error = TARGET_PCT - busy_pct
            duty = max(0.0, min(MAX_DUTY, duty + 0.015 * error))


if __name__ == '__main__':
    main()
