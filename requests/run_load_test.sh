#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: ./requests/run_load_test.sh [run_load_test.py options...]

Runs the guarded unified Varavu load test in one command:
  1. Creates or reuses a pinned Python 3.14 virtualenv via uv.
  2. Port-forwards deployment/edge-router to 127.0.0.1:$LOCAL_PORT (unless BASE_URL is set).
  3. Runs requests/run_load_test.py under requests/laptop_guard.py.

Environment overrides:
  NAMESPACE      Kubernetes namespace (default: pfa)
  LOCAL_PORT     Local port for edge-router forward (default: 18090)
  USERS          Background account pool size (default: 100)
  TXNS           Seed transactions per user (default: 1)
  STAGES         Comma-separated RPS stages (default: 100,200,300,400)
  STAGE_SECONDS  Duration of each stage in seconds (default: 30)
  OCR_RPS        Additional OCR uploads/sec, 0-5 (default: 1)
  BASE_URL       Target gateway URL; skips port-forward when set
  OUT_DIR        Directory for load-report.json, guard.json, and port-forward.log
  VENV_DIR       Pinned virtualenv location (default: ~/.cache/varavu-loadtest-venv)

Extra CLI flags are appended to run_load_test.py and override the defaults above.
EOF
}

for arg in "$@"; do
  if [[ "$arg" == "-h" || "$arg" == "--help" ]]; then
    usage
    exit 0
  fi
done

NAMESPACE="${NAMESPACE:-pfa}"
LOCAL_PORT="${LOCAL_PORT:-18090}"
USERS="${USERS:-100}"
TXNS="${TXNS:-1}"
STAGES="${STAGES:-100,200,300,400}"
STAGE_SECONDS="${STAGE_SECONDS:-30}"
OCR_RPS="${OCR_RPS:-1}"
BASE_URL="${BASE_URL:-}"
OUT_DIR="${OUT_DIR:-}"
VENV_DIR="${VENV_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/varavu-loadtest-venv}"

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/varavu-load-XXXXXX")"
else
  mkdir -p "$OUT_DIR"
fi

REQ_FILE="$REPO_ROOT/requests/requirements-loadtest.txt"
REQ_STAMP="$VENV_DIR/.requirements.sha256"
REQ_HASH="$(sha256sum "$REQ_FILE" | awk '{print $1}')"

if [[ ! -x "$VENV_DIR/bin/python" || ! -f "$REQ_STAMP" || "$(cat "$REQ_STAMP")" != "$REQ_HASH" ]]; then
  command -v uv >/dev/null 2>&1 || { echo "uv is required to create the pinned Python 3.14 virtualenv." >&2; exit 1; }
  uv venv --python 3.14 "$VENV_DIR"
  uv pip install --python "$VENV_DIR/bin/python" --require-hashes \
    --only-binary :all: -r "$REQ_FILE"
  printf '%s\n' "$REQ_HASH" > "$REQ_STAMP"
fi

PF_PID=""
cleanup() {
  if [[ -n "$PF_PID" ]] && kill -0 "$PF_PID" 2>/dev/null; then
    kill "$PF_PID" 2>/dev/null || true
    wait "$PF_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [[ -z "$BASE_URL" ]]; then
  command -v kubectl >/dev/null 2>&1 || { echo "kubectl is required when BASE_URL is not set." >&2; exit 1; }
  kubectl -n "$NAMESPACE" port-forward --address 127.0.0.1 \
    deployment/edge-router "${LOCAL_PORT}:8085" >"$OUT_DIR/port-forward.log" 2>&1 &
  PF_PID=$!

  ready=0
  for _ in $(seq 1 60); do
    if ! kill -0 "$PF_PID" 2>/dev/null; then
      echo "port-forward exited early:" >&2
      cat "$OUT_DIR/port-forward.log" >&2 || true
      exit 1
    fi
    if python3 - "$LOCAL_PORT" <<'PY' >/dev/null 2>&1
import socket, sys
with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=0.5):
    pass
PY
    then
      ready=1
      break
    fi
    sleep 0.25
  done

  if [[ "$ready" -ne 1 ]]; then
    echo "Timed out waiting for 127.0.0.1:${LOCAL_PORT}:" >&2
    cat "$OUT_DIR/port-forward.log" >&2 || true
    exit 1
  fi
  BASE_URL="http://127.0.0.1:${LOCAL_PORT}"
fi

status=0
python3 "$REPO_ROOT/requests/laptop_guard.py" run --local-sensors \
  --report "$OUT_DIR/guard.json" -- \
  "$VENV_DIR/bin/python" "$REPO_ROOT/requests/run_load_test.py" \
  --base-url "$BASE_URL" --users "$USERS" --txns "$TXNS" \
  --stages "$STAGES" --stage-seconds "$STAGE_SECONDS" --ocr-rps "$OCR_RPS" \
  --out "$OUT_DIR/load-report.json" "$@" || status=$?

echo "Load report: $OUT_DIR/load-report.json"
echo "Guard report: $OUT_DIR/guard.json"
exit "$status"
