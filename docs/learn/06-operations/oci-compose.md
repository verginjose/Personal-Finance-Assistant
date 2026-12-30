> **Historical reference.** For current deployments see [local K3s](../../../scripts/README.md#local-k3s) or [OCI A1](../../../scripts/README.md#release).

[Understand Varavu](../README.md) / [Operations](README.md) / OCI

# Run Varavu on two OCI Micro VMs

For a running system, start with [daily operations](#daily-operations). Use the initial restore instructions only for a new installation. Restoring an earlier laptop dump over a live database can overwrite newer transactions.

## What runs where

Follow the [OCI diagram](../../../README.md#oci--two-cloud-vms) from the API router to the data VM. The [Worker](../../../frontend/worker.js) serves static assets and forwards API calls to `api.verginjose.cloud`. The tunnel connector on the app VM reaches `edge-router:8080` on the Compose network. The Compose network alias resembles a Kubernetes Service name so routing rules can be reused.

| Layer | OCI setup | Operational consequence |
|---|---|---|
| Compute | Two AMD64 `VM.Standard.E2.1.Micro` instances, each with 1 GB RAM | Build images off-host. The app VM reaches PostgreSQL (5432) and MinIO (9000) over the private network. |
| [Base Compose](../../../docker-compose.yml) + [OCI dev overlay](../../../compose.oci-dev.yml) | PostgreSQL 15 primary + MinIO on `varavu-data`; Redis and app services on `varavu-oci` | Both Query pools point to `postgres-primary`. Local RabbitMQ is disabled; `RABBITMQ_URL` (CloudAMQP) + `OCR_MODAL_WAKE_URL` enable serverless GPU OCR on Modal, otherwise OCR submissions return 503. |
| [OCI live overlay](../../../compose.oci-live.yml) | Restored `pfa_oci` database, `varavu_oci_uploads` volume and fresh Redis cache | The initial `pfa_db` is separate. Users sign in again. Laptop and OCI writes do not synchronize. |
| Profiles | `public` starts the tunnel and `oci-monitoring` enables host telemetry and Prometheus. | Check the app and data projects separately. Leave the disabled profile off. |
| Monitoring | Grafana Cloud (3 OCI dashboards: App VM, Data VM, Logs), Loki, Telegram alerts, and OCI systemd timers | The Grafana tenant and quotas are shared. `varavu-oci` Prometheus scrapes both `oci-host` and `oci-data-host` (over `varavu-link` port `9100`) with prefix `oci_` and label `runtime="oci"`. |

## Daily operations

### Manage OCI from the laptop

Use the [SSH alias](#ssh-and-termius) below or set `OCI_DEV_HOST` to the VM address.
The CLI uses strict host-key checking. Verify the fingerprint on first connection.
Run these commands as the laptop user who owns the key. The Ubuntu VM runs
Docker and systemd operations with noninteractive remote sudo.

```bash
varavu status                    # Fedora runtimes, timers, and OCI status
varavu switch oci                # Stop Fedora, sync latest K3s images + DB/MinIO, start OCI
varavu switch compose            # Stop OCI (if active), sync DB/MinIO to Fedora, start Compose
varavu switch k3s                # Stop OCI (if active), sync DB/MinIO to Fedora, start K3s
varavu oci                       # Containers and systemd timers
varavu oci ps                    # Containers only
varavu oci stats --sort mem      # Also accepts cpu and name
varavu oci doctor                # HTTP checks, live containers, timers and scrape targets
varavu build command-service     # Build the master commit and publish its image
varavu runs build                # Find a successful build ID
varavu deploy RUN_ID             # Request promotion without rebuilding
varavu grafana sync [--check]    # Push repo dashboards & runtime-gated alerts to Grafana Cloud
varavu oci logs command-service -n 40
varavu oci logs monitor -f       # Follow the sampler journal
varavu oci logs cluster-test     # Recent test runs
varavu oci test                  # Start one synthetic journey
varavu oci urls                  # Site, dashboard and CPU gauge
varavu oci ssh                   # Interactive Ubuntu session on app VM (or `varavu oci ssh data` for data VM)
```

Use `--skip-data` or `--skip-images` with `varavu switch` when you only want to
change the active runtime without syncing data or images. Switching from an
already-stopped Fedora host to OCI never overwrites OCI data.

To install or update the system-wide CLI and host scripts from this repository,
run `sudo ./scripts/varavu update` (or `sudo ./scripts/varavu update --check` to
preview). Use `varavu oci --host VM_ADDRESS status` (or `varavu switch oci --host VM_ADDRESS`)
to override the `varavu-oci` SSH alias (e.g., Tailscale IP or public IP) for one call.

**Changes to the public site** take effect immediately. To restart just one
service run `varavu oci restart query-service`. For planned maintenance,
`varavu oci stop` stops the timers, tunnel and cloud containers while preserving
volumes. `varavu oci start` resumes installed images, checks the local application,
then starts the public tunnel and timers. Neither command changes the OCI VM
power state or the laptop runtime. Keep the laptop tunnel offline.

`varavu oci backup` downloads a PostgreSQL custom-format dump of `pfa_oci` to
`~/varavu-backups/oci-*.dump` on the laptop. Use `varavu oci backups` to list
downloads. Each file is mode 0600 and contains sensitive financial data.
Store it on encrypted storage. Back up MinIO separately and test restoration.

### Serverless GPU OCR with CloudAMQP + Modal (optional)

OCI Micro has 1 GB RAM, so local RabbitMQ and PaddleOCR stay disabled. To keep
Varavu's RabbitMQ event-driven architecture with zero RAM overhead on OCI, pair
a free **CloudAMQP** broker (`amqps://...`) with [`ocr-service/modal_app.py`](../../../ocr-service/modal_app.py)
on **Modal** (NVIDIA T4 GPU with GPU memory snapshots, scales to zero after 15 s).

1. Create a free **Little Lemur** RabbitMQ instance at CloudAMQP (Mumbai/Singapore region) and copy its `amqps://...` URL.
2. Create a Modal account, set a spend limit in Billing Settings, and authenticate from the laptop: `uvx modal setup`.
3. Save the shared secret on Modal (matching `INTERNAL_API_TOKEN` in OCI `~/varavu/.env`):
   `uvx modal secret create varavu-ocr-secret RABBITMQ_URL="amqps://..." INTERNAL_API_TOKEN="<token>"`
4. Deploy the worker: `uvx modal deploy ocr-service/modal_app.py` and copy the printed `varavu-ocr-wake` URL.
5. Add `RABBITMQ_URL=amqps://...` and `OCR_MODAL_WAKE_URL=https://<workspace>--varavu-ocr-wake.modal.run` to `~/varavu/.env` on OCI and recreate `command-service` (`sudo docker compose --profile public --profile oci-monitoring up -d --no-build --pull never command-service`).

When both variables are set, `command-service` publishes jobs to `ocr-jobs` on
CloudAMQP, wakes Modal's T4 worker to drain the queue, and consumes completed
results from `ocr-results` to push live SSE notifications.

### Direct VM access

**Laptop** — use Bash from the repository root. Set the VM's current address in each new shell. The examples assume the SSH key used during setup. Verify the SSH host fingerprint through a trusted OCI console channel before accepting it.

```bash
read -rp 'OCI VM public IP: ' OCI_DEV_HOST
export OCI_DEV_HOST
key="$HOME/.ssh/varavu-oci-dev"
vm="ubuntu@$OCI_DEV_HOST"
ssh -i "$key" "$vm"
```

**VM** — use `~/varavu`. The private `.env` sets the ordered Compose files. Keep the project name `varavu` because the sampler filters Docker's project label.

```bash
cd ~/varavu
dc() { sudo docker compose --profile public --profile oci-monitoring "$@"; }
dc config -q
dc ps -a
free -h
df -h /
systemctl list-timers 'varavu-oci*' --all
sudo journalctl -u varavu-oci-test.service -n 12 --no-pager
```

To resume a previously configured and restored installation, use the existing images. Start the public tunnel last.

```bash
dc up -d --no-build --pull never edge-router prometheus oci-host
curl -fsS http://127.0.0.1:8080/api/query/health
dc up -d --no-deps --pull never cloudflared
sudo systemctl start varavu-oci.timer varavu-oci-test.timer
```

For planned downtime stop ingress first, then the timers and services. `stop` preserves the containers and volumes. Avoid `down -v`.

```bash
dc stop cloudflared
sudo systemctl stop varavu-oci-test.timer varavu-oci.timer
sudo systemctl stop varavu-oci-test.service varavu-oci.service
dc stop
```

## SSH and Termius

**Laptop** — check the public host key fingerprint through an already verified connection or the OCI serial console. Run this command on the VM and compare the SHA256 value with the client prompt. Investigate a changed fingerprint before reconnecting.

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

To save an OpenSSH shortcut, add the following block to `~/.ssh/config` on the laptop. Replace `VM_PUBLIC_IP` with the instance address. Then run `ssh varavu-oci`. This shortcut does not set the `OCI_DEV_HOST` variable used by the migration script.

```sshconfig
Host varavu-oci
    HostName VM_PUBLIC_IP
    User ubuntu
    Port 22
    IdentityFile ~/.ssh/varavu-oci-dev
    IdentitiesOnly yes
```

**Termius** — on the laptop, import the existing private key from `~/.ssh/varavu-oci-dev` into the Keychain. Create a **New Host**, label it **Varavu OCI**, enter the VM public IP, choose **SSH** on port **22**, set the username to **ubuntu**, and select the imported key. Connect and compare the server fingerprint. The `.pub` file alone cannot authenticate the client. See the [Termius SSH client guide](https://www.termius.com/free-ssh-client-for-windows).

For a phone, generate a separate Ed25519 key in Termius. Copy only its **public** key to a file on the laptop and authorize it over your existing SSH connection. In the example, save that public key as `~/termius-oci.pub`.

```bash
ssh-keygen -lf ~/termius-oci.pub
ssh -i "$key" "$vm" 'umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys' < ~/termius-oci.pub
```

Select the phone key for that host. Use the same Wi-Fi as the allowed IP or add just the phone network's current public IPv4 address as a separate TCP 22 rule with a `/32` mask. A timeout usually warrants checking the IP rule and VM state. For `Permission denied (publickey)`, check the username and selected key. Never paste a private key into chat or a repository.

## 1. Provision the VM

In the OCI console select the tenancy's **home region** (Hyderabad for this installation). Check the [Always Free allowances and reclamation policy](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) and existing usage. Confirm the VM, image and disk are eligible with zero additional cost before launching. If capacity is unavailable, retry later. A paid shape or an Arm VM changes the cost or image requirements.

1. Create a VCN with a public subnet, internet gateway and `0.0.0.0/0` route to that gateway. Allow outbound internet traffic. Restrict inbound TCP 22 to your current public IPv4 address with a `/32` mask. Check every attached security list and network security group for broader rules. No app or database port needs public ingress.
2. Generate a dedicated key on the laptop if absent. Put only the public key in the VM launch form.
3. Launch the Micro with the settings in the table and a public IP. If your home IP changes, update the SSH source rule. If the VM address changes, update `OCI_DEV_HOST`.

```bash
key="$HOME/.ssh/varavu-oci-dev"
test -f "$key" || ssh-keygen -t ed25519 -f "$key"
cat "$key.pub"
```

**VM** — after cloud-init finishes, install Docker and enable it at boot. Use Compose with `!reset` and `!override` support. This deployment used Compose 2.40.3.

```bash
cloud-init status --wait
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 curl openssl python3-yaml
sudo systemctl enable --now docker
sudo docker compose version
mkdir -m 700 ~/varavu
swapon --show
```

On a fresh VM without swap, create the file on the existing boot disk once. Check available disk space first.

```bash
if ! sudo test -e /swapfile && ! grep -q '^/swapfile ' /etc/fstab; then
  sudo fallocate -l 2G /swapfile &&
  sudo chmod 600 /swapfile &&
  sudo mkswap /swapfile &&
  sudo swapon /swapfile &&
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi
```

## 2. Build and stage the private stack

**Laptop** — prepare the SSH variables from [daily operations](#daily-operations). The original deployment packaged locally compiled development binaries. For repeatable builds the following commands use the service Dockerfiles and the same image tags expected by the overlay. Use an x86-64 machine with Docker and BuildKit. Transfer only the selected files. Keep the laptop `.env`, SSH keys and kubeconfig local.

```bash
set -eo pipefail
for svc in auth-service command-service query-service; do
  sudo docker build --platform linux/amd64 -t "varavu/$svc:dev" "$svc"
done
sudo docker save varavu/auth-service:dev varavu/command-service:dev varavu/query-service:dev |
  gzip | ssh -i "$key" "$vm" 'sudo docker load'
tar czf - docker-compose.yml compose.oci-dev.yml compose.oci-live.yml db-init \
  edge-router/{Dockerfile,traefik.yaml,routes.yaml} |
  ssh -i "$key" "$vm" 'tar xzf - -C ~/varavu'
```

**VM** — use a fresh directory. Generate credentials on the VM once. PostgreSQL initializes credentials only when its data directory is empty. Changing `.env` later does not change database passwords.

```bash
cd ~/varavu
set -eo pipefail
test ! -e .env
chmod 755 db-init
mv db-init/006_replication_hba.sh replication-disabled.sh
chmod 644 db-init/*
(
  umask 077
  python3 - <<'PY' >.env
import secrets
for key in "DB_PASSWORD JWT_SECRET REDIS_PASSWORD INTERNAL_API_TOKEN MINIO_ROOT_PASSWORD".split():
    print(key + "=" + secrets.token_hex(32))
print("""COMPOSE_FILE=docker-compose.yml:compose.oci-dev.yml
DB_NAME=pfa_db
DB_USER=pfa_admin
JWT_EXPIRATION=86400000
API_GATEWAY_PORT=8080
UPSERT_SERVICE_PORT=8081
ANALYTICS_SERVICE_PORT=8084
RABBITMQ_USER=
RABBITMQ_PASSWORD=
CLOUDFLARE_TUNNEL_TOKEN=""")
PY
)
sudo docker compose config --services
sudo docker compose build edge-router
sudo docker compose pull postgres-primary minio redis minio-init redis-init cloudflared
sudo docker compose up -d --no-build --wait --wait-timeout 300 edge-router
curl -fsS http://127.0.0.1:8080/api/auth/health
```

If startup is slow, inspect `sudo docker compose ps -a` and retry the health check. For a private browser preview, run `ssh -N -L 127.0.0.1:13001:127.0.0.1:3001 -i "$key" "$vm"` on the laptop and open `http://127.0.0.1:13001`. Leave Cloudflare stopped on OCI until the restore passes.

## 3. Freeze the laptop and copy data once

**Laptop** — check that you have a recoverable backup and disk space for a temporary PostgreSQL clone, dump and uploads. This procedure assumes the [shared Fedora storage layout](dual-runtime-and-cli.md), with PostgreSQL 15, MinIO, encrypted systemd credentials and rootful Docker. Use the normal runtime shutdown procedure if K3s is active. Confirm both services are inactive before staging.

```bash
sudo systemctl disable --now varavu.service
systemctl show -p Id -p ActiveState -p UnitFileState varavu.service k3s.service
sudo du -sh /srv/varavu/postgres-primary /srv/varavu/minio
df -h /var/tmp
bash scripts/oci-stage.sh
```

[The staging script](../../../scripts/oci-stage.sh) needs `OCI_DEV_HOST` and a verified SSH host key. [The exporter](../../../scripts/oci-export.sh) starts a disposable, network-isolated copy of PostgreSQL. It streams a logical dump, user and refresh session counts, MinIO data and hashes over SSH. [The integration exporter](../../../scripts/oci-integrations.sh) separately transfers the tunnel token, Brevo settings and available Grafana writer credentials. Anyone with VM administrator access can use those secrets. Keep the archives private and out of Git.

If only the integration transfer failed, inspect the remote files first. The staging script refuses to overwrite `incoming.tar.gz`. A `.part` file is incomplete. Preserve verified data and retry only the missing transfer.

**VM** — restore into a new database and an empty volume. Stop on any error. A failed restore may leave a database or volume requiring inspection before retrying.

```bash
cd ~/varavu
set -eo pipefail
umask 077
mkdir imported integrations
tar xzf incoming.tar.gz --no-same-owner -C imported
tar xzf integrations.tar.gz --no-same-owner -C integrations
(cd imported && sha256sum -c database.sha256 && sha256sum --quiet -c minio.sha256)
sudo docker exec postgres-primary createdb -U pfa_admin -T template0 pfa_oci
sudo docker exec -i postgres-primary pg_restore -U pfa_admin -d pfa_oci \
  --single-transaction --exit-on-error --no-owner --no-privileges < imported/database.dump
count=$(sudo docker exec postgres-primary psql -U pfa_admin -d pfa_oci -Atc 'SELECT count(*) FROM auth.users')
test "$count" = "$(cat imported/users.count)"
if sudo docker volume inspect varavu_oci_uploads >/dev/null 2>&1; then
  echo 'Existing volume. Inspect before continuing.' >&2
  exit 1
fi
sudo docker volume create varavu_oci_uploads
dest=$(sudo docker volume inspect -f '{{.Mountpoint}}' varavu_oci_uploads)
test -n "$dest"
sudo cp -a imported/minio/. "$dest/"
sudo chown -R 1000:1000 "$dest"
```

Runtime switches compare user and refresh session counts before replacing the destination database. Fedora also reapplies the auth service grants on `auth.refresh_sessions` because the dump omits privileges. The file hashes check the transferred object store, including MinIO metadata. Also open a known record and attachment after sign-in. Neither check alone proves every application operation works.

## 4. Switch the application and public hostname

**VM** — keep a private copy of the first environment file. Preserve the new VM database credentials. Only the application services switch to `pfa_oci`. Avoid printing unredacted `docker compose config`, which includes secrets.

```bash
cd ~/varavu
set -eo pipefail
umask 077
test ! -e .env.before-cutover
cp .env .env.before-cutover
python3 - <<'PY'
from pathlib import Path
lines = Path('.env.before-cutover').read_text().splitlines()
lines = [s for s in lines if not s.startswith(('COMPOSE_FILE=', 'CLOUDFLARE_TUNNEL_TOKEN='))]
lines.append('COMPOSE_FILE=docker-compose.yml:compose.oci-dev.yml:compose.oci-live.yml')
Path('.env').write_text('\n'.join(lines) + '\n' + Path('integrations/public.env').read_text())
PY
sudo docker compose config -q
sudo docker compose stop edge-router auth-service command-service query-service
sudo docker compose up -d --no-build --pull never --wait --wait-timeout 300 edge-router
for svc in auth-service command-service query-service; do
  sudo docker exec "$svc" printenv DB_NAME | grep -x pfa_oci
done
for path in /api/auth/health /api/query/health /api/query/analytics/health; do
  curl --retry 5 --retry-connrefused -fsS -o /dev/null -w "$path %{http_code}\n" "http://127.0.0.1:8080$path"
done
```

In Cloudflare verify that `verginjose.cloud` is served by the Cloudflare Worker (`personal-finance-assistant`) and that `api.verginjose.cloud` targets `http://edge-router.pfa.svc.cluster.local:8080`. Ensure the old connector is offline. **Two origins with independent databases can accept conflicting writes.** Only then enable the public profile.

```bash
sudo docker compose --profile public up -d --no-deps cloudflared
sudo docker logs --tail 40 cloudflared 2>&1 | grep 'Registered tunnel connection'
```

**Laptop** — verify from outside OCI. Expect HTTP 200 for the homepage and health routes, and 401 for an unauthenticated groups request. Verify an existing login and check email delivery with a controlled test address if needed.

```bash
for path in / /api/auth/health /api/query/health /api/query/analytics/health /api/query/groups; do
  curl -sS -o /dev/null -w "$path %{http_code}\n" "https://verginjose.cloud$path"
done
```

## 5. Install separate OCI monitoring

**Laptop** — stage the sampler and Cluster Test in different directories. The OCI version of `runtime_spec.py` defines the 10 expected services.

```bash
ssh -i "$key" "$vm" 'mkdir -p ~/varavu/monitor ~/varavu/test'
tar czf - -C scripts compose-loki.py container-metrics.py \
  -C oci runtime_spec.py collect.py sample.py monitor.sh varavu-oci.service varavu-oci.timer |
  ssh -i "$key" "$vm" 'tar xzf - -C ~/varavu/monitor'
tar czf - -C scripts/oci sample.py journey.py install-test.sh varavu-oci-test.service varavu-oci-test.timer \
  -C ../../k8s/cluster-test check.py routes.txt |
  ssh -i "$key" "$vm" 'tar xzf - -C ~/varavu/test'
```

**VM** — derive the Prometheus configuration from the transferred Compose writer settings. This preserves the authorized destination and token file reference. The `oci_` metric prefix and `runtime="oci"` label keep laptop queries separate. [The monitoring installer](../../../scripts/oci/monitor.sh) adds the sixth target, `oci-host`, and reloads Prometheus. Run the following once during setup.

```bash
cd ~/varavu
set -eo pipefail
for file in metrics.prometheus.yml metrics.token compose-loki; do test -s "integrations/$file"; done
python3 - <<'PY'
from pathlib import Path
import yaml
cfg = yaml.safe_load(Path('integrations/metrics.prometheus.yml').read_text())
cfg['global'].update(external_labels={'runtime': 'oci'}, scrape_interval='30s')
wanted = {'prometheus', 'auth-service', 'command-service', 'query-service', 'edge-router'}
jobs = [j for j in cfg['scrape_configs'] if j['job_name'] in wanted]
assert {j['job_name'] for j in jobs} == wanted
for job in jobs:
    job['job_name'] = 'oci-' + job['job_name']
cfg['scrape_configs'] = jobs
writer, = cfg['remote_write']
writer['write_relabel_configs'].append(dict(source_labels=['__name__'], regex='(.+)',
                                           target_label='__name__', replacement='oci_${1}'))
Path('integrations/oci.yml').write_text(yaml.safe_dump(cfg))
PY
chmod 700 integrations
chmod 644 integrations/oci.yml
sudo chown 65534:65534 integrations/metrics.token
sudo chmod 400 integrations/metrics.token
sudo docker compose --profile oci-monitoring up -d prometheus
bash monitor/monitor.sh
curl -fsS http://127.0.0.1:9090/api/v1/targets |
  python3 -c 'import json,sys
for t in json.load(sys.stdin)["data"]["activeTargets"]:
    print(t["labels"]["job"], t["health"], t["lastError"])'
```

Allow two scrapes. All six targets should report `up`. The sampler runs once a minute. The [log collector](../../../scripts/oci/collect.py) filters recent Docker logs before sending them to Loki. Diagnose missing metrics or logs with `sudo journalctl -u varavu-oci.service -n 30`.

Open [Varavu · OCI Hyderabad](https://peacefulpenguin2735.grafana.net/d/varavu-oci-overview). To rebuild the dashboard, create a Grafana folder named **Varavu - OCI** with UID `varavu-oci` and import the [dashboard JSON](../../../observability/grafana/cloud/oci-dashboard.json) into it. The datasource UIDs are `grafanacloud-prom` and `grafanacloud-logs`. In Explore, verify these queries separately.

| Source | Query | Expected |
|---|---|---|
| Prometheus | `sum(oci_up{runtime="oci"})` | 6 healthy targets |
| Prometheus | `sum(oci_varavu_container_up{runtime="oci"})` | 10 running and healthy |
| Prometheus | `time() - oci_varavu_container_sample_seconds{runtime="oci"}` | Under 180 seconds |
| Prometheus | `oci_varavu_https_up{runtime="oci"}` | 1 for HTTP 200 |
| Loki | `{runtime="oci"}` | Recent filtered messages or a collector heartbeat |

**Laptop** — preview and apply [the four OCI rules](../../../observability/grafana/cloud/oci_rules.py). Use a Grafana service account with folder and alert provisioning access at the private prompt. The metrics and log write tokens have different permissions.

```bash
python3 -B observability/grafana/cloud/oci_rules.py
python3 -B observability/grafana/cloud/oci_rules.py --apply
```

Verify `pods critical` for HTTPS failure (5 minutes) and container failure while HTTPS is healthy (10 minutes). The existing PagerDuty policy matches that category and severity. Disk below 5 GiB and stale telemetry are `availability warning`. The script updates old critical `availability` labels. It leaves notification policies unchanged. Confirm the matching contact points in Grafana. A successful readback does not verify delivery to a phone.

## 6. Run Cluster Test and assess CPU

**VM** — install monitoring first. [The installer](../../../scripts/oci/install-test.sh) creates a private seed, registers twenty isolated `@example.invalid` accounts using Traefik's container-local test listener and runs the journey before enabling the timer.

```bash
cd ~/varavu
bash test/install-test.sh
systemctl list-timers varavu-oci-test.timer --all
sudo journalctl -u varavu-oci-test.service -n 15 --no-pager
sudo cat /var/lib/varavu-oci-test/result.json
```

The [timer](../../../scripts/oci/varavu-oci-test.timer) starts the [journey](../../../scripts/oci/journey.py) every five minutes. Two pairs of synthetic accounts exercise writes and reports. The recovery tests share a ten-minute interval. Once an hour the lead user submits five copies of a test receipt with two uploads in flight. Each accepted job enters RabbitMQ immediately. The runner checks all five receipt IDs, including results that arrive out of order.

Use `sudo systemctl start varavu-oci-test.service` for an extra run. The runner preserves the hourly OCR schedule. Check `last_ocr` to tell whether OCR ran in this cycle. A successful five-minute run can carry forward an earlier OCR result.

| Observation | Next check |
|---|---|
| UI loads, API fails | Check the Worker proxy, tunnel, edge router and `varavu oci doctor`. |
| Both reads and writes fail | Check PostgreSQL and private network reachability from the app VM. |
| Upload returns 202, result missing | Follow `ocr-jobs`, the Modal worker, `ocr-results` and the Command notification. A 202 confirms acceptance. |
| OCR feels slow | Grafana shows five timings in submission order. Each clock starts at its own upload and stops when the probe sees the matching result. This includes queue time and notification polling. The separate `ocr_seconds` gauge measures the whole batch. |
| Dashboard looks green but results are old | Compare `last_run` with `last_success` and `last_ocr`. The OCR age panel turns red after 75 minutes. |

The [retention job](../../../scripts/oci/cleanup.sql) runs on the data VM every 30 minutes. It removes expired synthetic records. See the [journey and retention guide](../../../scripts/oci/README.md) for account selection and timing.

### How Oracle assesses inactivity

For this AMD Micro, [Oracle's policy](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) considers both network use and the 95th percentile of CPU use over seven days. If both are below 20%, Oracle may reclaim the VM. The memory condition applies only to A1. A p95 of 20% means roughly 95% of observations were at or below 20%. It does not require continuous 20% usage.

In OCI Monitoring select the instance's `CpuUtilization` metric under `oci_computeagent` and a seven-day range. The [20% threshold gauge](https://peacefulpenguin2735.grafana.net/d/varavu-oci-overview?viewPanel=17) turns orange below 20% and green at or above it. It samples two-minute Linux guest CPU rates every minute over the available part of the last seven days. The estimate includes CPU steal time. This value can differ from OCI, especially during setup or when the VM is less than a week old. Cluster Test verifies application behavior and cannot guarantee a CPU floor or prevent reclamation.

## Recovery and updates

- **Update a backend** by rebuilding and transferring its tagged image as in step 2. On the VM run `sudo docker compose up -d --no-build --pull never --no-deps command-service` for a Command-only update. Repeat the HTTP checks and Cluster Test. The laptop's Argo CD pipeline does not deploy these images to OCI.
- **A public 530 or 502** warrants checking the Cloudflare Worker, the local `edge-router`, the active connector, and the `api.verginjose.cloud` hostname alias. If the local API fails, inspect `sudo docker compose ps -a` and the relevant service logs. Avoid posting credentials or personal records.
- **Before rollback**, stop the OCI tunnel and quiesce writers. Back up the current `pfa_oci` database and the `varavu_oci_uploads` volume together. Reconcile changes made since the laptop export before restoring service elsewhere. Activate only one origin.
- **Protect the data.** The original migration archives contain sensitive data and credentials. Retain only required copies under restricted access. The old laptop snapshot cannot recover newer OCI writes. This setup does not schedule off-host backups. Arrange encrypted backups on independent storage and test restoration before relying on the VM as the only copy.
