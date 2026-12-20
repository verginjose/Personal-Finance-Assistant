"""Publish host-only readings for node_exporter without a listening socket."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


OUTPUT = Path("/run/varavu-laptop-metrics/host.prom")


def read(path):
    try:
        return path.read_text(errors="replace").strip()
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


def udisks(operation, *args):
    output = subprocess.check_output(
        ["/usr/bin/busctl", "--json=short", operation, "org.freedesktop.UDisks2", *args],
        text=True, stderr=subprocess.DEVNULL, timeout=2,
    )
    return [json.loads(line)["data"] for line in output.splitlines()]


def nvme_metrics(sys):
    # Read UDisks' cached SMART log once per controller, without raw device access.
    seen = set()
    for block in sorted((sys / "class/block").glob("nvme*")):
        match = re.fullmatch(r"(nvme\d+)n\d+", block.name)
        if not match or match[1] in seen:
            continue
        chip = "nvme_" + match[1]
        try:
            drive, = udisks("get-property", "/org/freedesktop/UDisks2/block_devices/" + block.name,
                            "org.freedesktop.UDisks2.Block", "Drive")
            interface = "org.freedesktop.UDisks2.NVMe.Controller"
            updated, warnings = udisks("get-property", drive, interface, "SmartUpdated",
                                       "SmartCriticalWarning")
            if not isinstance(updated, int) or updated <= 0 or not isinstance(warnings, list):
                continue
            result, = udisks("call", drive, interface, "SmartGetAttributes", "a{sv}", "0")
            values = {"updated_seconds": updated, "critical_warning": int(bool(warnings))}
            for key in ("percent_used", "avail_spare", "spare_thresh", "media_errors",
                        "unsafe_shutdowns", "warning_temp_time", "critical_temp_time"):
                value = result[0][key]["data"]
                if not isinstance(value, int) or value < 0:
                    raise ValueError(key)
                values[key] = value
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, IndexError):
            continue
        seen.add(match[1])
        for key, value in values.items():
            yield f'laptop_nvme_{key}{{chip="{chip}"}} {value}'


def process_metrics(previous, elapsed, proc=Path("/proc")):
    ticks = os.sysconf("SC_CLK_TCK")
    page_size = os.sysconf("SC_PAGE_SIZE")
    current = {}
    memory = {}
    cpu = {}
    peak = {}
    for path in proc.glob("[0-9]*/stat"):
        # comm may contain spaces and parentheses. Include start time to handle PID reuse.
        command, _, tail = read(path).rpartition(")")
        fields = tail.split()
        if len(fields) < 22:
            continue
        name = re.sub(r"[^A-Za-z0-9_.:+-]", "_", command.partition("(")[2])
        key = (path.parent.name, fields[19])
        used = int(fields[11]) + int(fields[12])
        current[key] = used
        # Only publish a bounded top ten, grouped by executable name, never arguments.
        memory[name] = memory.get(name, 0) + int(fields[21]) * page_size
        if elapsed > 0 and key in previous:
            load = max(0, used - previous[key]) / ticks / elapsed
            cpu[name] = cpu.get(name, 0) + load
            peak[name] = max(peak.get(name, 0), load)
    previous.clear()
    previous.update(current)
    for metric, values in (("cpu_cores", cpu), ("single_cpu_cores", peak), ("rss_bytes", memory)):
        for name, value in sorted(values.items(), key=lambda row: -row[1])[:10]:
            if value > 0:
                yield f'laptop_process_{metric}{{process="{name}"}} {value}'


def package_power(sys, previous, elapsed):
    for zone in (sys / "class/powercap").glob("intel-rapl:*"):
        name = read(zone / "name")
        if not re.fullmatch(r"package-\d+", name):
            continue
        energy = read(zone / "energy_uj")
        limit = read(zone / "max_energy_range_uj")
        if not energy.isdecimal() or not limit.isdecimal() or not int(limit):
            previous.pop(name, None)
            continue
        if name in previous and elapsed > 0:
            delta = (int(energy) - previous[name]) % int(limit)
            yield f'laptop_cpu_package_watts{{package="{name}"}} {delta / elapsed / 1e6}'
        previous[name] = int(energy)


def hardware_metrics(sys):
    for battery in (sys / "class/power_supply").glob("BAT[0-9]*"):
        if not re.fullmatch("BAT[0-9]+", battery.name):
            continue
        for unit in ("energy", "charge"):
            full = read(battery / (unit + "_full"))
            design = read(battery / (unit + "_full_design"))
            if full.isdecimal() and design.isdecimal() and int(design):
                yield f'laptop_battery_health_percent{{battery="{battery.name}"}} {100*int(full)/int(design)}'
                break
        states = {"Discharging": 0, "Charging": 1, "Full": 2, "Not charging": 3}
        status = read(battery / "status")
        if status in states:
            yield f'laptop_battery_state{{battery="{battery.name}"}} {states[status]}'
    frequencies = [read(path) for path in
                   (sys / "devices/system/cpu/cpufreq").glob("policy*/scaling_cur_freq")]
    khz = [int(f) for f in frequencies if f.isdecimal()]
    if khz:
        yield f"laptop_cpu_frequency_hertz {1000 * sum(khz) / len(khz)}"


def slow_metrics(sys):
    yield from nvme_metrics(sys)
    try:
        journal = Path("/var/log/journal")
        size = sum(p.stat().st_blocks * 512 for p in journal.glob("*/*.journal*"))
        if size:
            yield f"laptop_journal_bytes {size}"
    except OSError:
        pass
    marker = read(Path("/var/lib/varavu-backup/last-success"))
    if marker.isdecimal() and 0 < int(marker) <= time.time():
        yield f"laptop_backup_success_seconds {marker}"


def publish(path=OUTPUT, sys=Path("/sys"), extra=()):
    lines = [*network_metrics(sys), *filesystem_metrics(), *gpu_temperature(sys),
             *hardware_metrics(sys), *extra,
             f"laptop_sample_timestamp_seconds {int(time.time())}"]
    # Only completed snapshots end in .prom. Each update drops unavailable fields.
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        tmp.write("\n".join(lines) + "\n")
        os.fchmod(tmp.fileno(), 0o644)
    os.replace(tmp.name, path)


if __name__ == "__main__":
    previous = {}
    energy = {}
    sampled = 0
    refresh = 0
    while True:
        now = time.monotonic()
        if now >= refresh:
            cached = list(slow_metrics(Path("/sys")))
            refresh = now + 60
        processes = list(process_metrics(previous, now - sampled))
        power = list(package_power(Path("/sys"), energy, now - sampled))
        sampled = now
        publish(extra=cached + processes + power)
        time.sleep(max(1, 15 - (time.monotonic() - now)))
