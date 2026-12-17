#!/usr/bin/env python3
"""Select the requested candidate or existing maintenance-branch targets."""
import argparse
import json
import os
import subprocess

COMPONENTS = json.loads(r'''{
  "buildkit": {
    "format": "sarif",
    "category": "buildkit-candidate",
    "branch": "",
    "context": "k8s/system/buildkit-image",
    "timeout": 30,
    "report": "buildkit-candidate.sarif",
    "strict": false,
    "concurrency": false
  },
  "grafana": {
    "format": "json",
    "category": "",
    "branch": "",
    "context": "k8s/ci/grafana-image",
    "timeout": 20,
    "report": "grafana-candidate.json",
    "strict": false,
    "concurrency": false
  },
  "postgres": {
    "format": "sarif",
    "category": "postgres-candidate",
    "branch": "security/postgres-alpine-os-updates",
    "context": "k8s/ci/postgres-image",
    "timeout": 30,
    "report": "postgres-candidate.sarif",
    "strict": false,
    "concurrency": false
  },
  "rabbitmq": {
    "format": "json",
    "category": "",
    "branch": "security/rabbitmq-os-patched",
    "context": "k8s/ci/rabbitmq-image",
    "timeout": 30,
    "report": "rabbitmq-candidate.json",
    "strict": false,
    "concurrency": false
  },
  "registry-gc": {
    "format": "sarif",
    "category": "registry-gc-candidate",
    "branch": "security/code-scanning-remediation-20261203",
    "context": "k8s/ci/registry-gc-tools",
    "timeout": 30,
    "report": "registry-gc-candidate.sarif",
    "strict": true,
    "concurrency": true
  },
  "registry-os": {
    "format": "json",
    "category": "",
    "branch": "",
    "context": "k8s/ci/registry-os-image",
    "timeout": 20,
    "report": "registry-candidate.json",
    "strict": false,
    "concurrency": false
  },
  "runner": {
    "format": "sarif",
    "category": "image-ghcr.io/actions/actions-runner",
    "branch": "security/code-scanning-remediation-20261203",
    "context": "k8s/ci/runner-image",
    "timeout": 30,
    "report": "runner-candidate.sarif",
    "strict": false,
    "concurrency": true
  }
}''')
WORKFLOW = ".github/workflows/publish-infrastructure.yml"
HELPERS = "k8s/ci/infrastructure-candidates/"

def select(event, ref, component, changed):
    if event == "workflow_dispatch":
        if component not in COMPONENTS:
            raise ValueError("Unknown infrastructure component")
        return [component]
    if event != "push":
        return []
    selected = []
    for name, cfg in COMPONENTS.items():
        if not cfg["branch"] or ref != "refs/heads/" + cfg["branch"]:
            continue
        legacy = f".github/workflows/publish-{name}-candidate.yml"
        def matches(path):
            if path in (WORKFLOW, legacy) or path.startswith(HELPERS):
                return True
            context = cfg["context"] + "/"
            if name in ("registry-gc", "runner"):
                return path == context + "Dockerfile"
            return path.startswith(context)
        if any(matches(path) for path in changed):
            selected.append(name)
    return selected

def matrices(selected):
    result = {"sarif": [], "json": []}
    for name in selected:
        cfg = COMPONENTS[name]
        result[cfg["format"]].append({
            "component": name, "report": cfg["report"], "category": cfg["category"],
            "timeout": cfg["timeout"], "strict": cfg["strict"],
            "concurrency": cfg["concurrency"],
        })
    return result

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--event", required=True)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--component", default="")
    parser.add_argument("--before", default="")
    parser.add_argument("--after", default="")
    args = parser.parse_args()
    changed = []
    if args.event == "push":
        before = args.before
        if not before or set(before) == {"0"}:
            changed = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", args.after], text=True).splitlines()
        else:
            changed = subprocess.check_output(["git", "diff", "--name-only", before, args.after], text=True).splitlines()
    result = matrices(select(args.event, args.ref, args.component, changed))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        for kind, rows in result.items():
            print(f"{kind}={json.dumps(rows, separators=(',', ':'))}", file=out)

if __name__ == "__main__":
    main()
