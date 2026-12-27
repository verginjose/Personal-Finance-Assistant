"""Render Compose scrape targets with the Grafana Cloud production filters."""
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

import yaml

HERE = Path(__file__).resolve().parent
CLOUD = HERE.parents[1] / "k8s/optional/grafana-cloud-cutover"


def render(url, user):
    endpoint = urlsplit(url)
    if (endpoint.scheme != "https" or not endpoint.hostname
            or not endpoint.hostname.endswith(".grafana.net")
            or endpoint.username is not None or not user.isdecimal()):
        raise ValueError("Expected Grafana Cloud HTTPS URL and numeric metrics user")
    config = yaml.safe_load((CLOUD / "canary-prometheus.yml").read_text())
    writer, = config["remote_write"]
    writer["url"] = url
    writer["basic_auth"]["username"] = user
    config["global"]["external_labels"] = {"runtime": "compose"}
    production = {j["job_name"]: j for j in config["scrape_configs"]}
    jobs = []
    for job in yaml.safe_load((HERE / "compose.yml").read_text())["scrape_configs"]:
        name = job["job_name"]
        if name == "vector":  # Optional local logging profile
            continue
        job["metric_relabel_configs"] = production[name]["metric_relabel_configs"]
        jobs.append(job)
    for name in ("rabbitmq", "postgres-health", "prometheus"):
        jobs.append(production[name])
    production["postgres-health"]["static_configs"] = [{"targets": ["postgres-exporter:9187"]}]
    laptop = production["laptop"]
    rules = laptop["metric_relabel_configs"]
    rules[0]["regex"] += "|varavu_container_(up|sample_seconds|cpu_seconds_total|memory_bytes|limit_bytes|restarts_total)"
    jobs.append({"job_name": "laptop", "scrape_interval": "15s",
                 "static_configs": [{"targets": ["laptop-metrics:9100"], "labels": {"instance": "fedora"}}],
                 "metric_relabel_configs": rules})
    config["scrape_configs"] = jobs
    return config


if __name__ == "__main__":
    yaml.safe_dump(render(os.environ["GRAFANA_CLOUD_REMOTE_WRITE_URL"],
                          os.environ["GRAFANA_CLOUD_METRICS_USER"]), sys.stdout, sort_keys=False)
