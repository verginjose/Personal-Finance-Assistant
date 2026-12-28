[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Volumes and storage](volumes-and-storage.md) / [Next · GPU runtime](gpu-runtime.md)

# How do Linux bind mounts, SELinux confinement, `flock`, and `renameat2` protect Varavu on disk?

Most container tutorials assume a cloud VM with managed block storage and permissive defaults. On a single Fedora laptop running SELinux in enforcing mode, Varavu relies directly on four Linux kernel primitives—**bind mounts**, **SELinux Type Enforcement + MCS confinement**, **advisory `flock` file locks**, and **atomic filesystem renames (`rename` / `renameat2`)**—to share live databases between K3s and Docker Compose without corruption or disabling host security.

```mermaid
flowchart TB
  subgraph Kernel["Linux kernel primitives used by Varavu"]
    Bind["mount --bind<br/>/srv/varavu/<name> -> K3s PVC dir<br/>(same filesystem, same device ID)"]
    SELinux["SELinux TE + MCS<br/>bin_t · container_file_t · :z<br/>custom varavu_portainer_t domain"]
    Flock["fcntl / flock advisory locks<br/>/run/varavu-switch.lock<br/>/run/varavu-migration.lock<br/>~/pfa-backups/.backup.lock"]
    Atomic["Atomic filesystem updates<br/>temp file + rename() for files<br/>renameat2(RENAME_EXCHANGE) for /srv/varavu"]
  end

  Bind -->|"K3s & Compose share one dataset"| Data[("/srv/varavu/")]
  SELinux -->|"Isolates containers without disabling SELinux"| Data
  Flock -->|"Serializes switches, updates, backups"| Data
  Atomic -->|"Zero half-written files or missing dirs"| Data
```

---

## 1. Bind mounts vs. symlinks (and why `Path.is_mount()` is not enough)

When K3s starts on a migrated host, [k3s-varavu.conf](../../../scripts/systemd/k3s-varavu.conf) runs `runtime.sh bind`, which executes `mount --bind` from each `/srv/varavu/<name>` directory onto its original K3s `local-path` PVC directory recorded in `/srv/varavu/storage.map`.

- **Why a bind mount instead of a symlink:** Container runtimes (`containerd`, `runc`) and `kubelet` reject or break symlinked PVC roots for security (symlink traversal attacks) and mount-namespace propagation. A kernel **bind mount** attaches the same underlying inode/dentry tree at two VFS paths transparently inside the mount namespace.
- **The subtle `Path.is_mount()` trap:** Python's `Path.is_mount()` checks whether `stat(path).st_dev != stat(path.parent).st_dev`. Because `/srv/varavu` and `/var/lib/rancher/k3s/storage` live on the **same** Fedora Btrfs filesystem, a bind mount shares the **same device ID (`st_dev`)**, so `Path.is_mount()` returns `False`! That is why `exchange()` in [scripts/varavu](../../../scripts/varavu) queries the kernel mount table directly via `findmnt -rn -o TARGET` before allowing an offline restore swap.

---

## 2. SELinux confinement on Fedora (without `setenforce 0`)

SELinux enforces **Type Enforcement (TE)** (what a process domain can access) and **Multi-Category Security (MCS)** (random category pairs like `s0:c123,c456` so container A cannot read container B's files even if both run as `container_t`). Varavu interacts with SELinux in four specific places:

| Context / Mechanism | Where it is used | Why it is needed |
|---|---|---|
| `bin_t` (`restorecon`) | `/usr/local/bin/k3s` ([setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh)) | Moving a binary out of `/tmp` leaves it labeled `user_tmp_t`, which `systemd` refuses to execute (`status=203/EXEC`). |
| `container_file_t` | `/run/varavu-laptop-metrics` ([varavu-laptop-metrics.service](../../../k8s/host/varavu-laptop-metrics.service)) | Allows the unprivileged `laptop-metrics` container to read `host.prom` and `website.prom`. |
| `:z` volume suffix | [compose.shared.yml](../../../compose.shared.yml) (`/srv/varavu/...:z`) | Relabels mounted host directories as shared container content (`container_file_t:s0`) so multiple containers can access them; `:Z` (private MCS label) would lock other containers out. |
| Custom confined domain `varavu_portainer_t` | [scripts/varavu_portainer.te](../../../scripts/varavu_portainer.te) | Default `container_t` is blocked from `/var/run/docker.sock` (`container_var_run_t`). Instead of disabling SELinux or widening `container_t` for every container, `varavu_portainer.te` defines a dedicated `varavu_portainer_t` domain (still MCS-constrained) that grants *only* Portainer `getattr`/`write` on `container_var_run_t` and `connectto` on `container_runtime_t:unix_stream_socket`. |

---

## 3. Advisory `flock` locks for crash-safe mutual exclusion

Shell scripts and CLI commands can be triggered concurrently (for example, a cron/systemd timer firing during a manual switch or update). Varavu serializes critical sections with kernel **`flock`** locks:

- `/run/varavu-switch.lock` — prevents two `varavu switch` / `runtime.sh` transitions or `varavu update` from overlapping.
- `/run/varavu-migration.lock` — serializes storage migration, `runtime.sh up/down/backup`, `varavu update`, and `varavu restore`.
- `~/pfa-backups/.backup.lock` — prevents scheduled `varavu-backup.timer`, `./start.sh --if-overdue`, and `./stop.sh --before-stop` from writing overlapping `pg_dump` files.

**Why `flock` beats PID lockfiles:** A PID file left behind after `SIGKILL` or a power cut blocks future runs until manually deleted. A kernel `flock` is tied to the open file descriptor—the instant the holding process exits or crashes, the kernel releases the lock automatically.

---

## 4. Atomic file replacement vs. atomic directory exchange (`renameat2`)

1. **Single files (metrics, backups, CLI self-updates):**
   - `laptop_metrics.py`, `backup-postgres.sh`, and `varavu update` (`publish()`) never overwrite a live file in place. They write to a temporary file **in the same directory** (same filesystem), set permissions, and call `os.replace()` / `mv` (`rename(2)`). Readers either see the complete old file or the complete new file—never a truncated half-written file.
2. **Whole directory swap (`varavu restore --activate`):**
   - Replacing `/srv/varavu` with a staged restore using two `mv` commands (`mv /srv/varavu /srv/varavu.old && mv /srv/stage /srv/varavu`) creates a race window where `/srv/varavu` does not exist and requires manual cleanup if interrupted halfway.
   - Instead, `exchange()` in [scripts/varavu](../../../scripts/varavu) invokes the Linux syscall `renameat2(AT_FDCWD, stage, AT_FDCWD, /srv/varavu, RENAME_EXCHANGE)` (flag `2`) via Python `ctypes`. In a single atomic kernel operation, the live directory and staged directory swap places—`/srv/varavu` is never absent, and your previous data survives intact at the staging path for instant rollback.

---

## Safe read-only verification commands

```bash
# 1. Inspect active bind mounts involving /srv/varavu
findmnt -rn -o TARGET,SOURCE,FSTYPE | grep -E 'varavu|k3s/storage' || true

# 2. Check SELinux mode and labels on key host paths
getenforce
ls -Zd /srv/varavu /run/varavu-laptop-metrics /usr/local/bin/k3s 2>/dev/null || true

# 3. Run the temporary-directory atomic update and renameat2 restore tests
python3 -B -m unittest scripts/test_varavu.py -v
```

---

Previous: [Volumes and storage](volumes-and-storage.md) · Next: [GPU runtime](gpu-runtime.md)
