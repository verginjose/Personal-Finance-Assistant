#!/usr/bin/env python3
"""Publish a short-lived admission state from the existing host sensors."""

import logging
import os
from pathlib import Path
import shutil
import subprocess
import time

from laptop_guard import Sensors, invalid_sample

STATE_KEY = "pfa:home-safe:thermal"
SAMPLE_INTERVAL = 3
STATE_TTL = 12
COOLDOWN = 180
WARM_LIMITS = {"cpu_c": (80, 30), "gpu_c": (65, 5),
               "ssd_c": (65, 30), "cpu_percent": (75, 60)}


class ThermalState:
    def __init__(self):
        self.state = "hot"
        self.above_since = {}
        self.cool_since = None
        self.recovery_since = None

    def update(self, sample, monotonic):
        if (invalid_sample(sample) or sample["cpu_c"] >= 85 or sample["gpu_c"] >= 75
                or sample["available_gib"] < 6 or sample.get("swapout_pages", 0) > 0):
            self.state = "hot"
            self.cool_since = self.recovery_since = None
            self.above_since.clear()
            return self.state

        warm = False
        for name, (threshold, duration) in WARM_LIMITS.items():
            if sample[name] >= threshold:
                start = self.above_since.setdefault(name, monotonic)
                warm |= monotonic - start >= duration
            else:
                self.above_since.pop(name, None)

        cool = (sample["cpu_c"] < 75 and sample["gpu_c"] < 60 and sample["ssd_c"] < 60
                and sample["available_gib"] >= 8 and sample["cpu_percent"] < 60)
        if warm:
            if self.state != "hot":
                self.state = "warm"
            self.cool_since = self.recovery_since = None
        elif self.state != "normal":
            if not cool:
                self.cool_since = self.recovery_since = None
                if self.state == "recovery":
                    self.state = "warm"
            elif self.cool_since is None:
                self.cool_since = monotonic
            elif monotonic - self.cool_since >= COOLDOWN:
                if self.recovery_since is None:
                    self.state = "recovery"
                    self.recovery_since = monotonic
                elif monotonic - self.recovery_since >= COOLDOWN:
                    self.state = "normal"
        return self.state


def main():
    logging.basicConfig(level=logging.INFO)
    credentials = Path(os.environ["CREDENTIALS_DIRECTORY"])
    password = (credentials / "redis-password").read_text().rstrip("\n")
    host = os.environ["PFA_THERMAL_REDIS_HOST"]
    port = os.getenv("PFA_THERMAL_REDIS_PORT", "6379")
    cli = shutil.which("redis-cli") or shutil.which("valkey-cli")
    if cli is None:
        raise RuntimeError("Redis or Valkey CLI is required")
    sensors = Sensors()
    state = ThermalState()
    previous = None
    while True:
        current = state.update(sensors.sample(), time.monotonic())
        if current != previous:
            logging.info("thermal admission state=%s", current)
            previous = current
        try:
            result = subprocess.run(
                [cli, "-h", host, "-p", port, "--user", "pfa-thermal", "SET", STATE_KEY,
                 current, "EX", str(STATE_TTL)],
                env={**os.environ, "REDISCLI_AUTH": password}, capture_output=True,
                text=True, timeout=2, check=True,
            )
            if result.stdout.strip() != "OK":
                logging.warning("Redis rejected thermal state update")
        except (OSError, subprocess.SubprocessError) as error:
            detail = ""
            if isinstance(error, subprocess.CalledProcessError):
                detail = (error.stderr or error.stdout or "").strip()
            if detail:
                logging.warning("thermal state publish failed: %s", detail[:240])
            else:
                logging.warning("thermal state publish failed: %s", error)
        time.sleep(SAMPLE_INTERVAL)


if __name__ == "__main__":
    main()
