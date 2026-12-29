#!/usr/bin/env bash
# Run from a trusted checkout as the operator who connects to varavu-oci.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $EUID != 0 ]] || { echo 'Run as your normal GitHub and SSH user' >&2; exit 1; }
user=$(id -un)
[[ $user =~ ^[a-zA-Z_][a-zA-Z0-9_.-]*$ ]] || exit 1
base=/opt/varavu-ci
timer=varavu-promote.timer
case ${1:-} in
  prepare|start)
    if systemctl is-active --quiet "$timer"; then
      echo 'CI session already active. Run varavu ci status or varavu ci stop.' >&2
      exit 1
    fi
    if [[ $1 == prepare ]]; then
      sudo python3 -I scripts/ci/compose-ci.py prepare
      exit 0
    fi
    sudo test -s /etc/varavu-ci/images.env || { echo 'Run varavu ci prepare while K3s is up.' >&2; exit 1; }
    mode=$(systemctl show -p ActiveState --value k3s)
    [[ $mode == active || $mode == inactive ]] || exit 1
    # The timer must never execute a script from a writable working tree.
    sudo install -d -m 700 "$base/scripts"
    sudo install -m 600 scripts/ci/promote-compose.py scripts/{prepare-runtime.py,runtime_spec.py,varavu} "$base/scripts/"
    sudo tee /etc/systemd/system/varavu-promote.service >/dev/null <<UNIT
[Unit]
Description=Sync merged Varavu images across Fedora and OCI
After=docker.service network-online.target

[Service]
Type=oneshot
UMask=0077
Environment=HOME=/root GIT_TERMINAL_PROMPT=0
ExecStart=/usr/bin/python3 -IB $base/scripts/promote-compose.py $user
TimeoutStartSec=30min
UNIT
    sudo tee "/etc/systemd/system/$timer" >/dev/null <<'UNIT'
[Unit]
Description=Watch Varavu master for merged image promotions

[Timer]
OnActiveSec=15s
OnUnitInactiveSec=2min
AccuracySec=10s
UNIT
    sudo systemctl daemon-reload
    sudo -v
    sudo python3 -IB "$base/scripts/promote-compose.py" --seed
    if [[ $mode == active ]]; then
      echo 'Using the existing K3s registry and runner. Starting image sync only.'
    else
      gh api --method POST repos/verginjose/Personal-Finance-Assistant/actions/runners/registration-token --jq .token |
        sudo -n python3 -I scripts/ci/compose-ci.py up
    fi
    if ! sudo systemctl start "$timer"; then
      if [[ $mode == inactive ]]; then sudo python3 -I scripts/ci/compose-ci.py down; fi
      exit 1
    fi
    if [[ $mode == inactive ]]; then
      sudo scripts/portainer.sh start || echo 'CI active. Retry the dashboard with varavu portainer start.' >&2
    fi
    ;;
  stop|down)
    if sudo test -e /run/varavu-ci/registry-in-use; then
      busy=$(gh api repos/verginjose/Personal-Finance-Assistant/actions/runners --jq '.runners[] | select(.name=="pfa-compose-fedora") | .busy')
      [[ $busy != true ]] || { echo 'Runner busy. Wait for the workflow to finish.' >&2; exit 1; }
    fi
    if systemctl is-active --quiet "$timer"; then sudo systemctl stop "$timer"; fi
    if [[ $(systemctl show -p ActiveState --value varavu-promote.service) =~ ^(active|activating)$ ]]; then
      echo 'Waiting for the current image sync to finish.'
      while [[ $(systemctl show -p ActiveState --value varavu-promote.service) =~ ^(active|activating)$ ]]; do sleep 2; done
    fi
    if sudo test -e /run/varavu-ci/registry-in-use; then
      sudo python3 -I scripts/ci/compose-ci.py down
      if ! systemctl is-active --quiet varavu.service; then
        sudo scripts/portainer.sh pause
      fi
    fi
    ;;
  status)
    if sudo test -e /run/varavu-ci/registry-in-use; then
      sudo python3 -I scripts/ci/compose-ci.py status
    else
      echo 'Compose CI is stopped.'
    fi
    systemctl show -p ActiveState k3s
    systemctl list-timers --all "$timer"
    sudo journalctl -u varavu-promote.service -n 15 --no-pager
    ;;
  *) echo "Usage: $0 prepare|start|status|stop" >&2; exit 2 ;;
esac
