"""Check the public routes used by the production load-test preflight."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sys
import tempfile
import time
import urllib.request


PATHS = ("/", "/api/query/health", "/api/query/analytics/health", "/api/bill/health")


def probe(path):
    url = "https://verginjose.cloud" + path
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "pfa-uptime/1.0"})
        with urllib.request.urlopen(request, timeout=8) as response:
            return int(response.status == 200 and response.url == url)
    except (OSError, ValueError):
        return 0


def check():
    with ThreadPoolExecutor(max_workers=len(PATHS)) as pool:
        return dict(zip(PATHS, pool.map(probe, PATHS)))


if __name__ == "__main__":
    results = check()
    if "--external" in sys.argv:
        print(results)
        if not all(results.values()):
            time.sleep(120)
            results = check()
            print(results)
        sys.exit(0 if all(results.values()) else 1)
    output = Path("/run/varavu-laptop-metrics/website.prom")
    with tempfile.NamedTemporaryFile(mode="w", dir=output.parent, delete=False) as tmp:
        for path, success in results.items():
            tmp.write(f'laptop_website_up{{path="{path}"}} {success}\n')
        tmp.write(f"laptop_website_timestamp_seconds {int(time.time())}\n")
        os.fchmod(tmp.fileno(), 0o644)
    os.replace(tmp.name, output)
