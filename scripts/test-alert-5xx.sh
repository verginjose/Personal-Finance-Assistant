#!/usr/bin/env bash
# Trigger intentional HTTP 503 responses in exponential waves (1, 2, 4, 8, ...)
# for a single test account so Grafana's 5xx rate ramps visibly and fires
# Gateway 5xx, Service 5xx, and Vector ERROR-log alerts.
#
# Usage:
#   ./scripts/test-alert-5xx.sh
#
# Options:
#   --base-url URL     Target origin (default: https://verginjose.cloud)
#   --waves N          Number of exponential waves (default: 7 -> 1..64 reqs)
#   --wave-delay SEC   Seconds between waves (default: 20)
#   --no-toggle        Do not patch/unpatch ALERT_TEST_5XX_USERS automatically
#   --no-register      Skip calling /api/auth/register before login
set -euo pipefail

BASE_URL="${BASE_URL:-https://verginjose.cloud}"
export TEST_USERNAME="${TEST_USERNAME:-alert-test}"
export TEST_EMAIL="${TEST_EMAIL:-alert-test@example.com}"
export TEST_PASSWORD="${TEST_PASSWORD:-StrongTestPassword123!}"
WAVES=7
WAVE_DELAY=20
TOGGLE=true
REGISTER=true
NS="${NS:-pfa}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)    BASE_URL="$2"; shift 2 ;;
    --waves)       WAVES="$2"; shift 2 ;;
    --wave-delay)  WAVE_DELAY="$2"; shift 2 ;;
    --toggle)      TOGGLE=true; shift ;;
    --no-toggle)   TOGGLE=false; shift ;;
    --register)    REGISTER=true; shift ;;
    --no-register) REGISTER=false; shift ;;
    -h|--help)     sed -n '2,15p' "$0"; exit 0 ;;
    *)             echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

cleanup() {
  if [[ "${TOGGLE}" == "true" ]]; then
    echo "==> Removing ALERT_TEST_5XX_USERS from auth-service-config"
    kubectl -n "${NS}" patch configmap auth-service-config \
      --type json -p '[{"op":"remove","path":"/data/ALERT_TEST_5XX_USERS"}]' >/dev/null 2>&1 || true
  fi
}

if [[ "${TOGGLE}" == "true" ]]; then
  trap cleanup EXIT
  echo "==> Enabling ALERT_TEST_5XX_USERS=${TEST_EMAIL} on auth-service-config"
  kubectl -n "${NS}" patch configmap auth-service-config \
    --type merge -p "{\"data\":{\"ALERT_TEST_5XX_USERS\":\"${TEST_EMAIL}\"}}"
  echo "==> Waiting for auth-service rollout"
  kubectl -n "${NS}" rollout restart deployment/auth-service
  kubectl -n "${NS}" rollout status deployment/auth-service --timeout=120s
  sleep 3
fi

if [[ "${REGISTER}" == "true" ]]; then
  echo "==> Ensuring test account ${TEST_EMAIL} exists on ${BASE_URL}"
  REG_BODY=$(python3 -c 'import json,os; print(json.dumps({"username": os.environ["TEST_USERNAME"], "email": os.environ["TEST_EMAIL"], "password": os.environ["TEST_PASSWORD"]}))')
  reg_code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/auth/register" \
    -H 'Content-Type: application/json' \
    -d "${REG_BODY}")
  echo "    register -> HTTP ${reg_code} (201=created, 400/409=already exists)"
fi

echo "==> Logging in as ${TEST_EMAIL} against ${BASE_URL}"
LOGIN_BODY=$(python3 -c 'import json,os; print(json.dumps({"email": os.environ["TEST_EMAIL"], "password": os.environ["TEST_PASSWORD"]}))')
TOKEN=""
for attempt in 1 2 3 4 5; do
  if resp=$(curl -fsS -X POST "${BASE_URL}/api/auth/login" \
    -H 'Content-Type: application/json' \
    -d "${LOGIN_BODY}" 2>/dev/null); then
    TOKEN=$(printf '%s' "${resp}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
    break
  fi
  echo "    login attempt ${attempt}/5 failed (waiting for rollout settle)..."
  sleep 2
done
[[ -n "${TOKEN}" ]] || { echo "Login failed after 5 attempts" >&2; exit 1; }

echo "==> Sending ${WAVES} exponential waves (${WAVE_DELAY}s apart)"
batch=1
for wave in $(seq 1 "${WAVES}"); do
  ok_5xx=0
  other=0
  for _ in $(seq 1 "${batch}"); do
    code=$(curl -s -o /dev/null -w '%{http_code}' \
      -H "Authorization: Bearer ${TOKEN}" \
      "${BASE_URL}/api/upsert/transactions")
    if [[ "${code}" == 5* ]]; then
      ok_5xx=$((ok_5xx + 1))
    else
      other=$((other + 1))
    fi
  done
  printf '[wave %02d/%02d] %s -> sent %3d reqs (5xx=%d, other=%d)\n' \
    "${wave}" "${WAVES}" "$(date +%H:%M:%S)" "${batch}" "${ok_5xx}" "${other}"
  batch=$((batch * 2))
  [[ "${wave}" -lt "${WAVES}" ]] && sleep "${WAVE_DELAY}"
done

echo "==> Done. Check Grafana Alerting and Telegram for firing alerts."
