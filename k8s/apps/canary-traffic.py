"""Generate bounded traffic through the active frontend for one Rust canary."""
import argparse
from pathlib import Path
import sys
import time

# The analysis Job projects this probe alongside the existing test client.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from check import Client, require


CANARY_ROUTES = {
    "auth-service": "/api/auth/me",
    "command-service": "/api/command/notifications",
    "query-service": "/api/query/entries?page=0&size=1",
}
CANARY_REQUESTS = 300
CANARY_REQUEST_INTERVAL = 0.5


def run_canary(service):
    client = Client("canary-" + service)
    path = CANARY_ROUTES[service]
    # Leave destination 5xx evaluation to the revision-scoped Prometheus gate.
    expected = (200, *range(500, 600))
    successes = 0
    client.login()
    try:
        if service == "query-service":
            path += "&userId=" + client.uid
        for _ in range(CANARY_REQUESTS):
            started = time.monotonic()
            status = client.call(path, expected=expected)
            successes += status == 200
            time.sleep(max(0, CANARY_REQUEST_INTERVAL - (time.monotonic() - started)))
        print(f"canary_service={service} sent={CANARY_REQUESTS} http_200={successes}")
        require(successes > 0, "no successful canary probe requests")
    finally:
        client.logout()
        client.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("service", choices=CANARY_ROUTES)
    run_canary(parser.parse_args().service)
