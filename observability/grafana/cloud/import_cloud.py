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


def pg_expr(sql):
    # Do not silently migrate unfamiliar SQL or leak SQL results to the cloud.
    name = PG_MAPPING[sql]
    metric = 'pfa_postgres_' + name + '{job="postgres-health"}'
    return f'({metric} == {metric}) and on(job,instance) (pg_up{{job="postgres-health"}} == 1)'


def rewrite_promql(expr):
    # The cloud collector replaces the local Grafana metrics job.
    return expr.replace('grafana|', 'alloy|').replace('|grafana', '|alloy').replace(
        'job="grafana"', 'job="alloy"').replace('deployment="grafana"', 'deployment="alloy"')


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
            return obj.replace("prometheus|grafana|vector|cloudflared", "prometheus|alloy|vector|cloudflared")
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


def adapt_panels(panels, uid, logs_uid):
    for panel in panels:
        if "panels" in panel:
            panel["panels"] = list(adapt_panels(panel["panels"], uid, logs_uid))
        source = panel.get("datasource", {})
        source_uid = source.get("uid") if isinstance(source, dict) else source
        if source_uid == "postgres-ds":
            panel["datasource"] = {"type": "prometheus", "uid": uid}
            panel["targets"] = [postgres_target(t, uid) for t in panel["targets"]]
        elif source_uid == "victorialogs-ds" and not logs_uid:
            panel = text_panel(panel, "Raw application logs remain on the home server. This panel is not available in the metrics-only cloud setup.")
        elif any("grafana_alerting_alerts" in t.get("expr", "") for t in panel.get("targets", [])):
            panel = text_panel(panel, "[Open Grafana Cloud alert rules](/alerting/list). Active critical and warning alert instances are shown below.")
        yield panel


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


def dashboards(uid, logs_uid=None):
    for path in sorted((ROOT / "dashboards").glob("*.json")):
        dashboard = json.loads(path.read_text())
        dashboard["id"] = None
        dashboard["version"] = 0
        dashboard["panels"] = list(adapt_panels(dashboard["panels"], uid, logs_uid))
        if dashboard["uid"] == "logs-explorer" and not logs_uid:
            dashboard["templating"] = {"list": []}
        remove_debug_links(dashboard)
        yield retarget(dashboard, uid, logs_uid)


def alerts(uid, org_id=1, active=False):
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
    # When the entire laptop or upload path is down, Cloud can alert on absence.
    yield {"title": "cloud-collector", "folderUid": FOLDER_UID, "interval": 60, "rules": [{
        "uid": "pfa-cloud-collector-missing", "title": "Home server metrics stopped",
        "orgID": org_id, "folderUID": FOLDER_UID, "ruleGroup": "cloud-collector",
        "condition": "C", "data": [
            {"refId": "A", "datasourceUid": uid, "relativeTimeRange": {"from": 300, "to": 0},
             "model": {"refId": "A", "expr": 'absent_over_time(up{job="alloy"}[5m]) or on() vector(0)',
                       "instant": True, "range": False, "intervalMs": 15000, "maxDataPoints": 43200}},
            {"refId": "C", "datasourceUid": "__expr__", "relativeTimeRange": {"from": 0, "to": 0},
             "model": {"refId": "C", "type": "threshold", "expression": "A",
                       "datasource": {"type": "__expr__", "uid": "__expr__"},
                       "conditions": [{"evaluator": {"type": "gt", "params": [0]},
                                       "operator": {"type": "and"}, "query": {"params": ["C"]},
                                       "reducer": {"type": "last", "params": []}, "type": "query"}]}}
        ], "for": "2m", "noDataState": "Alerting", "execErrState": "Error",
        "annotations": {"summary": "No Alloy heartbeat received", "description": "Check K3s, internet connectivity and the Grafana Cloud token."},
        "labels": {"severity": "critical", "category": "availability"}, "isPaused": not active
    }]}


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

    def apply(self, ds, groups, metrics_uid, logs_uid):
        for uid, kind in [(metrics_uid, "prometheus"), (logs_uid, "victoriametrics-logs-datasource")]:
            if uid:
                actual = self.request("GET", "/api/datasources/uid/" + urllib.parse.quote(uid, safe=""))
                if actual["type"] != kind:
                    raise ValueError(f"Datasource {uid} must be {kind}")
        folder_path = "/api/folders/" + FOLDER_UID
        folder = self.request("GET", folder_path, missing=True)
        if folder and folder["title"] != FOLDER_TITLE:
            raise ValueError("Existing folder UID belongs to another folder")
        for dashboard in ds:
            prior = self.request("GET", "/api/dashboards/uid/" + dashboard["uid"], missing=True)
            if prior and prior["meta"].get("folderUid") != FOLDER_UID:
                raise ValueError(f"Dashboard UID collision: {dashboard['uid']}")
        for group in groups:
            path = f"/api/v1/provisioning/folder/{FOLDER_UID}/rule-groups/{group['title']}"
            prior = self.request("GET", path, missing=True) if folder else None
            expected = {r["uid"] for r in group["rules"]}
            if prior and {r["uid"] for r in prior.get("rules", [])} - expected:
                raise ValueError(f"Refusing to overwrite unrelated rules in {group['title']}")
            for rule in group["rules"]:
                previous = self.request("GET", "/api/v1/provisioning/alert-rules/" + rule["uid"], missing=True)
                if previous and (previous.get("folderUID") != FOLDER_UID or previous.get("ruleGroup") != group["title"]):
                    raise ValueError(f"Alert UID collision: {rule['uid']}")
        if folder is None:
            self.request("POST", "/api/folders", {"uid": FOLDER_UID, "title": FOLDER_TITLE})
        for dashboard in ds:
            self.request("POST", "/api/dashboards/db",
                         {"dashboard": dashboard, "folderUid": FOLDER_UID, "overwrite": True})
            print("Imported dashboard", dashboard["uid"])
        for group in groups:
            self.request("PUT", f"/api/v1/provisioning/folder/{FOLDER_UID}/rule-groups/{group['title']}", group)
            print("Imported rule group", group["title"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--metrics-uid", required=True, help="Cloud Prometheus datasource UID")
    parser.add_argument("--victorialogs-uid", help="Optional existing, privately reachable VictoriaLogs datasource UID")
    parser.add_argument("--url", default=os.getenv("GRAFANA_CLOUD_URL"))
    parser.add_argument("--output", type=Path, help="Write proposed import JSON (no credentials)")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--activate-alerts", action="store_true", help="Enable imported alerts after notification policies are verified")
    options = parser.parse_args()
    if options.activate_alerts and not options.apply:
        parser.error("--activate-alerts requires --apply")
    ds = list(dashboards(options.metrics_uid, options.victorialogs_uid))
    client = None
    org_id = 1
    if options.apply:
        token = os.getenv("GRAFANA_CLOUD_ADMIN_TOKEN")
        if not options.url or not token:
            parser.error("--apply requires the Grafana Cloud URL and GRAFANA_CLOUD_ADMIN_TOKEN")
        client = Grafana(options.url, token)
        org_id = client.request("GET", "/api/org")["id"]
    groups = list(alerts(options.metrics_uid, org_id, options.activate_alerts))
    if options.output:
        options.output.write_text(json.dumps({"dashboards": ds, "alertGroups": groups}, indent=2) + "\n")
    print(f"{len(ds)} dashboards, {sum(len(g['rules']) for g in groups)} alert rules; "
          + ("alerts active" if options.activate_alerts else "alerts paused"))
    if client:
        client.apply(ds, groups, options.metrics_uid, options.victorialogs_uid)
    else:
        print("Dry run: no cloud changes made.")


if __name__ == "__main__":
    main()
