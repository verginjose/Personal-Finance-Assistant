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
if ! id -u varavu-metrics >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin varavu-metrics
fi
if [[ -L /run/varavu-laptop-metrics ]]; then
    rm -f -- /run/varavu-laptop-metrics
fi
if [[ -d /run/private/varavu-laptop-metrics && ! -e /run/varavu-laptop-metrics ]]; then
    mv -- /run/private/varavu-laptop-metrics /run/varavu-laptop-metrics
fi
install -D -m 0644 laptop_metrics.py /opt/varavu/laptop_metrics.py
install -D -m 0644 website_probe.py /opt/varavu/website_probe.py
install -d -m 0755 -o "${SUDO_USER:-root}" /var/lib/varavu-backup
install -m 0644 varavu-website-probe.{service,timer} /etc/systemd/system/
install -m 0644 varavu-laptop-metrics.service /etc/systemd/system/varavu-laptop-metrics.service
systemctl daemon-reload
systemctl enable varavu-laptop-metrics.service
systemctl restart varavu-laptop-metrics.service
systemctl is-active varavu-laptop-metrics.service
systemctl enable --now varavu-website-probe.timer
