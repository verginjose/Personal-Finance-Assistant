[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Dual-runtime & CLI](dual-runtime-and-cli.md) / [Next · Parity & generators](parity-and-generators.md)

# How do `systemd-creds`, dynamic users, and unit dependencies harden host automation?

Running host-level timers and services as `root` with plaintext `.env` files is the fastest way to turn a small helper script into a host compromise. Varavu uses modern **systemd security primitives**—encrypted credentials (`systemd-creds`), ephemeral `tmpfs` runtime directories, `DynamicUser=yes`, cgroup resource caps, and declarative unit relationships—across both `k8s/host/` and `scripts/systemd/`.

```mermaid
flowchart TB
  subgraph AtRest["Encrypted at rest (/etc/varavu/*.cred)"]
    Creds["Host-key encrypted credentials<br/>(systemd-creds encrypt, mode 0600)"]
  end

  subgraph Runtime["In-memory only while unit runs"]
    RunDir["varavu.service<br/>RuntimeDirectory=varavu (tmpfs, 0700)<br/>Auto-wiped on stop"]
    LoadCred["varavu-cluster-test.service<br/>LoadCredentialEncrypted=cluster-test-seed<br/>Mounted read-only in $CREDENTIALS_DIRECTORY"]
  end

  subgraph Sandbox["Kernel sandbox (varavu-cluster-test.service)"]
    Dyn["DynamicUser=yes · CapabilityBoundingSet= (empty)<br/>ProtectSystem=strict · ProtectHome=yes<br/>PrivateTmp=yes · PrivateDevices=yes<br/>MemoryMax=48M · CPUQuota=15%"]
  end

  Creds -->|"systemd-creds decrypt"| RunDir
  Creds -->|"systemd decrypts into private memfd/tmpfs"| LoadCred
  LoadCred --> Sandbox
```

---

## 1. Two ways Varavu consumes `systemd-creds`

All Compose and host-side secrets are encrypted on stdin during installation (`systemd-creds encrypt`) under `/etc/varavu/*.cred`, bound to the machine's systemd host key. Plaintext files in `/etc/varavu/` are explicitly rejected.

1. **Direct service injection (`LoadCredentialEncrypted=`):**
   - Look at [varavu-cluster-test.service](../../../scripts/systemd/varavu-cluster-test.service):
     `LoadCredentialEncrypted=cluster-test-seed:/etc/varavu/cluster-test-seed.cred`
   - Systemd decrypts the credential **before** starting the process and exposes it read-only inside `$CREDENTIALS_DIRECTORY/cluster-test-seed` (an unswappable private tmpfs visible only to that service invocation).
   - [scripts/cluster-test-runner.py](../../../scripts/cluster-test-runner.py) reads the seed from `$CREDENTIALS_DIRECTORY`, injects it into `os.environ['SEED']` only for the in-process `runpy` call to `check.py`, and exits. The plaintext seed never touches disk or `/proc` command-line arguments.
2. **Scoped `RuntimeDirectory=` for multi-file Compose startup:**
   - [varavu.service](../../../scripts/systemd/varavu.service) sets `RuntimeDirectory=varavu`, `RuntimeDirectoryMode=0700`, and `UMask=0077`.
   - `runtime.sh up` decrypts `compose.env`, `live.json`, TLS certificates, and config snippets into `/run/varavu` (which is `tmpfs` in RAM). When `varavu.service` stops, systemd deletes `/run/varavu` automatically.

---

## 2. Defense-in-depth unit sandboxing

[varavu-cluster-test.service](../../../scripts/systemd/varavu-cluster-test.service) is a complete reference template for locking down a host timer job:

| Directive | What it blocks |
|---|---|
| `DynamicUser=yes` | Allocates a transient unprivileged UID/GID for the run—no persistent `/etc/passwd` user and no leftover writable files outside `StateDirectory=`. |
| `StateDirectory=varavu-cluster-test` (`0700`) | Grants write access *only* to `/var/lib/varavu-cluster-test` (for the `scheduled` and `success` marker files). |
| `ProtectSystem=strict` + `ProtectHome=yes` | Mounts the entire OS filesystem read-only and hides `/home` and `/root`. |
| `PrivateTmp=yes` + `PrivateDevices=yes` | Isolates `/tmp` and hides physical `/dev/*` devices (including NVMe and GPU). |
| `NoNewPrivileges=yes` + `CapabilityBoundingSet=` | Prevents setuid elevation and drops **all** Linux capabilities. |
| `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6` | Blocks raw sockets, netlink, and exotic kernel protocol families. |
| `MemoryMax=48M` + `CPUQuota=15%` + `TimeoutStartSec=600` | Enforces cgroup v2 ceilings so a hung test can never starve the laptop. |

Similarly, [varavu-laptop-metrics.service](../../../k8s/host/varavu-laptop-metrics.service) runs as a dedicated unprivileged `varavu-metrics` user with `PrivateDevices=yes`, and only relaxes device access to `/dev/nvidiactl` + `/dev/nvidia0` (`DevicePolicy=closed`) when the optional [gpu-temperature.conf](../../../k8s/host/gpu-temperature.conf) drop-in is installed.

---

## 3. Declarative unit relationships (`Conflicts=`, `PartOf=`, `Requisite=`, drop-ins)

Instead of fragile bash glue trying to remember which timers to stop when switching platforms, Varavu encodes the lifecycle graph directly in systemd:

- **`Conflicts=` (Mutual exclusion):** `varavu.service` ↔ `k3s.service` (via [k3s-varavu.conf](../../../scripts/systemd/k3s-varavu.conf)) ensures starting one stops the other.
- **`PartOf=varavu.service`:** Attached to `varavu-sampler.timer`, `varavu-loki.timer`, and `varavu-cluster-test.{timer,service}` so stopping `varavu.service` automatically stops every Compose helper.
- **`Requisite=varavu.service` + `ConditionPathExists=/run/varavu/live.json`:** Prevents `varavu-cluster-test.service` from ever accidentally starting `varavu.service` or running against a stopped stack.
- **Drop-in overrides (`/etc/systemd/system/<unit>.d/*.conf`):** Used for `k3s.service.d/varavu.conf` and `50-varavu-gpu-temperature.conf` so upstream vendor units are never edited in place and survive package upgrades.

---

## Safe read-only verification commands

```bash
# Inspect systemd's security exposure score for Varavu units (0 = tightest, 10 = loosest)
systemd-analyze security varavu-cluster-test.service varavu-laptop-metrics.service 2>/dev/null || true

# Verify unit syntax locally from the repository
systemd-analyze verify scripts/systemd/*.timer 2>&1 || true

# Inspect effective unit configuration including drop-ins
systemctl cat k3s.service varavu.service --no-pager | head -n 60
```

---

Previous: [Dual-runtime & CLI](dual-runtime-and-cli.md) · Next: [Parity & generators](parity-and-generators.md)
