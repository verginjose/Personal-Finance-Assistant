"""Publish host-only readings for node_exporter without a listening socket."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


OUTPUT = Path("/run/varavu-laptop-metrics/host.prom")


def read(path):
    try:
        return path.read_text().strip()
    except OSError:
        return ""


def network_metrics(sys):
    for interface in sorted((sys / "class/net").glob("*")):
        # Physical interfaces only. Counting cni0, veth, flannel and tunnel
        # devices as well would account for the same packets more than once.
        if not (interface / "device").exists() or not re.fullmatch(r"[\w.-]+", interface.name):
            continue
        for direction in ("rx", "tx"):
            for field in ("bytes", "errors", "dropped"):
                counter = direction + "_" + field
                value = read(interface / "statistics" / counter)
                if value.isdecimal():
                    yield f'laptop_net_{counter}_total{{device="{interface.name}"}} {value}'


def filesystem_metrics():
    for path in ("/", "/home", "/var/lib/rancher/k3s"):
        try:
            stat = os.statvfs(path)
        except OSError:
            continue
        for name, blocks in (("size", stat.f_blocks), ("available", stat.f_bavail)):
            yield f'laptop_fs_{name}_bytes{{path="{path}"}} {blocks * stat.f_frsize}'


def gpu_temperature(sys):
    """Read only the active NVIDIA display controller on this single-GPU laptop."""
    if os.environ.get("VARAVU_GPU_TEMPERATURE") != "1":
        return
    for device in (sys / "bus/pci/devices").glob("*"):
        if (read(device / "vendor") != "0x10de"
                or not read(device / "class").startswith("0x03")
                or read(device / "power/runtime_status") != "active"):
            continue
        try:
            output = subprocess.check_output(
                ["/usr/bin/nvidia-smi", "--id=" + device.name,
                 "--query-gpu=temperature.gpu", "--format=csv,noheader,nounits"],
                text=True, stderr=subprocess.DEVNULL, timeout=2,
            )
            value = float(output.strip())
        except (OSError, ValueError, subprocess.SubprocessError):
            continue
        if 0 < value < 150:
            yield f"laptop_gpu_temperature_celsius {value}"
            return


def publish(path=OUTPUT, sys=Path("/sys")):
    lines = [*network_metrics(sys), *filesystem_metrics(), *gpu_temperature(sys),
             f"laptop_sample_timestamp_seconds {int(time.time())}"]
    # Only completed snapshots end in .prom. Each update drops unavailable fields.
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        tmp.write("\n".join(lines) + "\n")
        os.fchmod(tmp.fileno(), 0o644)
    os.replace(tmp.name, path)


if __name__ == "__main__":
    while True:
        publish()
        time.sleep(15)
