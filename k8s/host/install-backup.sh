#!/usr/bin/env bash
# Run as the laptop user with access to the local cluster.
set -euo pipefail
cd "$(dirname "$0")"
test -r "$HOME/.kube/k3s.yaml" || { echo "Missing ~/.kube/k3s.yaml" >&2; exit 1; }
test -w /var/lib/varavu-backup || {
    echo "Install the laptop metrics helper first to create the backup marker directory." >&2
    exit 1
}
command -v podman >/dev/null || { echo "Install rootless Podman for restore checks" >&2; exit 1; }
install -Dm755 -t "$HOME/.local/lib/varavu" backup-postgres.sh test-postgres-restore.sh
install -Dm644 -t "$HOME/.config/systemd/user" varavu-{backup,restore-check}.{service,timer}
systemctl --user daemon-reload
systemctl --user enable --now varavu-backup.timer
systemctl --user start varavu-backup.service
systemctl --user enable --now varavu-restore-check.timer
systemctl --user start varavu-restore-check.service
