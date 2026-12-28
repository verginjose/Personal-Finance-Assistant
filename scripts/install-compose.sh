#!/usr/bin/env bash
# One-host Fedora migration. Run from the repository with sudo.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
export HOME=/root KUBECONFIG=/etc/rancher/k3s/k3s.yaml
unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME
src=$(cd "$(dirname "$0")/.." && pwd -P)
app=/opt/varavu-compose
etc=/etc/varavu
unit=/etc/systemd/system
drop=$unit/k3s.service.d/varavu.conf
fail() { echo "$*" >&2; exit 1; }
case ${1:-} in
  -h|--help) echo "sudo ./scripts/install-compose.sh [--prepare-only]"; exit ;;
  ''|--prepare-only) ;;
  *) fail "Unknown option" ;;
esac
(( EUID == 0 )) || fail "Run with sudo"
exec 8>/run/varavu-install.lock
flock -n 8 || fail "Installer already running"
[[ ! -e /srv/varavu && ! -L /srv/varavu ]] || fail "Existing shared data detected. Refusing to overwrite."
[[ ! -e $drop && ! -e $unit/varavu.service ]] || fail "Service already installed"
for dir in "$etc" "$app"; do
  if [[ -e $dir || -L $dir ]]; then
    [[ ! -L $dir && -f $dir/.varavu-preparation && $(stat -c %u "$dir") == 0 ]] || fail "Unexpected directory $dir"
  fi
done
for legacy in "$etc"/{compose.env,live.json,metrics,postgres-tls,pg-security,rabbitmq.conf}; do
  [[ ! -e $legacy ]] || fail "Legacy plaintext inputs found. Secure them before retrying."
done
command -v systemd-creds >/dev/null || fail "systemd-creds required"
systemctl is-active --quiet k3s || fail "Start K3s before migration"
[[ -x /usr/local/bin/k3s-killall.sh ]] || fail "Missing K3s shutdown utility"
[[ $(kubectl get nodes -o name | wc -l) == 1 ]] || fail "Expected one local node"
kubectl -n pfa get pod postgres-primary-0 >/dev/null
kubectl get namespace workspace-system >/dev/null 2>&1 || kubectl create namespace workspace-system
for dir in "$etc" "$app"; do
  install -d -m 700 "$dir"
  touch "$dir/.varavu-preparation"
done
cd "$src"
for file in docker-compose.yml compose.shared.yml compose.monitoring.yml compose.grafana-cloud.yml scripts/{runtime_spec.py,container-metrics.py,runtime.sh,migrate-storage.sh,prepare-runtime.py} scripts/systemd/{varavu-sampler.service,varavu-sampler.timer,varavu.service,k3s-varavu.conf} k8s/{finance-deployment.py,host/backup-postgres.sh} k8s/optional/grafana-cloud-cutover/{canary-prometheus.yml,postgres-queries.yaml} observability/prometheus/{render-cloud.py,compose.yml}; do
  mode=644
  if [[ $file == *.sh ]]; then mode=755; fi
  install -D -m "$mode" "$file" "$app/$file"
done
cd "$app"
scripts/migrate-storage.sh plan > "$etc/plan"
cat "$etc/plan"
packages=()
command -v docker >/dev/null || packages+=(moby-engine)
docker compose version >/dev/null 2>&1 || packages+=(docker-compose)
command -v skopeo >/dev/null || packages+=(skopeo)
command -v rsync >/dev/null || packages+=(rsync)
python3 -I -c 'import yaml' 2>/dev/null || packages+=(python3-pyyaml)
if (( ${#packages[@]} )); then dnf install -y "${packages[@]}"; fi
systemctl start docker
docker compose version
docker info >/dev/null
[[ -z $(docker ps -aq --filter label=com.docker.compose.project=varavu) ]] || fail "Existing Docker project"
if ! docker info --format '{{json .Runtimes}}' | grep -q '"nvidia"'; then
  command -v nvidia-ctk >/dev/null || fail "Install NVIDIA Container Toolkit before migrating OCR"
  [[ -z $(docker ps -q) ]] || fail "Docker is busy. Configure NVIDIA runtime first."
  if [[ -f /etc/docker/daemon.json && ! -e $etc/docker-before.json ]]; then
    cp /etc/docker/daemon.json "$etc/docker-before.json"
  fi
  nvidia-ctk runtime configure --runtime=docker
  systemctl restart docker
fi
python3 -I scripts/prepare-runtime.py
"$src/scripts/enable-cluster-test.sh"
systemd-run --wait --pipe --collect --working-directory="$app" \
  -p RuntimeDirectory=varavu -p RuntimeDirectoryMode=0700 -p UMask=0077 \
  "$app/scripts/runtime.sh" preflight
# Match the data format before taking the original services offline.
python3 -I - <<'PYTHON'
import json, subprocess, yaml
services = yaml.safe_load(open('docker-compose.yml'))['services']
for name in ('postgres-primary', 'postgres-replica', 'minio', 'redis', 'rabbitmq'):
    sts = json.loads(subprocess.check_output(['kubectl', '-n', 'pfa', 'get', 'sts', name, '-o', 'json']))
    if sts['spec']['template']['spec']['containers'][0]['image'] != services[name]['image']:
        raise SystemExit('Image mismatch for ' + name)
PYTHON
bytes=0
while read -r name path; do
  size=$(du -sb "$path" | cut -f1)
  bytes=$((bytes + size))
done < "$etc/plan"
avail=$(df -B1 --output=avail /srv | tail -1)
(( avail > 2 * bytes + 2147483648 )) || fail "Insufficient space for shared storage and backup"
if [[ ${1:-} == --prepare-only ]]; then echo "Prepared. K3s remains active."; exit; fi

# Before the first Compose write the original volumes are authoritative.
# After that point recovery must always use the shared data.
phase=original
recover() {
  local status=$?
  trap - EXIT
  if (( status == 0 )); then return; fi
  set +e
  echo "Migration failed during $phase" >&2
  if [[ $phase == original ]]; then
    systemctl enable --now k3s &&
      kubectl wait --for=condition=Ready nodes --all --timeout=180s &&
      python3 -I k8s/finance-deployment.py resume ||
      echo "Check K3s and run the resume action after recovery." >&2
  else
    echo "Keep /srv/varavu. Inspect journalctl -u varavu. Recover with sudo /opt/varavu-compose/scripts/runtime.sh k3s" >&2
  fi
  exit "$status"
}
k8s/host/backup-postgres.sh --before-stop
trap recover EXIT
python3 -I k8s/finance-deployment.py pause
systemctl disable k3s
/usr/local/bin/k3s-killall.sh
scripts/migrate-storage.sh stage "$etc/plan"
install -d -m 700 /srv/varavu-backups
BACKUP_DIR=/srv/varavu-backups scripts/runtime.sh backup
install -m 644 scripts/systemd/varavu.service "$unit/varavu.service"
install -D -m 644 scripts/systemd/k3s-varavu.conf "$drop"
install -m 644 scripts/systemd/varavu-sampler.{service,timer} "$unit/"
systemctl daemon-reload
install -Dm755 "$src/scripts/varavu" /usr/local/bin/varavu
systemctl enable varavu-sampler.timer
phase=shared
systemctl enable docker
systemctl start varavu
systemctl enable varavu
for attempt in {1..18}; do
  if curl -fsS --max-time 5 http://127.0.0.1:9090/api/v1/targets | python3 -I -c '
import json, sys
targets = json.load(sys.stdin)["data"]["activeTargets"]
healthy = {t["labels"]["job"] for t in targets if t["health"] == "up"}
import runpy
expected = set(runpy.run_path("scripts/runtime_spec.py")["SPEC"]["targets"])
sys.exit(0 if expected <= healthy else 1)'; then break; fi
  if [[ $attempt == 18 ]]; then
    echo "Warning: check missing scrapes at http://127.0.0.1:9090/targets" >&2
    break
  fi
  sleep 5
done
systemctl is-active varavu
[[ $(systemctl is-enabled k3s || true) == disabled ]]
echo "Compose running. K3s boot disabled. Check the public URL and Grafana Cloud."
