#!/usr/bin/env bash
# Run from a trusted checkout as the operator who connects to varavu-oci.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $EUID != 0 ]] || { echo 'Run as your normal GitHub and SSH user' >&2; exit 1; }
user=$(id -un)
[[ $user =~ ^[a-zA-Z_][a-zA-Z0-9_.-]*$ ]] || exit 1
base=/opt/varavu-ci
timer=varavu-promote.timer
case ${1:-} in
  prepare)
    sudo python3 -I scripts/compose-ci.py prepare
    # The timer must never execute a script from a writable working tree.
    sudo install -d -m 700 "$base/scripts"
    sudo install -m 600 scripts/{promote-compose.py,prepare-runtime.py,runtime_spec.py,varavu} "$base/scripts/"
    sudo tee /etc/systemd/system/varavu-promote.service >/dev/null <<UNIT
[Unit]
Description=Deploy merged Varavu images to the active Compose runtime
ConditionPathExists=/run/varavu-ci/registry-in-use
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
    ;;
  up)
    sudo -v
    sudo python3 -IB "$base/scripts/promote-compose.py" --seed
    gh api --method POST repos/verginjose/Personal-Finance-Assistant/actions/runners/registration-token --jq .token |
      sudo -n python3 -I scripts/compose-ci.py up
    sudo systemctl start "$timer"
    ;;
  down)
    sudo systemctl stop "$timer"
    sudo python3 -I scripts/compose-ci.py down
    ;;
  status)
    sudo python3 -I scripts/compose-ci.py status
    systemctl list-timers --all "$timer"
    sudo journalctl -u varavu-promote.service -n 15 --no-pager
    ;;
  *) echo "Usage: $0 prepare|up|status|down" >&2; exit 2 ;;
esac
