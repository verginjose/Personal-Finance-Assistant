#!/usr/bin/env python3
"""Generate the cloud collector and the minimal local canary scrape config.

The rendered K3s scrape config is the input (not the Compose config).
Run after modifying the existing Prometheus scrape configuration.
"""
import argparse
import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
CLOUD = ROOT / "k8s/optional/grafana-cloud"
CLOUD_LOGS = ROOT / "k8s/optional/grafana-cloud-logs"
CLOUD_LOGS_CUTOVER = ROOT / "k8s/optional/grafana-cloud-logs-cutover"
CUTOVER = ROOT / "k8s/optional/grafana-cloud-cutover"
SOURCE = ROOT / "k8s/config/infra/prometheus-config.yaml"
VECTOR_SOURCE = ROOT / "k8s/system/vector.yaml"
BUSYBOX_IMAGE = "busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662"
POSTGRES_EXPORTER_IMAGE = (
    "quay.io/prometheuscommunity/postgres-exporter:v0.17.1"
    "@sha256:38606faa38c54787525fb0ff2fd6b41b4cfb75d455c1df294927c5f611699b17"
)
REMOTE_STORAGE_METRICS_RE = (
    "prometheus_remote_storage_(samples_pending|samples_total|samples_failed_total"
    "|samples_dropped_total|samples_retried_total|highest_timestamp_in_seconds"
    "|queue_highest_sent_timestamp_seconds)"
)

REMOTE = """prometheus.remote_write "cloud" {
  endpoint {
    url = sys.env("GRAFANA_CLOUD_REMOTE_WRITE_URL")
    basic_auth {
      username = sys.env("GRAFANA_CLOUD_METRICS_USER")
      password = sys.env("GRAFANA_CLOUD_METRICS_TOKEN")
    }
    queue_config {
      max_shards = 4
      capacity = 2500
      max_samples_per_send = 500
    }
  }
  wal {
    truncate_frequency = "30m"
    min_keepalive_time = "5m"
    max_keepalive_time = "1h"
  }
}
"""

# Jobs scraped at 60s in Cloud to keep steady-state DPM around ~5,400–5,800
# (~55% of the 10,000 Free DPM cap) with rollout headroom:
# - query-service, command-service, auth-service: HTTP alerts use 5m rate()
#   windows (5 samples at 60s), outbox checks evaluate every 1m, and
#   pfa-target-down uses for=2m (2 samples). Local 5s canary scraping stays
#   untouched in canary-prometheus.yml.
# - kubelet-cadvisor, coredns: warning/dashboard-only with >=5m windows.
# Laptop stays at 15s (8 samples in 2m for NVMe); other critical jobs stay 30s.
CLOUD_SCRAPE_INTERVALS = {
    "auth-service": "60s",
    "command-service": "60s",
    "query-service": "60s",
    "kubelet-cadvisor": "60s",
    "coredns": "60s",
}

# Cloud-specific metric filters applied only to Grafana Cloud remote_write.
# Local Prometheus and canary-prometheus.yml remain unchanged for releases,
# Kiali and diagnostics. Every dropped family has zero Cloud alert/dashboard
# references (enforced by observability/grafana/cloud/inventory.py).
CLOUD_METRIC_RELABEL = {
    "istio-proxy": [
        # Canary p95 histograms and Kiali TCP bytes stay local in canary-prometheus.yml.
        # Cloud only needs source-side istio_requests_total for pfa-istio-routing + up.
        {"source_labels": ["__name__", "reporter"], "regex": "istio_requests_total;source", "action": "keep"},
    ],
    "query-service": [
        {"source_labels": ["__name__"], "regex": "http_server_requests_seconds_(count|bucket)", "action": "keep"},
        {"source_labels": ["uri"], "regex": "/actuator/prometheus", "action": "drop"},
    ],
    "command-service": [
        {
            "source_labels": ["__name__"],
            "regex": "http_server_requests_seconds_(count|bucket)|outbox_oldest_eligible_age_seconds|pfa_redis_(used_bytes|maxmemory_bytes|evicted_keys_total|sample_ok)",
            "action": "keep",
        },
        {"source_labels": ["uri"], "regex": "/notifications/stream|/actuator/prometheus", "action": "drop"},
    ],
    "auth-service": [
        {"source_labels": ["__name__"], "regex": "http_server_requests_seconds_(count|bucket)", "action": "keep"},
        {"source_labels": ["uri"], "regex": "/actuator/prometheus", "action": "drop"},
    ],
    "ocr-service": [
        {"source_labels": ["__name__"], "regex": "ocr_job_duration_seconds_(bucket|count)", "action": "keep"},
    ],
}

# Extra Cloud-only drops appended after base metric_relabel_configs.
CLOUD_EXTRA_DROPS = {
    "laptop": [
        # All alerts and dashboards use mode="idle" only (drops 112 series / 448 DPM at 15s).
        # RE2 has no negative lookahead, so match the non-idle Linux CPU modes explicitly.
        {
            "source_labels": ["__name__", "mode"],
            "regex": "node_cpu_seconds_total;(user|nice|system|iowait|irq|softirq|steal|guest|guest_nice)",
            "action": "drop",
        },
        # Unused by any alert or dashboard (9 series / 36 DPM at 15s).
        {"source_labels": ["__name__"], "regex": "node_scrape_collector_success", "action": "drop"},
    ],
    "kubelet-cadvisor": [
        # Runbook-only diagnostic counters; unused by any alert or dashboard (54 series).
        {"source_labels": ["__name__"], "regex": "container_network_(receive|transmit)_bytes_total", "action": "drop"},
    ],
}

POSTGRES = """prometheus.exporter.postgres "health" {
  data_source_names = [
    "postgresql://" + encoding.url_encode(sys.env("POSTGRES_DS_USER")) + ":" + encoding.url_encode(sys.env("POSTGRES_DS_PASSWORD")) + "@postgres-primary:5432/" + encoding.url_encode(sys.env("POSTGRES_DS_DB")) + "?sslmode=verify-full&sslrootcert=/etc/postgres-ca/ca.crt",
  ]
  disable_default_metrics = true
  custom_queries_config_path = "/etc/alloy/postgres-queries.yaml"
}

prometheus.relabel "postgres" {
  forward_to = [prometheus.remote_write.cloud.receiver]
  rule {
    source_labels = ["__name__"]
    regex = "up|pfa_postgres_.*|pg_up|pg_exporter_last_scrape_error"
    action = "keep"
  }
  rule {
    target_label = "job"
    replacement = "postgres-health"
    action = "replace"
  }
}

prometheus.scrape "postgres" {
  targets = prometheus.exporter.postgres.health.targets
  job_name = "postgres-health"
  scrape_interval = "30s"
  scrape_timeout = "10s"
  forward_to = [prometheus.relabel.postgres.receiver]
}

prometheus.scrape "alloy" {
  targets = [{"__address__" = "127.0.0.1:12345"}]
  job_name = "alloy"
  scrape_interval = "30s"
  forward_to = [prometheus.relabel.alloy.receiver]
}

prometheus.relabel "alloy" {
  forward_to = [prometheus.remote_write.cloud.receiver]
  rule {
    source_labels = ["__name__"]
    regex = "up|prometheus_remote_storage_(samples_pending|samples_total|samples_failed_total|samples_dropped_total|samples_retried_total|highest_timestamp_in_seconds|queue_highest_sent_timestamp_seconds)"
    action = "keep"
  }
}
"""


def quoted(value):
    return json.dumps(value, ensure_ascii=False)


def block(kind, name, body):
    return f'{kind} "{name}" {{\n' + "\n".join(body) + "\n}\n"


def args(values, indent="  "):
    return [f"{indent}{key} = {quoted(value)}" for key, value in values.items()]


def rules(values):
    lines = []
    for item in values:
        lines += ["  rule {", *args(item, "    "), "  }"]
    return lines


def metric_rules(values):
    # Prometheus metric_relabel_configs don't touch generated up/scrape_*.
    # Alloy relabel sees those samples too: preserve up through all keeps and
    # drop unused scrape_* self-metrics (~100 series / ~200 DPM) from Cloud.
    output = [{"source_labels": ["__name__"], "regex": "scrape_.*", "action": "drop"}]
    for value in values:
        value = dict(value)
        if value.get("action") == "keep":
            if value.get("separator", ";") != ";":
                raise ValueError("Nonstandard metric relabel separator")
            value["source_labels"] = ["__name__"] + value.get("source_labels", [])
            value["regex"] = "up;.*|.*;(" + value["regex"] + ")"
        output.append(value)
    return output


def load_prometheus():
    return yaml.safe_load(yaml.safe_load(SOURCE.read_text())["data"]["prometheus.yml"])


def render_vector_cloud(include_error_metrics=False):
    """Derive the opt-in Grafana Cloud Loki Vector config from k8s/system/vector.yaml.

    Preserves the exact parse_logs, filter_noise and mask_pii redaction pipeline,
    excludes vector-cloud-logs itself, and ships only bounded stream labels
    (service, level, namespace, container) to Grafana Cloud Loki.
    When include_error_metrics=True (cutover mode), also preserves filter_errors,
    error_metrics and prometheus_exporter (:9090) so a single Vector pod handles
    both Cloud Loki forwarding and pfa_log_errors_total without VictoriaLogs.
    """
    docs = list(yaml.safe_load_all(VECTOR_SOURCE.read_text()))
    cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "vector-config")
    base = yaml.safe_load(cm["data"]["vector.yaml"])
    transform_names = ["exclude_self", "parse_logs", "filter_noise", "mask_pii"]
    if include_error_metrics:
        transform_names += ["filter_errors", "error_metrics"]
    transforms = {name: dict(base["transforms"][name]) for name in transform_names}
    transforms["exclude_self"]["condition"] = transforms["exclude_self"]["condition"].replace(
        '.kubernetes.pod_labels.app != "vector" && event_time >= cutoff',
        '.kubernetes.pod_labels.app != "vector" && .kubernetes.pod_labels.app != "vector-cloud-logs" '
        '&& event_time >= cutoff && (to_unix_timestamp(now()) - to_unix_timestamp(event_time)) <= 300',
    )
    sinks = {
        "grafana_cloud_loki": {
            "type": "loki",
            "inputs": ["mask_pii"],
            "endpoint": "${GRAFANA_CLOUD_LOKI_URL}",
            "auth": {
                "strategy": "basic",
                "user": "${GRAFANA_CLOUD_LOKI_USER}",
                "password": "${GRAFANA_CLOUD_LOKI_TOKEN}",
            },
            "compression": "gzip",
            "encoding": {"codec": "json"},
            # Bounded Loki stream labels only (no pod, trace_id or logger labels).
            "labels": {
                "service": "{{ service }}",
                "level": "{{ level }}",
                "namespace": "{{ compose_project }}",
                "container": "{{ container }}",
            },
            "out_of_order_action": "accept",
            "batch": {"max_bytes": 1048576, "timeout_secs": 10},
            "buffer": {"type": "memory", "max_events": 10000, "when_full": "drop_newest"},
            "healthcheck": {"enabled": False},
        }
    }
    if include_error_metrics:
        # Exercise the same batch, buffer, credentials and Loki endpoint as application logs.
        base["sources"]["loki_heartbeat"] = {
            "type": "demo_logs", "format": "shuffle", "interval": 60,
            "lines": ["pfa-loki-heartbeat"],
        }
        transforms["heartbeat_labels"] = {
            "type": "remap", "inputs": ["loki_heartbeat"],
            "source": '''. = {"timestamp": now(), "message": "pfa-loki-heartbeat",
     "service": "vector-heartbeat", "level": "INFO",
     "compose_project": "pfa-system", "container": "vector"}''',
        }
        sinks["grafana_cloud_loki"]["inputs"].append("heartbeat_labels")
        base["sources"]["vector_metrics"] = {
            "type": "internal_metrics", "namespace": "vector", "scrape_interval_secs": 15,
        }
        transforms["loki_metrics"] = {
            "type": "filter", "inputs": ["vector_metrics"],
            "condition": '''.tags.component_id == "grafana_cloud_loki" &&
  includes(["component_received_events_total", "component_errors_total",
            "component_discarded_events_total", "buffer_discarded_events_total"], .name)''',
        }
        sinks["prometheus_exporter"] = dict(base["sinks"]["prometheus_exporter"])
        sinks["prometheus_exporter"]["inputs"] = ["error_metrics", "loki_metrics"]
    cloud_cfg = {
        "api": {"enabled": False},
        "sources": base["sources"],
        "transforms": transforms,
        "sinks": sinks,
    }
    return "# Generated by observability/grafana/cloud/render.py from k8s/system/vector.yaml. Do not edit.\n" + yaml.safe_dump(
        cloud_cfg, sort_keys=False
    )


def render_vector_cutover_daemonset():
    """Derive the cutover DaemonSet/vector from k8s/system/vector.yaml (RAM-only + Loki Secret)."""
    docs = list(yaml.safe_load_all(VECTOR_SOURCE.read_text()))
    ds = next(d for d in docs if d["kind"] == "DaemonSet" and d["metadata"]["name"] == "vector")
    ds["spec"]["template"]["metadata"]["annotations"].pop("checksum/vector-config", None)
    ds["spec"]["template"]["spec"]["$patch"] = "replace"
    container = ds["spec"]["template"]["spec"]["containers"][0]
    container["env"] += [
        {"name": "GRAFANA_CLOUD_LOKI_URL", "valueFrom": {"secretKeyRef": {"name": "grafana-cloud-logs", "key": "url"}}},
        {"name": "GRAFANA_CLOUD_LOKI_USER", "valueFrom": {"secretKeyRef": {"name": "grafana-cloud-logs", "key": "username"}}},
        {"name": "GRAFANA_CLOUD_LOKI_TOKEN", "valueFrom": {"secretKeyRef": {"name": "grafana-cloud-logs", "key": "token"}}},
    ]
    for volume in ds["spec"]["template"]["spec"]["volumes"]:
        if volume["name"] == "data":
            volume["emptyDir"] = {"medium": "Memory", "sizeLimit": "32Mi"}
        elif volume["name"] == "tmp":
            volume["emptyDir"] = {"medium": "Memory", "sizeLimit": "16Mi"}
    return "# Generated by observability/grafana/cloud/render.py from k8s/system/vector.yaml. Do not edit.\n" + yaml.safe_dump(
        ds, sort_keys=False
    )


def render():
    spec = load_prometheus()
    output = ["// Generated by observability/grafana/cloud/render.py. Do not edit.", REMOTE]
    for original in spec["scrape_configs"]:
        job = dict(original)
        name = job.pop("job_name")
        if name == "grafana":  # cloud alert state is native to Cloud Grafana
            continue
        key = name.replace("-", "_")
        if "kubernetes_sd_configs" in job:
            sd, = job.pop("kubernetes_sd_configs")
            sd = dict(sd)
            namespaces = sd.pop("namespaces", None)
            selectors = sd.pop("selectors", [])
            lines = args(sd)
            if namespaces:
                lines += ["  namespaces {", *args(namespaces, "    "), "  }"]
            for selector in selectors:
                lines += ["  selectors {", *args(selector, "    "), "  }"]
            output.append(block("discovery.kubernetes", key, lines))
            targets = f"discovery.kubernetes.{key}.targets"
        else:
            static, = job.pop("static_configs")
            assert set(static) == {"targets"}, static
            targets = "[" + ", ".join('{"__address__" = ' + quoted(t) + "}" for t in static["targets"]) + "]"
        relabel = job.pop("relabel_configs", [])
        if name == "istio-proxy":
            # 5s canary scraping stays on local canary-prometheus.yml, not Cloud.
            relabel = [r for r in relabel if r.get("target_label") not in {"__scrape_interval__", "__scrape_timeout__"}]
        if relabel:
            output.append(block("discovery.relabel", key, [f"  targets = {targets}", *rules(relabel)]))
            targets = f"discovery.relabel.{key}.output"
        metric_relabel = job.pop("metric_relabel_configs", [])
        if name in CLOUD_METRIC_RELABEL:
            metric_relabel = CLOUD_METRIC_RELABEL[name]
        elif name in CLOUD_EXTRA_DROPS:
            metric_relabel = list(metric_relabel) + CLOUD_EXTRA_DROPS[name]
        receiver = "prometheus.remote_write.cloud.receiver"
        output.append(block("prometheus.relabel", key, ["  max_cache_size = 4096", f"  forward_to = [{receiver}]", *rules(metric_rules(metric_relabel))]))
        receiver = f"prometheus.relabel.{key}.receiver"
        tls = job.pop("tls_config", None)
        job["scrape_interval"] = CLOUD_SCRAPE_INTERVALS.get(
            name, job.get("scrape_interval", spec["global"]["scrape_interval"])
        )
        if "fallback_scrape_protocol" in job:
            job["scrape_fallback_protocol"] = job.pop("fallback_scrape_protocol")
        supported = {"scheme", "metrics_path", "scrape_interval", "scrape_timeout",
                     "scrape_fallback_protocol", "honor_timestamps", "bearer_token_file"}
        if set(job) - supported:
            raise ValueError(f"Unsupported scrape fields for {name}: {set(job) - supported}")
        lines = [f"  targets = {targets}", f"  forward_to = [{receiver}]", *args({"job_name": name, **job})]
        if tls:
            lines += ["  tls_config {", *args(tls, "    "), "  }"]
        output.append(block("prometheus.scrape", key, lines))
    output.append(POSTGRES)
    # Unified cutover Prometheus: preserves local 5s canary scraping (istio-proxy +
    # argo-rollouts) for Argo Rollouts/Kiali while remote-writing all Cloud jobs
    # directly to Grafana Cloud so the separate Alloy pod is no longer needed.
    cutover_jobs = []
    for original in spec["scrape_configs"]:
        job = yaml.safe_load(yaml.safe_dump(original))
        name = job["job_name"]
        if name == "grafana":
            continue
        if name != "istio-proxy":
            if name in CLOUD_SCRAPE_INTERVALS:
                job["scrape_interval"] = CLOUD_SCRAPE_INTERVALS[name]
            if name in CLOUD_METRIC_RELABEL:
                job["metric_relabel_configs"] = [dict(r) for r in CLOUD_METRIC_RELABEL[name]]
            elif name in CLOUD_EXTRA_DROPS:
                job["metric_relabel_configs"] = list(job.get("metric_relabel_configs", [])) + [
                    dict(r) for r in CLOUD_EXTRA_DROPS[name]
                ]
        cutover_jobs.append(job)
    cutover_jobs.append({
        "job_name": "postgres-health",
        "scrape_interval": "30s",
        "scrape_timeout": "10s",
        "static_configs": [{"targets": ["127.0.0.1:9187"]}],
        "metric_relabel_configs": [
            {"source_labels": ["__name__"], "regex": "pfa_postgres_.*|pg_up|pg_exporter_last_scrape_error", "action": "keep"},
        ],
    })
    cutover_jobs.append({
        "job_name": "prometheus",
        "scrape_interval": "30s",
        "static_configs": [{"targets": ["127.0.0.1:9090"]}],
        "metric_relabel_configs": [
            {"source_labels": ["__name__"], "regex": REMOTE_STORAGE_METRICS_RE, "action": "keep"},
        ],
    })
    local = {
        "global": spec["global"],
        "remote_write": [
            {
                "url": "__GRAFANA_CLOUD_REMOTE_WRITE_URL__",
                "basic_auth": {
                    "username": "__GRAFANA_CLOUD_METRICS_USER__",
                    "password_file": "/etc/grafana-cloud/token",
                },
                "queue_config": {
                    "max_shards": 4,
                    "capacity": 2500,
                    "max_samples_per_send": 500,
                },
                "write_relabel_configs": [
                    {"source_labels": ["__name__"], "regex": "scrape_.*", "action": "drop"},
                    {
                        "source_labels": ["job", "__name__"],
                        "regex": "istio-proxy;(istio_tcp_sent_bytes_total|istio_request_duration_milliseconds_bucket)",
                        "action": "drop",
                    },
                    {
                        "source_labels": ["job", "__name__", "reporter"],
                        "regex": "istio-proxy;istio_requests_total;destination",
                        "action": "drop",
                    },
                ],
            }
        ],
        "scrape_configs": cutover_jobs,
    }
    # The final source of pfa-infra intentionally overrides these three existing
    # workloads only; existing Services, RBAC, PVCs and other infra stay put.
    prom_docs = list(yaml.safe_load_all((ROOT / "k8s/infrastructure/prometheus.yaml").read_text()))
    grafana_docs = list(yaml.safe_load_all((ROOT / "k8s/infrastructure/grafana.yaml").read_text()))
    vl_docs = list(yaml.safe_load_all((ROOT / "k8s/infrastructure/victorialogs.yaml").read_text()))
    prometheus = next(d for d in prom_docs if d["kind"] == "Deployment")
    grafana = next(d for d in grafana_docs if d["kind"] == "Deployment")
    victorialogs = next(d for d in vl_docs if d["kind"] == "StatefulSet")
    grafana["spec"]["replicas"] = 0
    victorialogs["spec"]["replicas"] = 0
    pod = prometheus["spec"]["template"]["spec"]
    pod["$patch"] = "replace"
    pod["dnsConfig"] = {"options": [{"name": "ndots", "value": "1"}]}
    pod["initContainers"] = [
        {
            "name": "render-prometheus-config",
            "image": BUSYBOX_IMAGE,
            "imagePullPolicy": "IfNotPresent",
            "command": [
                "/bin/sh",
                "-c",
                (
                    "set -eu\n"
                    "awk '{\n"
                    "  s = $0\n"
                    "  while ((i = index(s, \"__GRAFANA_CLOUD_REMOTE_WRITE_URL__\")) > 0)\n"
                    "    s = substr(s, 1, i - 1) ENVIRON[\"GRAFANA_CLOUD_REMOTE_WRITE_URL\"] substr(s, i + 34)\n"
                    "  while ((i = index(s, \"__GRAFANA_CLOUD_METRICS_USER__\")) > 0)\n"
                    "    s = substr(s, 1, i - 1) ENVIRON[\"GRAFANA_CLOUD_METRICS_USER\"] substr(s, i + 30)\n"
                    "  print s\n"
                    "}' /etc/prometheus-template/prometheus.yml > /run/prometheus/prometheus.yml\n"
                ),
            ],
            "env": [
                {"name": "GRAFANA_CLOUD_REMOTE_WRITE_URL", "valueFrom": {"secretKeyRef": {"name": "grafana-cloud-metrics", "key": "url"}}},
                {"name": "GRAFANA_CLOUD_METRICS_USER", "valueFrom": {"secretKeyRef": {"name": "grafana-cloud-metrics", "key": "username"}}},
            ],
            "volumeMounts": [
                {"name": "config", "mountPath": "/etc/prometheus-template", "readOnly": True},
                {"name": "prometheus-rendered", "mountPath": "/run/prometheus"},
            ],
            "resources": {"requests": {"cpu": "10m", "memory": "16Mi"}, "limits": {"cpu": "100m", "memory": "32Mi"}},
            "securityContext": {
                "allowPrivilegeEscalation": False,
                "capabilities": {"drop": ["ALL"]},
                "readOnlyRootFilesystem": True,
            },
        }
    ]
    prom_container = next(c for c in pod["containers"] if c["name"] == "prometheus")
    prom_container["args"] = [
        "--config.file=/run/prometheus/prometheus.yml",
        "--storage.tsdb.path=/prometheus",
        "--web.enable-lifecycle",
        "--storage.tsdb.retention.time=2h",
        "--storage.tsdb.retention.size=128MB",
        # Compaction preallocates a whole segment on the 256 MiB tmpfs.
        "--storage.tsdb.max-block-chunk-segment-size=16MB",
    ]
    prom_container["resources"] = {"requests": {"cpu": "50m", "memory": "128Mi"},
                                   "limits": {"cpu": "300m", "memory": "512Mi"}}
    prom_container["env"][0]["value"] = "256MiB"
    prom_container["volumeMounts"] = [
        m for m in prom_container["volumeMounts"] if m["name"] != "config"
    ] + [
        {"name": "prometheus-rendered", "mountPath": "/run/prometheus", "readOnly": True},
        {"name": "grafana-cloud-metrics", "mountPath": "/etc/grafana-cloud", "readOnly": True},
    ]
    pod["containers"].append({
        "name": "postgres-exporter",
        "image": POSTGRES_EXPORTER_IMAGE,
        "imagePullPolicy": "IfNotPresent",
        "args": [
            "--web.listen-address=127.0.0.1:9187",
            "--disable-default-metrics",
            "--disable-settings-metrics",
            "--extend.query-path=/etc/postgres-exporter/postgres-queries.yaml",
        ],
        "env": [
            {"name": "POSTGRES_DS_DB", "valueFrom": {"secretKeyRef": {"name": "postgres-grafana-secrets", "key": "DB_NAME"}}},
            {"name": "DATA_SOURCE_USER", "valueFrom": {"secretKeyRef": {"name": "postgres-grafana-secrets", "key": "DB_USER"}}},
            {"name": "DATA_SOURCE_PASS", "valueFrom": {"secretKeyRef": {"name": "postgres-grafana-secrets", "key": "DB_PASSWORD"}}},
            {"name": "DATA_SOURCE_URI", "value": "postgres-primary:5432/$(POSTGRES_DS_DB)?sslmode=verify-full&sslrootcert=/etc/postgres-ca/ca.crt"},
        ],
        "volumeMounts": [
            {"name": "config", "mountPath": "/etc/postgres-exporter/postgres-queries.yaml", "subPath": "postgres-queries.yaml", "readOnly": True},
            {"name": "postgres-ca", "mountPath": "/etc/postgres-ca", "readOnly": True},
        ],
        "resources": {"requests": {"cpu": "5m", "memory": "16Mi"}, "limits": {"cpu": "100m", "memory": "64Mi"}},
        "securityContext": {
            "allowPrivilegeEscalation": False,
            "capabilities": {"drop": ["ALL"]},
            "readOnlyRootFilesystem": True,
        },
    })
    for volume in pod["volumes"]:
        if volume["name"] == "config":
            volume["configMap"]["name"] = "canary-prometheus-config"
        if volume["name"] == "data":
            volume.pop("persistentVolumeClaim")
            volume["emptyDir"] = {"medium": "Memory", "sizeLimit": "256Mi"}
    pod["volumes"] += [
        {"name": "prometheus-rendered", "emptyDir": {"medium": "Memory", "sizeLimit": "1Mi"}},
        {"name": "grafana-cloud-metrics", "secret": {"secretName": "grafana-cloud-metrics"}},
        {"name": "postgres-ca", "configMap": {"name": "postgres-ca"}},
    ]
    return {
        CUTOVER / "workloads.yaml": "# Generated by observability/grafana/cloud/render.py. Do not edit.\n" + yaml.safe_dump_all([prometheus, grafana, victorialogs], sort_keys=False),
        CUTOVER / "postgres-queries.yaml": (CLOUD / "postgres-queries.yaml").read_text(),
        CLOUD / "config.alloy": "\n".join(output),
        CLOUD_LOGS / "vector.yaml": render_vector_cloud(include_error_metrics=False),
        CLOUD_LOGS_CUTOVER / "vector.yaml": render_vector_cloud(include_error_metrics=True),
        CLOUD_LOGS_CUTOVER / "workloads.yaml": render_vector_cutover_daemonset(),
        CUTOVER / "canary-prometheus.yml": yaml.safe_dump(local, sort_keys=False),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    options = parser.parse_args()
    for path, contents in render().items():
        if options.check:
            if not path.exists() or path.read_text() != contents:
                raise SystemExit(f"Stale generated file: {path.relative_to(ROOT)}")
        else:
            path.write_text(contents)


if __name__ == "__main__":
    main()
