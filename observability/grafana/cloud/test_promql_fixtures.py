#!/usr/bin/env python3
"""Emit a `promtool test rules` YAML suite verifying critical Cloud PromQL expressions.

Run against the pinned Prometheus binary:
    python3 observability/grafana/cloud/test_promql_fixtures.py \
      | kubectl -n pfa exec -i deploy/prometheus -c prometheus -- env TMPDIR=/dev/shm promtool test rules /dev/stdin
"""
from pathlib import Path
import sys

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
import import_cloud


def rule_expr(uid):
    for group in import_cloud.alerts("cloud-metrics", active=True, loki_uid="cloud-logs"):
        for rule in group["rules"]:
            if rule["uid"] == uid:
                return rule["data"][0]["model"]["expr"]
    raise KeyError(uid)


def build_suite():
    return {
        "evaluation_interval": "15s",
        "tests": [
            {
                "name": "pfa-cloud-collector-missing: healthy vs stopped heartbeat",
                "interval": "30s",
                "input_series": [
                    {"series": 'up{job="prometheus"}', "values": "1 1 1 1 1 _ _ _ _ _ _ _ _ _ _ _"},
                ],
                "promql_expr_test": [
                    {
                        "expr": rule_expr("pfa-cloud-collector-missing"),
                        "eval_time": "2m",
                        "exp_samples": [{"labels": "{}", "value": 0}],
                    },
                    {
                        "expr": rule_expr("pfa-cloud-collector-missing"),
                        "eval_time": "8m",
                        "exp_samples": [{"labels": '{job="prometheus"}', "value": 1}],
                    },
                ],
            },
            {
                "name": "pfa-target-down: exporter fails while prometheus stays up",
                "interval": "30s",
                "input_series": [
                    {"series": 'up{job="prometheus"}', "values": "1x6"},
                    {"series": 'up{job="workload-state"}', "values": "1x6"},
                    {"series": 'up{job="laptop"}', "values": "1 1 0 0 0 0"},
                    {"series": 'up{job="vector"}', "values": "1x6"},
                    {"series": 'up{job="kubelet-cadvisor"}', "values": "1x6"},
                    {"series": 'up{job="istio-proxy"}', "values": "1x6"},
                    {"series": 'up{job="coredns"}', "values": "1x6"},
                    {"series": 'up{job="argo-rollouts"}', "values": "1x6"},
                    {"series": 'up{job="edge-router"}', "values": "1x6"},
                    {"series": 'up{job="auth-service"}', "values": "1x6"},
                    {"series": 'up{job="command-service"}', "values": "1x6"},
                    {"series": 'up{job="query-service"}', "values": "1x6"},
                    {"series": 'up{job="ocr-service"}', "values": "1x6"},
                    {"series": 'up{job="rabbitmq"}', "values": "1x6"},
                    {"series": 'kube_deployment_spec_replicas{job="workload-state",namespace="pfa",deployment="edge-router"}', "values": "1x6"},
                    {"series": 'kube_deployment_status_replicas_ready{job="workload-state",namespace="pfa",deployment="edge-router"}', "values": "1x6"},
                    {"series": 'kube_deployment_spec_replicas{job="workload-state",namespace="pfa",deployment="prometheus"}', "values": "1x6"},
                    {"series": 'kube_deployment_status_replicas_ready{job="workload-state",namespace="pfa",deployment="prometheus"}', "values": "1x6"},
                    {"series": 'rollout_info_replicas_desired{job="argo-rollouts",namespace="pfa",name="auth-service"}', "values": "2x6"},
                    {"series": 'rollout_info_replicas_available{job="argo-rollouts",namespace="pfa",name="auth-service"}', "values": "2x6"},
                    {"series": 'rollout_info_replicas_desired{job="argo-rollouts",namespace="pfa",name="command-service"}', "values": "2x6"},
                    {"series": 'rollout_info_replicas_available{job="argo-rollouts",namespace="pfa",name="command-service"}', "values": "2x6"},
                    {"series": 'rollout_info_replicas_desired{job="argo-rollouts",namespace="pfa",name="query-service"}', "values": "2x6"},
                    {"series": 'rollout_info_replicas_available{job="argo-rollouts",namespace="pfa",name="query-service"}', "values": "2x6"},
                    {"series": 'rollout_info_replicas_desired{job="argo-rollouts",namespace="pfa",name="ocr-service"}', "values": "1x6"},
                    {"series": 'rollout_info_replicas_available{job="argo-rollouts",namespace="pfa",name="ocr-service"}', "values": "1x6"},
                    {"series": 'kube_statefulset_replicas{job="workload-state",namespace="pfa",statefulset="rabbitmq"}', "values": "1x6"},
                    {"series": 'kube_statefulset_status_replicas_ready{job="workload-state",namespace="pfa",statefulset="rabbitmq"}', "values": "1x6"},
                ],
                "promql_expr_test": [
                    {
                        "expr": f'({rule_expr("pfa-target-down")}) < 1',
                        "eval_time": "2m",
                        "exp_samples": [{"labels": '{job="laptop"}', "value": 0}],
                    },
                ],
            },
            {
                "name": "pfa-laptop-nvme-temp: 8 samples in 2m at 15s, missed scrape, and recovery",
                "interval": "15s",
                "input_series": [
                    # 0s..120s: 9 consecutive samples at 85C -> breaches (>80C with >=8 samples)
                    # 135s..255s: missed scrapes (only 6 samples in 2m) -> empty (no false fire)
                    # 270s..390s: recovered to 55C -> below threshold
                    {
                        "series": 'node_hwmon_temp_celsius{job="laptop",instance="fedora",chip="nvme0",sensor="temp1"}',
                        "values": "85x9 _ _ 85x6 55x9",
                    },
                    {
                        "series": 'node_hwmon_chip_names{job="laptop",instance="fedora",chip="nvme0",chip_name="nvme"}',
                        "values": "1x26",
                    },
                ],
                "promql_expr_test": [
                    {
                        "expr": f'({rule_expr("pfa-laptop-nvme-temp")}) > 80',
                        "eval_time": "2m",
                        "exp_samples": [{"labels": '{job="laptop",instance="fedora",chip="nvme0",sensor="temp1"}', "value": 85}],
                    },
                    {
                        "expr": f'({rule_expr("pfa-laptop-nvme-temp")}) > 80',
                        "eval_time": "3m30s",
                        "exp_samples": [],
                    },
                    {
                        "expr": f'({rule_expr("pfa-laptop-nvme-temp")}) > 80',
                        "eval_time": "6m15s",
                        "exp_samples": [],
                    },
                ],
            },
            {
                "name": "pfa-pg-lag, pfa-pg-replica, pfa-pg-connections: normal, breach, NaN, pg_up=0",
                "interval": "30s",
                "input_series": [
                    # t=0..30s normal; t=60s breach; t=90s NaN lag / 0 replicas; t=120s pg_up=0
                    {"series": 'pg_up{job="postgres-health",instance="pg:5432"}', "values": "1 1 1 1 0"},
                    {"series": 'pfa_postgres_replay_lag_seconds{job="postgres-health",instance="pg:5432"}', "values": "2 2 45 NaN 2"},
                    {"series": 'pfa_postgres_streaming_replicas{job="postgres-health",instance="pg:5432"}', "values": "1 1 1 0 1"},
                    {"series": 'pfa_postgres_connections_percent{job="postgres-health",instance="pg:5432"}', "values": "25 25 90 25 25"},
                ],
                "promql_expr_test": [
                    # Normal at 30s
                    {
                        "expr": rule_expr("pfa-pg-lag"),
                        "eval_time": "30s",
                        "exp_samples": [{"labels": 'pfa_postgres_replay_lag_seconds{job="postgres-health",instance="pg:5432"}', "value": 2}],
                    },
                    # Breach at 60s
                    {
                        "expr": rule_expr("pfa-pg-lag"),
                        "eval_time": "1m",
                        "exp_samples": [{"labels": 'pfa_postgres_replay_lag_seconds{job="postgres-health",instance="pg:5432"}', "value": 45}],
                    },
                    # NaN lag at 90s -> empty vector (triggers noDataState=Alerting)
                    {
                        "expr": rule_expr("pfa-pg-lag"),
                        "eval_time": "1m30s",
                        "exp_samples": [],
                    },
                    # Disconnected replica at 90s -> 0 (< 1 fires)
                    {
                        "expr": rule_expr("pfa-pg-replica"),
                        "eval_time": "1m30s",
                        "exp_samples": [{"labels": 'pfa_postgres_streaming_replicas{job="postgres-health",instance="pg:5432"}', "value": 0}],
                    },
                    # pg_up=0 at 120s -> empty vector for all 3 PG rules (triggers noDataState=Alerting)
                    {
                        "expr": rule_expr("pfa-pg-lag"),
                        "eval_time": "2m",
                        "exp_samples": [],
                    },
                    {
                        "expr": rule_expr("pfa-pg-replica"),
                        "eval_time": "2m",
                        "exp_samples": [],
                    },
                    {
                        "expr": rule_expr("pfa-pg-connections"),
                        "eval_time": "2m",
                        "exp_samples": [],
                    },
                ],
            },
            {
                "name": "pfa-cloud-remote-write-failing and lag",
                "interval": "30s",
                "input_series": [
                    {"series": 'prometheus_remote_storage_samples_failed_total{job="prometheus"}', "values": "0 0 0 5 10"},
                    {"series": 'prometheus_remote_storage_highest_timestamp_in_seconds{job="prometheus"}', "values": "1000 1030 1060 1200 1300"},
                    {"series": 'prometheus_remote_storage_queue_highest_sent_timestamp_seconds{job="prometheus",remote_name="cloud"}', "values": "990 1020 1050 1050 1050"},
                ],
                "promql_expr_test": [
                    {
                        "expr": f'({rule_expr("pfa-cloud-remote-write-failing")}) > 0',
                        "eval_time": "2m",
                        "exp_samples": [{"labels": "{}", "value": 10}],
                    },
                    {
                        "expr": f'({rule_expr("pfa-cloud-remote-write-lag")}) > 120',
                        "eval_time": "2m",
                        "exp_samples": [{"labels": "{}", "value": 250}],
                    },
                ],
            },
            {
                "name": "Loki errors and drops can appear with just one sample",
                "interval": "30s",
                "input_series": [
                    {"series": 'vector_component_errors_total{component_id="grafana_cloud_loki",job="vector"}', "values": "1"},
                    {"series": 'vector_buffer_discarded_events_total{component_id="grafana_cloud_loki",job="vector"}', "values": "2"},
                    {"series": 'vector_component_discarded_events_total{component_id="grafana_cloud_loki",job="vector"}', "values": "3"},
                    {"series": 'vector_component_errors_total{component_id="other",job="vector"}', "values": "10"},
                ],
                "promql_expr_test": [
                    {"expr": rule_expr("pfa-cloud-loki-errors"), "eval_time": "0m", "exp_samples": [{"labels": "{}", "value": 1}]},
                    {"expr": rule_expr("pfa-cloud-loki-drops"), "eval_time": "0m", "exp_samples": [{"labels": "{}", "value": 5}]},
                ],
            },
            {
                "name": "Metric delivery falls below one fifth of baseline",
                "interval": "1m",
                "input_series": [
                    {"series": 'prometheus_remote_storage_samples_total{job="prometheus"}', "values": "0+600x60 36060+60x4"},
                ],
                "promql_expr_test": [
                    {"expr": rule_expr("pfa-cloud-metrics-volume-low"), "eval_time": "65m", "exp_samples": [{"labels": "{}", "value": 1}]},
                ],
            },
        ],
    }


if __name__ == "__main__":
    print(yaml.safe_dump(build_suite(), sort_keys=False))
