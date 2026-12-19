#!/usr/bin/env bash
# Run once on the Fedora host and after updating the host collector.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
if (( EUID != 0 || $# > 1 )) || [[ -n "${1:-}" && "$1" != --gpu-temperature ]]; then
    echo 'Usage: sudo bash k8s/host/install-laptop-metrics.sh [--gpu-temperature]' >&2
    exit 1
fi
override=/etc/systemd/system/varavu-laptop-metrics.service.d/50-varavu-gpu-temperature.conf
if [[ "${1:-}" == --gpu-temperature ]]; then
    if [[ ! -x /usr/bin/nvidia-smi ]]; then
        echo 'GPU temperature requires /usr/bin/nvidia-smi on the Fedora host.' >&2
        exit 1
    fi
    install -D -m 0644 gpu-temperature.conf "$override"
else
    rm -f -- "$override"
fi
install -D -m 0644 laptop_metrics.py /opt/varavu/laptop_metrics.py
install -m 0644 varavu-laptop-metrics.service /etc/systemd/system/varavu-laptop-metrics.service
systemctl daemon-reload
systemctl enable varavu-laptop-metrics.service
systemctl restart varavu-laptop-metrics.service
systemctl is-active varavu-laptop-metrics.service
