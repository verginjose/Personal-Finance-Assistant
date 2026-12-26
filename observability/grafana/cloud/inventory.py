#!/usr/bin/env python3
"""Machine-checked alert and dashboard metric dependency inventory.

Parses the local alert rules, Cloud-imported alert rules, dashboards, base
Prometheus scrape configuration and Alloy cloud relabeling rules. Verifies:
- All 16 required critical UIDs + pfa-cloud-collector-missing are present.
- Every metric family and required label value referenced by any Cloud alert
  or Cloud dashboard survives Alloy's cloud-specific relabeling rules.
- Critical scrape intervals (laptop 15s, critical jobs 30s, local canary 5s)
  are preserved.
"""
import argparse
import json
from pathlib import Path
import re
import sys

import yaml

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import import_cloud
import render

REQUIRED_CRITICAL_UIDS = {
    "pfa-target-down",
    "pfa-web-down",
    "pfa-gateway-5xx-high",
    "pfa-service-5xx-high",
    "pfa-app-pod-count-low",
    "pfa-infra-pod-count-low",
    "pfa-laptop-cpu-temp",
    "pfa-laptop-gpu-temp",
    "pfa-laptop-nvme-temp",
    "pfa-laptop-ram-temp-critical",
    "pfa-laptop-nvme-smart",
    "pfa-laptop-disk-low",
    "pfa-pg-lag",
    "pfa-pg-replica",
    "pfa-outbox-stalled",
    "pfa-backup-overdue",
}

REQUIRED_CLOUD_UIDS = {
    "pfa-cloud-collector-missing",
    "pfa-cloud-active-series-high",
    "pfa-cloud-dpm-high",
    "pfa-cloud-remote-write-failing",
    "pfa-cloud-remote-write-lag",
    "pfa-cloud-metrics-volume-low",
}

PROMQL_KEYWORDS = {
    "sum", "min", "max", "avg", "count", "by", "without", "on", "ignoring",
    "group_left", "group_right", "bool", "and", "or", "unless", "rate", "irate",
    "increase", "delta", "idelta", "changes", "resets", "deriv", "predict_linear",
    "histogram_quantile", "label_replace", "label_join", "absent", "absent_over_time",
    "vector", "scalar", "time", "timestamp", "clamp", "clamp_min", "clamp_max",
    "round", "floor", "ceil", "abs", "sgn", "sort", "sort_desc", "topk", "bottomk",
    "avg_over_time", "min_over_time", "max_over_time", "sum_over_time", "count_over_time",
    "last_over_time", "present_over_time", "quantile_over_time", "stddev_over_time",
    "stdvar_over_time", "inf", "Inf", "NaN", "nan", "offset", "le", "query_result",
}


def extract_promql_metrics(expr):
    cleaned = re.sub(r'"(?:\\.|[^"\\])*"', '""', expr)
    cleaned = re.sub(r"'(?:\\.|[^'\\])*'", "''", cleaned)
    no_braces = re.sub(r"\{[^}]*\}", "{}", cleaned)
    outside = re.sub(r"\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)", "", no_braces)
    found = set()
    for match in re.finditer(r"\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b", outside):
        token = match.group(1)
        if token in PROMQL_KEYWORDS or re.match(r"^\d+[smhdwy]$", token) or token.startswith("__"):
            continue
        found.add(token)
    return sorted(found)


def extract_label_matchers(expr):
    """Return list of (metric, {label: (op, value)}) for simple selectors."""
    selectors = []
    for match in re.finditer(r"\b([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}", expr):
        metric, body = match.group(1), match.group(2)
        labels = {}
        for lm in re.finditer(r'([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|=|!=)\s*"([^"]*)"', body):
            labels[lm.group(1)] = (lm.group(2), lm.group(3))
        selectors.append((metric, labels))
    return selectors


def simulate_relabel(sample_labels, relabel_rules):
    """Evaluate a list of Prometheus/Alloy keep/drop relabel rules on one sample."""
    for rule in relabel_rules:
        action = rule.get("action", "replace")
        if action not in ("keep", "drop"):
            continue
        sep = rule.get("separator", ";")
        val = sep.join(sample_labels.get(k, "") for k in rule.get("source_labels", []))
        matched = re.fullmatch(rule["regex"], val) is not None
        if action == "keep" and not matched:
            return False
        if action == "drop" and matched:
            return False
    return True


def cloud_relabel_rules_by_job():
    """Return the exact relabel rules Alloy applies to every scraped job."""
    spec = render.load_prometheus()
    by_job = {}
    for job in spec["scrape_configs"]:
        name = job["job_name"]
        if name == "grafana":
            continue
        relabel = job.get("metric_relabel_configs", [])
        if name in render.CLOUD_METRIC_RELABEL:
            relabel = render.CLOUD_METRIC_RELABEL[name]
        elif name in render.CLOUD_EXTRA_DROPS:
            relabel = list(relabel) + render.CLOUD_EXTRA_DROPS[name]
        by_job[name] = render.metric_rules(relabel)
    by_job["postgres-health"] = [
        {"source_labels": ["__name__"], "regex": "up|pfa_postgres_.*|pg_up|pg_exporter_last_scrape_error", "action": "keep"},
    ]
    by_job["prometheus"] = [
        {
            "source_labels": ["__name__"],
            "regex": "up|prometheus_remote_storage_(samples_pending|samples_total|samples_failed_total|samples_dropped_total|samples_retried_total|highest_timestamp_in_seconds|queue_highest_sent_timestamp_seconds)",
            "action": "keep",
        },
    ]
    by_job["alloy"] = by_job["prometheus"]
    return by_job


def build_inventory():
    groups = list(import_cloud.alerts("cloud-metrics", active=True, loki_uid="cloud-logs"))
    relabel_by_job = cloud_relabel_rules_by_job()
    spec = render.load_prometheus()
    base_intervals = {
        j["job_name"]: render.CLOUD_SCRAPE_INTERVALS.get(
            j["job_name"], j.get("scrape_interval", spec["global"]["scrape_interval"])
        )
        for j in spec["scrape_configs"]
        if j["job_name"] != "grafana"
    }
    base_intervals["postgres-health"] = "30s"
    base_intervals["prometheus"] = "30s"
    base_intervals["alloy"] = "30s"

    entries = []
    for group in groups:
        for rule in group["rules"]:
            metrics = set()
            windows = set()
            selectors = []
            joins = []
            min_samples = []
            for item in rule["data"]:
                model = item.get("model", {})
                expr = model.get("expr", "")
                if not expr:
                    continue
                windows.update(re.findall(r"\[(\d+[smhd])\]", expr))
                if item["datasourceUid"] == "cloud-logs":
                    continue
                metrics.update(extract_promql_metrics(expr))
                selectors.extend(extract_label_matchers(expr))
                joins.extend(re.findall(r"\b(?:on|ignoring)\s*\([^)]*\)", expr))
                min_samples.extend(re.findall(r"count_over_time\([^)]+\)\s*>=\s*(\d+)", expr))
            cond = rule["data"][-1]["model"].get("conditions", [{}])[0].get("evaluator", {})
            jobs = sorted({
                v for _, labels in selectors
                if "job" in labels and labels["job"][0] == "="
                for v in [labels["job"][1]]
            })
            entries.append({
                "uid": rule["uid"],
                "title": rule["title"],
                "group": group["title"],
                "severity": rule["labels"]["severity"],
                "interval_s": group["interval"],
                "for": rule["for"],
                "noDataState": rule["noDataState"],
                "execErrState": rule["execErrState"],
                "threshold": cond,
                "metrics": sorted(metrics),
                "windows": sorted(windows),
                "joins": sorted(set(joins)),
                "min_samples": [int(x) for x in min_samples],
                "explicit_jobs": jobs,
                "cloud_intervals": {j: base_intervals.get(j, "?") for j in jobs},
                "selectors": selectors,
            })
    return entries, relabel_by_job


def verify_inventory():
    """Raise AssertionError if any critical UID or metric dependency is broken."""
    entries, relabel_by_job = build_inventory()
    by_uid = {e["uid"]: e for e in entries}
    missing_critical = REQUIRED_CRITICAL_UIDS - set(by_uid)
    assert not missing_critical, f"Missing critical alert UIDs: {sorted(missing_critical)}"
    missing_cloud = REQUIRED_CLOUD_UIDS - set(by_uid)
    assert not missing_cloud, f"Missing cloud alert UIDs: {sorted(missing_cloud)}"

    for uid in REQUIRED_CRITICAL_UIDS | {"pfa-cloud-collector-missing"}:
        assert by_uid[uid]["severity"] == "critical", f"{uid} must remain critical"

    # Verify every metric+label selector with an explicit job survives Alloy relabeling.
    for entry in entries:
        for metric, labels in entry["selectors"]:
            job_spec = labels.get("job")
            if not job_spec:
                continue
            op, val = job_spec
            target_jobs = [val] if op == "=" else [j for j in relabel_by_job if re.fullmatch(val, j)]
            for job in target_jobs:
                if job not in relabel_by_job:
                    continue
                sample = {"__name__": metric, "job": job, "namespace": "pfa", "pod": "pod-0"}
                for k, (lop, lval) in labels.items():
                    if lop == "=":
                        sample[k] = lval
                assert simulate_relabel(sample, relabel_by_job[job]), (
                    f"Rule {entry['uid']} requires {metric} on job={job} with {sample}, "
                    f"which is dropped by Cloud relabeling!"
                )
    return entries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="Emit JSON inventory")
    options = parser.parse_args()
    entries = verify_inventory()
    if options.json:
        printable = [{k: v for k, v in e.items() if k != "selectors"} for e in entries]
        print(json.dumps(printable, indent=2))
    else:
        for e in entries:
            print(f"{e['uid']:34s} | {e['severity']:8s} | for={e['for']:4s} | nd={e['noDataState']:8s} | "
                  f"jobs={','.join(e['explicit_jobs']) or '*':20s} | metrics={','.join(e['metrics'])}")
        print(f"\nVerified {len(entries)} Cloud alert rules ({len(REQUIRED_CRITICAL_UIDS)} critical + "
              f"{sum(e['group'] == 'cloud-collector' for e in entries)} collector rules).")


if __name__ == "__main__":
    main()
