import time
import unittest

from home_thermal_guard import COOLDOWN, ThermalState


def sample(**overrides):
    return dict({
        "timestamp": time.time(), "valid": True, "cpu_c": 70, "gpu_c": 50,
        "ssd_c": 50, "cpu_percent": 30, "available_gib": 9, "swapout_total": 0,
        "memory_pressure_full": 0,
    }, **overrides)


class HomeGuardTests(unittest.TestCase):
    def test_restart_and_recovery_require_a_cooldown(self):
        guard = ThermalState()
        self.assertEqual(guard.update(sample(), 0), "hot")
        self.assertEqual(guard.update(sample(), COOLDOWN), "recovery")
        self.assertEqual(guard.update(sample(), 2 * COOLDOWN), "normal")

    def test_sustained_heat_sheds_work_and_missing_telemetry_fails_closed(self):
        guard = ThermalState()
        for stamp in (0, COOLDOWN, 2 * COOLDOWN):
            guard.update(sample(), stamp)
        self.assertEqual(guard.update(sample(gpu_c=65), 400), "normal")
        self.assertEqual(guard.update(sample(gpu_c=65), 405), "warm")
        self.assertEqual(guard.update(sample(valid=False), 406), "hot")
        self.assertEqual(guard.update(sample(), 407), "hot")

    def test_critical_heat_trips_immediately(self):
        guard = ThermalState()
        for stamp in (0, COOLDOWN, 2 * COOLDOWN):
            guard.update(sample(), stamp)
        self.assertEqual(guard.update(sample(cpu_c=85), 400), "hot")
