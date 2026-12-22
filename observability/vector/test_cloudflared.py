"""Run with Python, PyYAML and the Vector CLI to test both deployed parsers."""

import json
from pathlib import Path
import subprocess

import yaml

ROOT = Path(__file__).resolve().parents[2]
CASES = [
    (' error="Incoming request ended abruptly: context canceled"', "WARN"),
    ('Request failed error="stream 20 canceled by remote with error code 0"', "WARN"),
    (' error="Error writing response header: stream 44 canceled by remote with error code 0"', "WARN"),
    ('Request failed error="stream 20 canceled by remote with error code 1"', "ERROR"),
    ('Failed to refresh DNS local resolver error="lookup failed"', "ERROR"),
    (' error="Unable to reach the origin service"', "ERROR"),
]


def check(config, service_field):
    config["tests"] = []
    for message, level in CASES:
        fields = {
            service_field: "cloudflared",
            "message": f"2026-12-22T15:25:33Z ERR {message} connIndex=1",
        }
        config["tests"].append({
            "name": message,
            "input": {"insert_at": "parse_logs", "type": "log", "log_fields": fields},
            "outputs": [{
                "extract_from": "parse_logs",
                "conditions": [{"type": "vrl", "source": f'.level == "{level}"'}],
            }],
        })
    subprocess.run(
        ["vector", "test", "--config-json", "/dev/stdin"],
        input=json.dumps(config), text=True, check=True,
    )


if __name__ == "__main__":
    resources = yaml.safe_load_all((ROOT / "k8s/system/vector.yaml").read_text())
    config_map = next(item for item in resources if item["kind"] == "ConfigMap")
    check(yaml.safe_load(config_map["data"]["vector.yaml"]), "kubernetes.pod_labels.app")
    check(yaml.safe_load(Path(__file__).with_name("vector.yaml").read_text()),
          'label."com.docker.compose.service"')
