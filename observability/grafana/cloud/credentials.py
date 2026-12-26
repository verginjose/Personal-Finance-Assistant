#!/usr/bin/env python3
"""Create/rotate the write-only Grafana Cloud metrics Secret, without Git or argv."""
import base64
import getpass
import json
import subprocess
from urllib.parse import urlsplit

url = input("Grafana Cloud Prometheus remote_write URL: ").strip()
parsed = urlsplit(url)
if (parsed.scheme != "https" or not parsed.hostname or
        not parsed.hostname.endswith(".grafana.net") or parsed.username or parsed.password or
        parsed.port not in (None, 443) or parsed.path != "/api/prom/push" or parsed.query or parsed.fragment):
    raise SystemExit("Expected the HTTPS Grafana Cloud Prometheus push endpoint.")
username = input("Prometheus metrics instance ID: ").strip()
if not username.isdecimal():
    raise SystemExit("Expected the numeric metrics instance ID.")
token = getpass.getpass("Metrics write-only access policy token (hidden): ").strip()
if not token:
    raise SystemExit("Missing token.")
context = subprocess.check_output(["kubectl", "config", "current-context"], text=True).strip()
if input(f"Create/rotate pfa/grafana-cloud-metrics in {context}? [y/N] ").lower() != "y":
    raise SystemExit("Cancelled.")
secret = {"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
          "metadata": {"name": "grafana-cloud-metrics", "namespace": "pfa"},
          "data": {key: base64.b64encode(value.encode()).decode() for key, value in
                   {"url": url, "username": username, "token": token}.items()}}
subprocess.run(["kubectl", "--context", context, "apply", "--server-side",
                "--field-manager=pfa-cloud-credentials", "-f", "-"],
               input=json.dumps(secret), text=True, check=True)
