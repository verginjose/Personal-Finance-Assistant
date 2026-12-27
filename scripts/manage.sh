#!/usr/bin/env bash
# Interactive only. Restrict operations to Varavu services and systemd units.
set -euo pipefail
runtime=/opt/varavu-compose/scripts/runtime.sh
[[ -x $runtime && $EUID == 0 ]] || { echo "Run sudo ./scripts/manage.sh on the Varavu host"; exit 1; }
containers() { docker ps -aq --filter label=com.docker.compose.project=varavu; }
while true; do
  echo
  systemctl show -p Id,ActiveState,UnitFileState k3s.service varavu.service
  echo '1 Status   2 Resource usage   3 Logs   4 Restart one Compose container'
  echo '5 Start Compose   6 Start K3s   7 Stop Compose   q Quit'
  read -rp '> ' choice || break
  case "$choice" in
    1) if systemctl is-active --quiet k3s; then k3s kubectl -n pfa get pods
       else docker ps -a --filter label=com.docker.compose.project=varavu --format 'table {{.Names}}\t{{.Status}}'; fi ;;
    2) if systemctl is-active --quiet k3s; then k3s kubectl -n pfa top pods
       else containers | xargs -r docker stats --no-stream; fi ;;
    3|4)
       if systemctl is-active --quiet k3s; then
         journalctl --no-pager -n 40 -u k3s
         continue
       fi
       mapfile -t ids < <(containers)
       (("${#ids[@]}")) || continue
       for i in "${!ids[@]}"; do printf '%s ' "$i"; docker inspect -f '{{.Name}}' "${ids[i]}"; done
       read -rp 'Container number: ' i
       [[ $i =~ ^(0|[1-9][0-9]?)$ && $i -lt ${#ids[@]} ]] || continue
       if [[ $choice == 3 ]]; then docker logs --tail 60 "${ids[i]}"
       else
         read -rp 'Type restart to confirm: ' answer
         if [[ $answer == restart ]]; then docker restart --timeout 90 "${ids[i]}"; fi
       fi ;;
    5|6|7)
       read -rp 'This may stop the entire active stack. Type switch to proceed: ' answer
       [[ $answer == switch ]] || continue
       case $choice in 5) "$runtime" compose ;; 6) "$runtime" k3s ;; 7) "$runtime" stop ;; esac ;;
    q) break ;;
  esac
done
