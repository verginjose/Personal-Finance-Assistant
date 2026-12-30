"""Publish only OCI container, filesystem and public availability samples."""
import json
import os
from pathlib import Path
import runpy
import time
import subprocess

root = Path(__file__).resolve().parent
metrics = runpy.run_path(str(root / "container-metrics.py"))
sample = metrics["sample"]
entries = runpy.run_path(str(root / "collect.py"))["entries"]
containers = []
for name, cid, state, status in entries():
    health = "unhealthy" if "unhealthy" in status or "health: starting" in status else "none"
    containers.append(f"{name} {cid} {state} {health} 0")
rows = [line for line in sample("\n".join(containers)) if "restarts_total" not in line]
result = Path("/var/lib/varavu-oci-test/result.json")
if result.exists():
    test = json.loads(result.read_text())
    for key in ("success", "last_success", "last_run", "seconds", "requests", "max_ms",
                "last_ocr", "ocr_success", "ocr_seconds", "ocr_mean_seconds"):
        if key in test:
            rows.append(f"varavu_cluster_test_{key} {test[key]}")
    # journey.py saves completion times in submission order, even when
    # notifications arrive out of order. Only compare complete batches.
    times = test.get("ocr_upload_to_result_seconds")
    if isinstance(times, list) and len(times) == 5:
        for index, seconds in enumerate(times, 1):
            rows.append(f'varavu_cluster_test_ocr_upload_to_result_seconds{{request="{index}"}} {seconds}')
disk = os.statvfs("/")
rows.append(f"varavu_disk_available_bytes {disk.f_bavail * disk.f_frsize}")
start = time.monotonic()
probe = subprocess.run(["curl", "--silent", "--max-time", "15", "--output", "/dev/null",
                        "--write-out", "%{http_code}", "https://verginjose.cloud/api/auth/health"],
                       capture_output=True)
ok = int(probe.returncode == 0 and probe.stdout == b"200")
rows.append(f"varavu_https_up {ok}")
rows.append(f"varavu_https_seconds {time.monotonic()-start}")
target = Path("/var/lib/varavu-oci-metrics/host.prom")
tmp = target.with_suffix(".tmp")
tmp.write_text("\n".join(rows)+"\n")
tmp.chmod(0o644)
tmp.replace(target)
