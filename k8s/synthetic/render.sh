#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
kubectl -n pfa create configmap synthetic-script --from-file=check.py --from-file=receipt.png --dry-run=client -o yaml > ../apps/synthetic-script.yaml
