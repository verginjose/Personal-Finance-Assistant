#!/usr/bin/env python3
"""Prepare or import the repository dashboards and alerts into Grafana Cloud."""
import argparse
import copy
import json
import os
from pathlib import Path
import re
import urllib.error
import urllib.parse
import urllib.request

import yaml

ROOT = Path(__file__).resolve().parents[1]
FOLDER_UID = "varavu-production"
FOLDER_TITLE = "Varavu Production"
PG_MAPPING = {
    "SELECT count(*) * 100.0::float8 / current_setting('max_connections')::int AS value FROM pg_stat_activity WHERE backend_type='client backend'": "connections_percent",
    "SELECT count(*)::float8 AS value FROM pg_stat_replication WHERE state='streaming'": "streaming_replicas",
    "SELECT max(CASE WHEN replay_lsn >= pg_current_wal_lsn() THEN 0 ELSE extract(epoch FROM replay_lag) END)::float8 AS value FROM pg_stat_replication WHERE state='streaming'": "replay_lag_seconds",
}

# Explicit, tested LogsQL -> LogQL conversions for Grafana Cloud Loki.
# Refuses to silently pass through unmapped VictoriaLogs queries.
LOKI_QUERY_MAP = {
    'service:="cluster-test" (_msg:~"public_api_coverage=|requests=|FAIL|FAILED STEP|SLOW |MISSING |WARN |RETRY |processing_seconds=") | limit 100': {
        "expr": '{service="cluster-test"} |~ "public_api_coverage=|requests=|FAIL|FAILED STEP|SLOW |MISSING |WARN |RETRY |processing_seconds="',
        "queryType": "range",
        "maxLines": 100,
    },
    'service:~"^(${service:raw})$" level:~"^(${level:raw})$" (_msg:~"(?i)${search:raw}" OR logger:~"(?i)${search:raw}") | stats count() value': {
        "expr": 'sum(count_over_time({namespace=~".+", service=~"${service:raw}", level=~"${level:raw}"} |~ "(?i)${search:raw}" [$__range]))',
        "queryType": "instant",
    },
    'service:~"^(${service:raw})$" level:="ERROR" (_msg:~"(?i)${search:raw}" OR logger:~"(?i)${search:raw}") | stats count() value': {
        "expr": 'sum(count_over_time({namespace=~".+", service=~"${service:raw}", level="ERROR"} |~ "(?i)${search:raw}" [$__range]))',
        "queryType": "instant",
    },
    'service:~"^(${service:raw})$" level:="WARN" (_msg:~"(?i)${search:raw}" OR logger:~"(?i)${search:raw}") | stats count() value': {
        "expr": 'sum(count_over_time({namespace=~".+", service=~"${service:raw}", level="WARN"} |~ "(?i)${search:raw}" [$__range]))',
        "queryType": "instant",
    },
    'service:~"^(${service:raw})$" level:~"^(${level:raw})$" (_msg:~"(?i)${search:raw}" OR logger:~"(?i)${search:raw}") | limit 1000': {
        "expr": '{namespace=~".+", service=~"${service:raw}", level=~"${level:raw}"} |~ "(?i)${search:raw}"',
        "queryType": "range",
        "maxLines": 1000,
    },
}


def pg_expr(sql):
    # Do not silently migrate unfamiliar SQL or leak SQL results to the cloud.
    name = PG_MAPPING[sql]
    metric = 'pfa_postgres_' + name + '{job="postgres-health"}'
    return f'({metric} == {metric}) and on(job,instance) (pg_up{{job="postgres-health"}} == 1)'


def rewrite_promql(expr):
    # Unified Prometheus replaces both local Grafana metrics and standalone Alloy.
    return expr.replace('grafana|', '').replace('|grafana', '').replace(
        'job="grafana"', 'job="prometheus"').replace('deployment="grafana"', 'deployment="prometheus"')


def retarget(obj, uid, logs_uid=None):
    """Replace nested data source UIDs and cloud-specific PromQL."""
    if isinstance(obj, list):
        return [retarget(x, uid, logs_uid) for x in obj]
    if not isinstance(obj, dict):
        if obj == "prometheus-ds":
            return uid
        if obj == "victorialogs-ds" and logs_uid:
            return logs_uid
        if isinstance(obj, str):
            return obj.replace("prometheus|grafana|vector|cloudflared", "prometheus|vector|cloudflared")
        return obj
    result = {}
    for name, value in obj.items():
        if name == "expr" and isinstance(value, str):
            value = rewrite_promql(value)
        result[name] = retarget(value, uid, logs_uid)
    return result


def text_panel(panel, message):
    return {"id": panel["id"], "title": panel["title"], "gridPos": panel["gridPos"],
            "type": "text", "options": {"mode": "markdown", "content": message}}


def postgres_target(target, uid):
    return {"refId": target["refId"], "datasource": {"type": "prometheus", "uid": uid},
            "expr": pg_expr(target["rawSql"]), "instant": True, "range": False}


def loki_target(target, loki_uid):
    mapped = LOKI_QUERY_MAP[target["expr"]]
    result = {"refId": target["refId"], "datasource": {"type": "loki", "uid": loki_uid}, **mapped}
    return result


def adapt_panels(panels, uid, logs_uid, loki_uid=None):
    for panel in panels:
        if "panels" in panel:
            panel["panels"] = list(adapt_panels(panel["panels"], uid, logs_uid, loki_uid))
        source = panel.get("datasource", {})
        source_uid = source.get("uid") if isinstance(source, dict) else source
        if source_uid == "postgres-ds":
            panel["datasource"] = {"type": "prometheus", "uid": uid}
            panel["targets"] = [postgres_target(t, uid) for t in panel["targets"]]
        elif source_uid == "victorialogs-ds" and loki_uid:
            panel["datasource"] = {"type": "loki", "uid": loki_uid}
            panel["targets"] = [loki_target(t, loki_uid) for t in panel["targets"]]
        elif source_uid == "victorialogs-ds" and not logs_uid:
            panel = text_panel(panel, "Raw application logs remain on the home server. This panel is not available in the metrics-only cloud setup.")
        elif any("grafana_alerting_alerts" in t.get("expr", "") for t in panel.get("targets", [])):
            panel = text_panel(panel, "[Open Grafana Cloud alert rules](/alerting/list). Active critical and warning alert instances are shown below.")
        yield panel


def adapt_templating_for_loki(dashboard, loki_uid):
    for var in dashboard.get("templating", {}).get("list", []):
        ds = var.get("datasource")
        if ds == "victorialogs-ds" or (isinstance(ds, dict) and ds.get("uid") == "victorialogs-ds"):
            field = var.get("query", {}).get("field", "service")
            var["datasource"] = {"type": "loki", "uid": loki_uid}
            var["query"] = {
                "type": 1,
                "label": field,
                "stream": "",
                "refId": "LokiVariableQueryEditor-VariableQuery",
            }


def remove_debug_links(obj):
    # These two debug dashboards were never provisioned by the repository.
    if isinstance(obj, dict):
        for key, value in list(obj.items()):
            if key == "links" and isinstance(value, list):
                obj[key] = [v for v in value if not re.search(r"/d/(postgres|redis)-debug", v.get("url", ""))]
            else:
                remove_debug_links(value)
    elif isinstance(obj, list):
        for value in obj:
            remove_debug_links(value)


def dashboards(uid, logs_uid=None, loki_uid=None):
    if logs_uid and loki_uid:
        raise ValueError("Specify at most one of --victorialogs-uid or --loki-uid")
    for path in sorted((ROOT / "dashboards").glob("*.json")):
        dashboard = json.loads(path.read_text())
        dashboard["id"] = None
        dashboard["version"] = 0
        dashboard["panels"] = list(adapt_panels(dashboard["panels"], uid, logs_uid, loki_uid))
        if loki_uid:
            adapt_templating_for_loki(dashboard, loki_uid)
        elif dashboard["uid"] == "logs-explorer" and not logs_uid:
            dashboard["templating"] = {"list": []}
        remove_debug_links(dashboard)
        yield retarget(dashboard, uid, logs_uid)


def export_failures(selector, *counters):
    # Error counters can first appear at 1. Until a baseline exists, use that
    # initial value. Aggregate each counter separately because labels differ.
    terms = []
    for counter in counters:
        series = f'{counter}{{{selector}}}'
        terms.append(f'(sum(({series} unless {series} offset 5m) or increase({series}[5m])) or vector(0))')
    return " + ".join(terms)


def alerts(uid, org_id=1, active=False, loki_uid=None):
    original = yaml.safe_load((ROOT / "provisioning/alerting/rules.yml").read_text())
    for source_group in original["groups"]:
        group = {"title": source_group["name"], "folderUid": FOLDER_UID,
                 "interval": int(source_group["interval"].removesuffix("m")) * 60, "rules": []}
        for original_rule in source_group["rules"]:
            rule = copy.deepcopy(original_rule)
            for item in rule["data"]:
                if item["datasourceUid"] == "postgres-ds":
                    old_model = item["model"]
                    item["datasourceUid"] = uid
                    item["model"] = postgres_target(old_model, uid)
                    for key in ("intervalMs", "maxDataPoints"):
                        item["model"][key] = old_model[key]
                else:
                    if item["datasourceUid"] not in ("prometheus-ds", "__expr__"):
                        raise ValueError(f"Unexpected alert data source: {item['datasourceUid']}")
            rule = retarget(rule, uid)
            rule.update({"orgID": org_id, "folderUID": FOLDER_UID, "ruleGroup": group["title"],
                         "isPaused": not active or rule.get("isPaused", False)})
            group["rules"].append(rule)
        yield group
    # Cloud collector heartbeat + Free-tier quota & remote-write health rules.
    def cloud_rule(uid, title, expr, threshold, for_dur, severity, category, summary, description,
                   no_data="OK", loki=False):
        source = loki_uid if loki else uid_metrics
        model = {"refId": "A", "expr": expr, "instant": True, "range": False,
                 "intervalMs": 15000, "maxDataPoints": 43200}
        if loki:
            model.update(queryType="instant", datasource={"type": "loki", "uid": source})
        return {
            "uid": uid, "title": title, "orgID": org_id, "folderUID": FOLDER_UID,
            "ruleGroup": "cloud-collector", "condition": "C",
            "data": [
                {"refId": "A", "datasourceUid": source, "relativeTimeRange": {"from": 300, "to": 0},
                 "model": model},
                {"refId": "C", "datasourceUid": "__expr__", "relativeTimeRange": {"from": 0, "to": 0},
                 "model": {"refId": "C", "type": "threshold", "expression": "A",
                           "datasource": {"type": "__expr__", "uid": "__expr__"},
                           "conditions": [{"evaluator": {"type": "gt", "params": [threshold]},
                                           "operator": {"type": "and"}, "query": {"params": ["C"]},
                                           "reducer": {"type": "last", "params": []}, "type": "query"}]}},
            ],
            "for": for_dur, "noDataState": no_data, "execErrState": "Error",
            "annotations": {"summary": summary, "description": description},
            "labels": {"severity": severity, "category": category}, "isPaused": not active,
        }

    uid_metrics = uid
    rules = [
        cloud_rule(
            "pfa-cloud-collector-missing", "Home server metrics stopped",
            'absent_over_time(up{job="prometheus"}[5m]) or on() vector(0)', 0, "2m",
            "critical", "availability", "No Prometheus heartbeat received",
            "Check K3s, internet connectivity and the Grafana Cloud token.",
            no_data="Alerting",
        ),
        cloud_rule(
            "pfa-cloud-active-series-high", "Grafana Cloud active series nearing Free cap",
            'count({__name__=~".+"})', 8000, "10m",
            "warning", "availability", "Active series exceeded 80% of 10,000 Free cap",
            "Inspect top jobs and disable optional dashboard metrics first; never silence critical alerts.",
        ),
        cloud_rule(
            "pfa-cloud-dpm-high", "Grafana Cloud DPM nearing Free budget",
            'sum(rate(prometheus_remote_storage_samples_total{job="prometheus"}[5m])) * 60', 8000, "10m",
            "warning", "availability", "Prometheus upload rate exceeded 8,000 samples/min",
            "Verify Grafana Cloud Billing & Usage DPM and trim optional uploads before exceeding Free limits.",
        ),
        cloud_rule(
            "pfa-cloud-remote-write-failing", "Prometheus remote write failures",
            # Exclude prometheus_remote_storage_samples_dropped_total: Prometheus increments
            # it for samples intentionally filtered out by write_relabel_configs.
            export_failures('job="prometheus"', "prometheus_remote_storage_samples_failed_total"),
            0, "1m", "warning", "availability", "Prometheus failed to deliver samples to Grafana Cloud",
            "Check Prometheus logs for HTTP 401/429/5xx rejections, quota limits or WAN instability.",
        ),
        cloud_rule(
            "pfa-cloud-remote-write-lag", "Prometheus remote write backlog stale",
            'max(max by (instance) (prometheus_remote_storage_highest_timestamp_in_seconds{job="prometheus"}) '
            '- min by (instance) (prometheus_remote_storage_queue_highest_sent_timestamp_seconds{job="prometheus"}))',
            120, "5m", "warning", "availability", "Prometheus remote-write queue is more than 2 minutes behind",
            "Check WAN connectivity, Prometheus WAL capacity and Grafana Cloud ingestion health.",
            no_data="Alerting",
        ),
        cloud_rule(
            "pfa-cloud-metrics-volume-low", "Prometheus sample delivery rate fell over 80%",
            '0.2 * sum(rate(prometheus_remote_storage_samples_total{job="prometheus"}[1h] offset 5m)) '
            '- (sum(rate(prometheus_remote_storage_samples_total{job="prometheus"}[5m])) or vector(0))',
            0, "10m", "warning", "availability", "Metric delivery fell below 20% of the preceding hour",
            "Compare Prometheus scrape targets, remote-write throughput and recent relabel changes.",
        ),
    ]
    if loki_uid:
        sink = 'job="vector",component_id="grafana_cloud_loki"'
        rules.extend([
            cloud_rule(
                "pfa-cloud-loki-missing", "Vector heartbeat missing in Loki",
                'sum(absent_over_time({namespace="pfa-system",service="vector-heartbeat"}[5m])) or vector(0)',
                0, "2m", "critical", "availability", "No Vector heartbeat in Loki for five minutes",
                "Check Vector, Loki credentials, ingestion limits and network connectivity.",
                no_data="Alerting", loki=True,
            ),
            cloud_rule(
                "pfa-cloud-loki-errors", "Vector Loki delivery errors",
                export_failures(sink, "vector_component_errors_total"),
                0, "1m", "warning", "availability", "Vector reported Loki sink errors",
                "Check Vector logs for failed requests, retries and rejected batches.",
            ),
            cloud_rule(
                "pfa-cloud-loki-drops", "Vector dropped logs destined for Loki",
                export_failures(sink, "vector_buffer_discarded_events_total", "vector_component_discarded_events_total"),
                0, "0s", "critical", "availability", "Vector discarded log events",
                "Check the Loki sink buffer, ingestion quota and rejected events.",
            ),
            cloud_rule(
                "pfa-cloud-loki-monitor-missing", "Vector Loki sink metrics missing",
                'absent_over_time(vector_component_received_events_total{job="vector",component_id="grafana_cloud_loki"}[5m]) or on() vector(0)',
                0, "2m", "warning", "availability", "Vector sink telemetry missing",
                "Check the Vector internal metrics filter, exporter and Alloy vector scrape.",
            ),
            cloud_rule(
                "pfa-cloud-logs-volume-low", "Application log rate fell over 80%",
                '0.2 * sum(rate({namespace="pfa"}[1h] offset 5m)) '
                '- (sum(rate({namespace="pfa"}[5m])) or vector(0))',
                0, "10m", "warning", "availability", "PFA log delivery fell below 20% of the preceding hour",
                "Check Kubernetes log collection, filters, traffic and Loki ingestion.", loki=True,
            ),
        ])
    yield {"title": "cloud-collector", "folderUid": FOLDER_UID, "interval": 60, "rules": rules}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Grafana:
    def __init__(self, url, token):
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme != "https" or not parsed.hostname or
                not parsed.hostname.endswith(".grafana.net") or parsed.username or parsed.password or
                parsed.port not in (None, 443) or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            raise ValueError("Use the HTTPS Grafana Cloud stack URL, e.g. https://your-stack.grafana.net")
        self.url = url.rstrip("/")
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect())

    def request(self, method, path, obj=None, missing=False):
        headers = {"Authorization": "Bearer " + self.token, "Content-Type": "application/json",
                   "Accept": "application/json", "X-Disable-Provenance": "true"}
        request = urllib.request.Request(self.url + path, method=method, headers=headers,
                                         data=json.dumps(obj).encode() if obj is not None else None)
        try:
            with self.opener.open(request, timeout=30) as response:
                body = response.read()
                return json.loads(body) if body else None
        except urllib.error.HTTPError as exc:
            if missing and exc.code == 404:
                return None
            # Avoid echoing credentials or backend response bodies.
            raise RuntimeError(f"Grafana {method} {path}: HTTP {exc.code}") from None

    def apply(self, ds, groups, metrics_uid, logs_uid, loki_uid=None, allow_pause=False):
        for uid, kind in [
            (metrics_uid, "prometheus"),
            (logs_uid, "victoriametrics-logs-datasource"),
            (loki_uid, "loki"),
        ]:
            if uid:
                actual = self.request("GET", "/api/datasources/uid/" + urllib.parse.quote(uid, safe=""))
                if actual["type"] != kind:
                    raise ValueError(f"Datasource {uid} must be {kind}")
        folder_path = "/api/folders/" + FOLDER_UID
        folder = self.request("GET", folder_path, missing=True)
        if folder and folder["title"] != FOLDER_TITLE:
            raise ValueError("Existing folder UID belongs to another folder")
        destinations = {}
        for dashboard in ds:
            prior = self.request("GET", "/api/dashboards/uid/" + dashboard["uid"], missing=True)
            current = prior["meta"].get("folderUid") if prior else FOLDER_UID
            destinations[dashboard["uid"]] = current
            if current != FOLDER_UID and not (dashboard["uid"] == "pfa-pods" and current == "varavu-k3s"):
                raise ValueError(f"Dashboard UID collision: {dashboard['uid']}")
        for group in groups:
            path = f"/api/v1/provisioning/folder/{FOLDER_UID}/rule-groups/{group['title']}"
            prior = self.request("GET", path, missing=True) if folder else None
            expected = {r["uid"] for r in group["rules"]}
            if prior and {r["uid"] for r in prior.get("rules", [])} - expected:
                raise ValueError(f"Refusing to overwrite unrelated rules in {group['title']}")
            for rule in group["rules"]:
                previous = self.request("GET", "/api/v1/provisioning/alert-rules/" + rule["uid"], missing=True)
                if previous and previous.get("annotations", {}).get("varavu_switch"):
                    raise ValueError("Runtime-aware rules installed. Use runtime_rules.py instead of replacing their gates.")
                if previous and (previous.get("folderUID") != FOLDER_UID or previous.get("ruleGroup") != group["title"]):
                    raise ValueError(f"Alert UID collision: {rule['uid']}")
                if previous and not previous.get("isPaused", False) and rule.get("isPaused", False) and not allow_pause:
                    raise ValueError(
                        f"Refusing to re-pause live alert {rule['uid']}; pass --activate-alerts to keep active or --pause-alerts to pause intentionally"
                    )
        if folder is None:
            self.request("POST", "/api/folders", {"uid": FOLDER_UID, "title": FOLDER_TITLE})
        for dashboard in ds:
            self.request("POST", "/api/dashboards/db",
                         {"dashboard": dashboard, "folderUid": destinations[dashboard["uid"]], "overwrite": True})
            print("Imported dashboard", dashboard["uid"])
        for group in groups:
            self.request("PUT", f"/api/v1/provisioning/folder/{FOLDER_UID}/rule-groups/{group['title']}", group)
            print("Imported rule group", group["title"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--metrics-uid", required=True, help="Cloud Prometheus datasource UID")
    parser.add_argument("--collector-only", action="store_true", help="Import only the cloud-collector alert group")
    parser.add_argument("--loki-uid", help="Optional Grafana Cloud Loki datasource UID (converts log panels to LogQL)")
    parser.add_argument("--victorialogs-uid", help="Optional existing, privately reachable VictoriaLogs datasource UID")
    parser.add_argument("--url", default=os.getenv("GRAFANA_CLOUD_URL"))
    parser.add_argument("--output", type=Path, help="Write proposed import JSON (no credentials)")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--activate-alerts", action="store_true", help="Enable imported alerts after notification policies are verified")
    parser.add_argument("--pause-alerts", action="store_true", help="Explicitly allow pausing currently active cloud alerts")
    options = parser.parse_args()
    if options.loki_uid and options.victorialogs_uid:
        parser.error("--loki-uid and --victorialogs-uid are mutually exclusive")
    if options.activate_alerts and not options.apply:
        parser.error("--activate-alerts requires --apply")
    if options.activate_alerts and options.pause_alerts:
        parser.error("--activate-alerts and --pause-alerts are mutually exclusive")
    ds = [] if options.collector_only else list(dashboards(options.metrics_uid, options.victorialogs_uid, options.loki_uid))
    client = None
    org_id = 1
    if options.apply:
        token = os.getenv("GRAFANA_CLOUD_ADMIN_TOKEN")
        if not options.url or not token:
            parser.error("--apply requires the Grafana Cloud URL and GRAFANA_CLOUD_ADMIN_TOKEN")
        client = Grafana(options.url, token)
        org_id = client.request("GET", "/api/org")["id"]
    groups = list(alerts(options.metrics_uid, org_id, options.activate_alerts, options.loki_uid))
    if options.collector_only:
        groups = [group for group in groups if group["title"] == "cloud-collector"]
    if options.output:
        options.output.write_text(json.dumps({"dashboards": ds, "alertGroups": groups}, indent=2) + "\n")
    print(f"{len(ds)} dashboards, {sum(len(g['rules']) for g in groups)} alert rules; "
          + ("alerts active" if options.activate_alerts else "alerts paused"))
    if client:
        client.apply(ds, groups, options.metrics_uid, options.victorialogs_uid,
                     loki_uid=options.loki_uid, allow_pause=options.pause_alerts)
    else:
        print("Dry run: no cloud changes made.")


if __name__ == "__main__":
    main()
