#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 routes.py > routes.txt
kubectl -n pfa create configmap synthetic-script --from-file=check.py --from-file=routes.txt --from-file=receipt.png --dry-run=client -o yaml > ../apps/synthetic-script.yaml
