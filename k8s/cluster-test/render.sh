#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 routes.py > routes.txt
kubectl -n pfa create configmap cluster-test-script --from-file=routes.txt --from-file=receipt.png --from-file=../../requests/large-receipt-image-dataset-SRD/1000-receipt.jpg --dry-run=client -o yaml > ../apps/cluster-test-script.yaml
kubectl -n pfa create configmap cluster-test-code --from-file=check.py --dry-run=client -o yaml > ../apps/cluster-test-code.yaml
