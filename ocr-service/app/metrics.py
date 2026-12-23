"""Zero-dependency Prometheus exposition for OCR job durations."""
import math
import threading

BUCKETS = (0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 20.0, 30.0, 60.0, 120.0)
_METRIC = "ocr_job_duration_seconds"
_HELP = "End-to-end OCR processing duration in seconds."

_lock = threading.Lock()
_series: dict[tuple[str, str], dict] = {}


def _escape_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _format_number(value: float) -> str:
    if math.isinf(value):
        return "+Inf" if value > 0 else "-Inf"
    if value == int(value):
        return str(int(value)) if abs(value) >= 1 else f"{value:.1f}"
    return f"{value:.6g}"


def observe_ocr_job(mode: str, outcome: str, duration_seconds: float) -> None:
    """Record a single OCR job duration observation."""
    value = max(0.0, float(duration_seconds))
    if math.isnan(value):
        return
    key = (str(mode), str(outcome))
    with _lock:
        entry = _series.get(key)
        if entry is None:
            entry = {"buckets": [0] * (len(BUCKETS) + 1), "sum": 0.0, "count": 0}
            _series[key] = entry
        for index, upper_bound in enumerate(BUCKETS):
            if value <= upper_bound:
                entry["buckets"][index] += 1
        entry["buckets"][-1] += 1  # +Inf
        entry["sum"] += value
        entry["count"] += 1


def reset() -> None:
    """Clear recorded observations (used by unit tests)."""
    with _lock:
        _series.clear()


def render_prometheus() -> str:
    """Render recorded metrics in Prometheus text exposition format 0.0.4."""
    lines = [
        f"# HELP {_METRIC} {_HELP}",
        f"# TYPE {_METRIC} histogram",
    ]
    with _lock:
        snapshot = sorted(_series.items(), key=lambda item: item[0])
        copied = [
            (key, list(entry["buckets"]), entry["sum"], entry["count"])
            for key, entry in snapshot
        ]

    for (mode, outcome), buckets, total_sum, total_count in copied:
        base_labels = f'mode="{_escape_label(mode)}",outcome="{_escape_label(outcome)}"'
        for index, upper_bound in enumerate(BUCKETS):
            lines.append(
                f'{_METRIC}_bucket{{{base_labels},le="{_format_number(upper_bound)}"}} {buckets[index]}'
            )
        lines.append(f'{_METRIC}_bucket{{{base_labels},le="+Inf"}} {buckets[-1]}')
        lines.append(f"{_METRIC}_sum{{{base_labels}}} {_format_number(total_sum)}")
        lines.append(f"{_METRIC}_count{{{base_labels}}} {total_count}")

    return "\n".join(lines) + "\n"
