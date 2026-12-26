#!/usr/bin/env python3
"""Create/rotate write-only Grafana Cloud Secrets (metrics or logs), without Git or argv."""
import argparse
import base64
import getpass
import json
import subprocess
from urllib.parse import urlsplit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--logs",
        action="store_true",
        help="Create/rotate the dedicated pfa-system/grafana-cloud-logs Secret (logs:write token) instead of metrics",
    )
    options = parser.parse_args()

    if options.logs:
        label = "Loki"
        expected_path = ("", "/", "/loki/api/v1/push")
        prompt_url = "Grafana Cloud Loki base URL (e.g. https://logs-prod-XXX.grafana.net): "
        prompt_user = "Loki logs instance ID: "
        prompt_token = "Logs write-only access policy token (hidden): "
        namespace, secret_name = "pfa-system", "grafana-cloud-logs"
    else:
        label = "Prometheus"
        expected_path = ("/api/prom/push",)
        prompt_url = "Grafana Cloud Prometheus remote_write URL: "
        prompt_user = "Prometheus metrics instance ID: "
        prompt_token = "Metrics write-only access policy token (hidden): "
        namespace, secret_name = "pfa", "grafana-cloud-metrics"

    url = input(prompt_url).strip()
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or not parsed.hostname or
            not parsed.hostname.endswith(".grafana.net") or parsed.username or parsed.password or
            parsed.port not in (None, 443) or parsed.path not in expected_path or parsed.query or parsed.fragment):
        raise SystemExit(f"Expected the HTTPS Grafana Cloud {label} endpoint.")
    if options.logs:
        # Vector's loki sink appends /loki/api/v1/push to the base endpoint URL.
        url = f"https://{parsed.hostname}"
    username = input(prompt_user).strip()
    if not username.isdecimal():
        raise SystemExit(f"Expected the numeric {label.lower()} instance ID.")
    token = getpass.getpass(prompt_token).strip()
    if not token:
        raise SystemExit("Missing token.")
    context = subprocess.check_output(["kubectl", "config", "current-context"], text=True).strip()
    if input(f"Create/rotate {namespace}/{secret_name} in {context}? [y/N] ").lower() != "y":
        raise SystemExit("Cancelled.")
    secret = {"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
              "metadata": {"name": secret_name, "namespace": namespace},
              "data": {key: base64.b64encode(value.encode()).decode() for key, value in
                       {"url": url, "username": username, "token": token}.items()}}
    subprocess.run(["kubectl", "--context", context, "apply", "--server-side",
                    "--field-manager=pfa-cloud-credentials", "-f", "-"],
                   input=json.dumps(secret), text=True, check=True)


if __name__ == "__main__":
    main()
