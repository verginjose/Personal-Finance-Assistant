#!/usr/bin/env python3
"""Verify Axum registrations and Query dispatch paths against the offline matrix."""

from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
METHODS = "get|post|put|patch|delete"
AXUM = re.compile(
    r'\.route\(\s*"([^"]+)"\s*,\s*((?:rt::)?\w+\([^\n]+)'
    rf'((?:\s*\.(?:{METHODS})\([^\n]+)*)'
)
QUERY_PATH = re.compile(r'"(/query/[^"]+)"')


def source(path):
    return (ROOT / path).read_text()


def axum_routes():
    routes = set()
    for service in ("auth-service", "command-service"):
        for file in (ROOT / service / "rust").rglob("*.rs"):
            for path, first, chained in AXUM.findall(file.read_text()):
                if path.startswith(("/actuator/", "/internal/")) or path.endswith("/health"):
                    continue
                if path.startswith("/api/"):
                    path = path[4:]
                if path.startswith("/notifications"):
                    path = "/command" + path
                for method in re.findall(rf'(?:^|\.)\s*(?:rt::)?({METHODS})\(', first + chained):
                    routes.add((method.upper(), path))
    return routes


def query_routes():
    files = ["ledger/mod.rs", "planning/mod.rs", "analytics.rs", "groups.rs"]
    routes = {
        path
        for file in files
        for path in QUERY_PATH.findall(source(f"query-service/rust/{file}"))
        if not path.endswith("/")
    }
    routes.update({
        "/query/dashboard",
        "/query/entries/{id}",
        "/query/goals/{id}/transactions",
        "/query/analytics/goals/{id}/forecast",
        "/query/groups/{group_id}",
        "/query/groups/{group_id}/expenses/{expense_id}",
    })
    groups = source("query-service/rust/groups.rs")
    dispatch = groups.split("match parts[1] {", 1)[1].split("\n        _ =>", 1)[0]
    for branch in dispatch.splitlines():
        if "=>" in branch:
            routes.update(
                "/query/groups/{group_id}/" + suffix
                for suffix in re.findall(r'"([a-z-]+)"', branch.split("=>", 1)[0])
            )
    return {("GET", path) for path in routes}


def unclassified_calls(declared):
    api_call = re.compile(
        r"""\bapi\.(get|post|put|patch|delete|upload|raw)\(\s*(?:(['"])(GET|POST|PUT|PATCH|DELETE)\2,\s*)?(['"`])([^\n]+?)\4"""
    )
    for file in (ROOT / "frontend/js").rglob("*.js"):
        for call in api_call.finditer(file.read_text()):
            method, _, raw_method, _, path = call.groups()
            method = raw_method or ("POST" if method == "upload" else method.upper())
            path = re.sub(r"\$\{[^}]+\}", "_", path.split("?", 1)[0])
            if file.name == "splitwise-import.js" and path in ("_/import", "_/preview"):
                path = "/command/groups/_/splitwise/" + path.split("/")[1]
            if not path.startswith("/"):
                continue
            segment_path = re.sub(r"^/api/", "/", path)
            matched = any(
                method == verb and re.fullmatch(
                    re.sub(r"\\\{[^}]+\\\}", r"[^/]+", re.escape(pattern)),
                    segment_path,
                )
                for verb, pattern in declared
            )
            if not matched:
                yield f"{file.relative_to(ROOT)}: {method} {path}"


def main():
    registered = axum_routes() | query_routes()
    matrix = re.findall(
        r'^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \|',
        source("docs/offline-capability-matrix.md"),
        flags=re.MULTILINE,
    )
    declared = set(matrix)
    for method, path in sorted(registered - declared):
        print(f"Missing offline classification: {method} {path}", file=sys.stderr)
    for method, path in sorted(declared - registered):
        print(f"Unmatched offline classification: {method} {path}", file=sys.stderr)
    if len(declared) != len(matrix):
        print("Duplicate method and path in offline capability matrix", file=sys.stderr)
        return 1
    unmatched_calls = list(unclassified_calls(declared))
    for call in unmatched_calls:
        print(f"Missing offline client classification: {call}", file=sys.stderr)
    return int(registered != declared or bool(unmatched_calls))


if __name__ == "__main__":
    sys.exit(main())
