#!/usr/bin/env bash
set -euo pipefail

settings=(HandleLidSwitch HandleLidSwitchExternalPower HandleLidSwitchDocked IdleAction)
directory=/etc/systemd/logind.conf.d
config=$directory/99-always-on.conf

install_settings() {
    if (( EUID != 0 )); then
        echo "Run sudo bash $0 to apply the settings." >&2
        exit 1
    fi
    mkdir -p "$directory"
    temporary=$(mktemp "$directory/.lid-settings.XXXXXX")
    trap 'rm -f -- "$temporary"' EXIT
    {
        echo '[Login]'
        printf '%s=ignore\n' "${settings[@]}"
    } > "$temporary"
    chmod 0644 "$temporary"
    if [[ -e $config ]] && ! cmp -s "$temporary" "$config"; then
        cp -a -- "$config" "$config.backup.$(date +%s%N)"
    fi
    mv -fT -- "$temporary" "$config"
    trap - EXIT
    echo "Installed $config. Reloading systemd-logind."
    systemctl reload systemd-logind
    sleep 2
}

case "${1:-}" in
    '') install_settings ;;
    --check) ;;
    *) echo "Usage: $0 [--check]" >&2; exit 2 ;;
esac

status=0
for setting in "${settings[@]}"; do
    value=$(busctl get-property org.freedesktop.login1 /org/freedesktop/login1 \
        org.freedesktop.login1.Manager "$setting")
    echo "$setting ${value#s }"
    if [[ $value != 's "ignore"' ]]; then
        status=1
    fi
done

echo "Sampling CPU usage and suspend errors for 10 seconds..."
pid=$(systemctl show --value -p MainPID systemd-logind)
cpu_ticks() {
    awk '{print $14 + $15}' "/proc/$pid/stat"
}
since=$(date '+%F %T.%6N')
start=$(cpu_ticks)
sleep 10
finish=$(cpu_ticks)
awk -v ticks="$((finish - start))" -v hz="$(getconf CLK_TCK)" \
    'BEGIN {printf "systemd-logind CPU: %.1f%% of one core\n", 100*ticks/(10*hz)}'
errors=$(journalctl -u systemd-logind --since "$since" --no-pager -q -o cat |
    awk '/Failed to execute suspend operation|Unit suspend.target is masked/ {count++; last=$0}
         END {if (count) print last > "/dev/stderr"; print count+0}')
echo "Suspend error messages: $errors"
if (( errors > 0 || status != 0 )); then
    echo "Check failed. Review the live settings and errors above." >&2
    exit 1
fi
echo "Verified lid settings and zero suspend errors during the sample."
