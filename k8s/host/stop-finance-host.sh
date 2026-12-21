#!/usr/bin/env bash
# Stop the local k3s cluster and legacy Finance Docker containers.
# Persistent volumes and images are retained.
set -euo pipefail

K3S_DATA_DIR="${K3S_DATA_DIR:-/var/lib/rancher/k3s}"

step() { printf '\n==> %s\n' "$*"; }
ok()   { printf '    %s\n' "$*"; }
warn() { printf '    warn: %s\n' "$*" >&2; }

# Also cover direct calls to this helper. After ./stop.sh the primary
# StatefulSet is already absent, so no second dump is produced.
if systemctl is-active --quiet k3s; then
  export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/k3s.yaml}"
  bash "$(dirname "${BASH_SOURCE[0]}")/backup-postgres.sh" --before-stop
fi

# ── legacy Docker containers ─────────────────────────────────────────────────
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  step 'docker containers'
  ids=()
  mapfile -t ids < <(docker ps -aq --filter label=com.docker.compose.project=personal-finance-assistant)
  # Hand-started containers carry no compose labels; match project names only.
  while IFS=' ' read -r id name; do
    case "${name}" in
      pfa-*) ids+=("${id}") ;;
    esac
  done < <(docker ps -a --format '{{.ID}} {{.Names}}')
  if ((${#ids[@]})); then
    mapfile -t ids < <(printf '%s\n' "${ids[@]}" | sort -u)
    docker rm -f "${ids[@]}" >/dev/null
    ok "removed ${#ids[@]} docker container(s); volumes retained"
  else
    ok 'none running'
  fi
else
  warn 'docker is not available or its daemon is not running; skipping'
fi

# ── k3s and the containers it owns ──────────────────────────────────────────
step 'k3s containers'
k3s_shims() {
  pgrep -f "${K3S_DATA_DIR}/data/.*/bin/containerd-shim" 2>/dev/null || true
}
if systemctl is-active --quiet k3s 2>/dev/null || [[ -n "$(k3s_shims)" ]]; then
  if [[ -x /usr/local/bin/k3s-killall.sh ]]; then
    ok 'stopping k3s and reaping its containers (sudo)'
    sudo /usr/local/bin/k3s-killall.sh || warn 'k3s-killall.sh reported an error; verifying containers anyway'
  else
    sudo systemctl stop k3s
    if [[ -n "$(k3s_shims)" ]]; then
      sudo pkill -TERM -f "${K3S_DATA_DIR}/data/.*/bin/containerd-shim" || true
    fi
  fi
else
  ok 'k3s is not running'
fi
for _ in $(seq 1 30); do
  [[ -z "$(k3s_shims)" ]] && break
  sleep 1
done
if [[ -n "$(k3s_shims)" ]]; then
  warn 'k3s containers are still running:'
  while IFS= read -r pid; do
    ps -o pid=,args= -p "${pid}" 2>/dev/null | cut -c1-160
  done < <(k3s_shims)
  exit 1
fi
if systemctl is-active --quiet k3s 2>/dev/null; then
  warn 'k3s is still running'
  exit 1
fi
ok 'no k3s containers running'
