#!/usr/bin/env bash
set -euo pipefail

usage() {
    cat <<'USAGE'
Usage: sudo ./k8s/host/install-thermal-guard.sh --redis-host HOST [--redis-port PORT]
       [--password-file FILE] [--install-only]

Install the Varavu thermal guard on Fedora and enable it at boot. The Redis
endpoint must be private and have a pfa-thermal ACL user allowed to SET only
pfa:home-safe:thermal. Redis and Kubernetes configuration are managed separately.

Enter the scoped password at the hidden prompt, supply a password file, or
rerun with the credential already installed at /etc/varavu/thermal-redis-password.
Use --install-only to stage files without starting or restarting the service.
USAGE
}

redis_host=
redis_port=6379
password_file=
install_only=false
while (( $# )); do
    case "$1" in
        --redis-host|--redis-port|--password-file)
            if (( $# < 2 )) || [[ -z "$2" || "$2" == --* ]]; then
                printf 'Missing value for %s\n' "$1" >&2
                exit 2
            fi
            case "$1" in
                --redis-host) redis_host=$2 ;;
                --redis-port) redis_port=$2 ;;
                --password-file) password_file=$2 ;;
            esac
            shift 2
            ;;
        --install-only) install_only=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
    esac
done

if [[ ! "$redis_host" =~ ^[[:alnum:]][[:alnum:].:_-]*$ && "$redis_host" != ::1 ]] ||
    [[ ! "$redis_port" =~ ^[0-9]{1,5}$ ]] ||
    (( 10#$redis_port < 1 || 10#$redis_port > 65535 )); then
    printf 'Provide a private Redis hostname or IP and a valid port.\n' >&2
    exit 2
fi
redis_port=$((10#$redis_port))
if (( EUID != 0 )); then
    printf 'Run the installer with sudo.\n' >&2
    exit 1
fi

# shellcheck source=/dev/null
source /etc/os-release
if [[ "${ID:-}" != fedora || ! -d /run/systemd/system ]]; then
    printf 'Run this installer on the Fedora host with systemd.\n' >&2
    exit 1
fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
config_dir=/etc/varavu
credential="$config_dir/thermal-redis-password"
unit=varavu-thermal-guard.service

if [[ -n "$password_file" ]]; then
    password="$(cat -- "$password_file")"
elif [[ -f "$credential" ]]; then
    password="$(cat -- "$credential")"
else
    if ! IFS= read -rs -p 'Scoped pfa-thermal Redis password: ' password </dev/tty; then
        printf 'Provide a password file for unattended installs.\n' >&2
        exit 1
    fi
    printf '\n'
fi
if [[ -z "$password" || "$password" == *$'\n'* || "$password" == *$'\r'* ]]; then
    printf 'The Redis password must be a nonempty single line.\n' >&2
    exit 1
fi

packages=()
[[ -x /usr/bin/python3 ]] || packages+=(python3)
if ! command -v redis-cli >/dev/null && ! command -v valkey-cli >/dev/null; then
    packages+=(valkey)
fi
if (( ${#packages[@]} )); then
    dnf install -y "${packages[@]}"
fi
if ! command -v nvidia-smi >/dev/null; then
    printf 'nvidia-smi is required. Install the Fedora NVIDIA driver for this host first.\n' >&2
    exit 1
fi
if ! cli="$(command -v redis-cli || command -v valkey-cli)"; then
    printf 'Redis or Valkey CLI installation failed.\n' >&2
    exit 1
fi
# An existing guard's state is left intact. On an empty keyspace this publishes
# the degraded state for at most 12 seconds, which is already the missing-key policy.
if ! probe="$(REDISCLI_AUTH="$password" timeout 5 "$cli" -e --raw -h "$redis_host" -p "$redis_port" \
    --user pfa-thermal SET pfa:home-safe:thermal hot NX EX 12 2>&1)" ||
    [[ -n "$probe" && "$probe" != OK ]]; then
    printf 'Redis preflight failed. Check private connectivity and the scoped pfa-thermal credentials.\n' >&2
    exit 1
fi

install -d -m 0750 -o root -g root "$config_dir"
install -d -m 0755 -o root -g root /opt/varavu/requests
credential_tmp="$(mktemp "$config_dir/.thermal-password.XXXXXXXX")"
environment_tmp="$(mktemp "$config_dir/.thermal-environment.XXXXXXXX")"
trap 'rm -f -- "$credential_tmp" "$environment_tmp"' EXIT
printf '%s\n' "$password" > "$credential_tmp"
unset password
printf 'PFA_THERMAL_REDIS_HOST=%s\nPFA_THERMAL_REDIS_PORT=%s\n' "$redis_host" "$redis_port" > "$environment_tmp"
install -m 0644 -o root -g root "$root/requests/home_thermal_guard.py" "$root/requests/laptop_guard.py" /opt/varavu/requests/
install -m 0644 -o root -g root "$root/k8s/host/$unit" "/etc/systemd/system/$unit"
mv -fT -- "$credential_tmp" "$credential"
mv -fT -- "$environment_tmp" "$config_dir/thermal-guard.env"

systemctl daemon-reload
if [[ "$install_only" == true ]]; then
    printf 'Guard files installed. Start the service with sudo systemctl enable --now %s\n' "$unit"
else
    systemctl enable "$unit"
    systemctl restart "$unit"
    systemctl is-enabled "$unit"
    systemctl is-active "$unit"
    printf 'View guard logs with sudo journalctl -u %s -f\n' "$unit"
fi
