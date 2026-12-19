#!/usr/bin/env bash
# Trigger intentional HTTP 503 responses for a single test account to verify
# Grafana Gateway 5xx, Service 5xx, and Vector ERROR-log alerts.
#
# Usage:
#   TEST_EMAIL=alert-test@example.com TEST_PASSWORD='...' ./scripts/test-alert-5xx.sh
#   TEST_EMAIL=alert-test@example.com TEST_PASSWORD='...' ./scripts/test-alert-5xx.sh --toggle
#
# Options:
#   --base-url URL   Target origin (default: https://verginjose.cloud)
#   --count N        Number of requests to send (default: 30)
#   --delay SEC      Seconds between requests (default: 5)
#   --toggle         Patch ALERT_TEST_5XX_USERS on auth-service-config and
#                    automatically remove it on exit
#   --register       Ensure the test account is registered before login
set -euo pipefail

BASE_URL="${BASE_URL:-https://verginjose.cloud}"
TEST_USERNAME="${TEST_USERNAME:-alert-test}"
COUNT=30
DELAY=5
TOGGLE=false
REGISTER=false
NS="${NS:-pfa}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url) BASE_URL="$2"; shift 2 ;;
    --count)    COUNT="$2"; shift 2 ;;
    --delay)    DELAY="$2"; shift 2 ;;
    --toggle)   TOGGLE=true; shift ;;
    --register) REGISTER=true; shift ;;
    -h|--help)  sed -n '2,15p' "$0"; exit 0 ;;
    *)          echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

: "${TEST_EMAIL:?Set TEST_EMAIL (test account email)}"
: "${TEST_PASSWORD:?Set TEST_PASSWORD (test account password)}"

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
fi

if [[ "${REGISTER}" == "true" ]]; then
  echo "==> Ensuring test account ${TEST_EMAIL} exists on ${BASE_URL}"
  REG_BODY=$(TEST_USERNAME="${TEST_USERNAME}" python3 -c 'import json,os; print(json.dumps({"username": os.environ["TEST_USERNAME"], "email": os.environ["TEST_EMAIL"], "password": os.environ["TEST_PASSWORD"]}))')
  reg_code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/auth/register" \
    -H 'Content-Type: application/json' \
    -d "${REG_BODY}")
  echo "    register -> HTTP ${reg_code} (201=created, 409=already exists)"
fi

echo "==> Logging in as ${TEST_EMAIL} against ${BASE_URL}"
LOGIN_BODY=$(python3 -c 'import json,os; print(json.dumps({"email": os.environ["TEST_EMAIL"], "password": os.environ["TEST_PASSWORD"]}))')
TOKEN=$(curl -fsS -X POST "${BASE_URL}/api/auth/login" \
  -H 'Content-Type: application/json' \
  -d "${LOGIN_BODY}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')

echo "==> Sending ${COUNT} requests (${DELAY}s apart) to trigger 5xx alerts"
for i in $(seq 1 "${COUNT}"); do
  code=$(curl -s -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${TOKEN}" \
    "${BASE_URL}/api/upsert/transactions")
  printf '[%02d/%02d] %s -> HTTP %s\n' "${i}" "${COUNT}" "$(date +%H:%M:%S)" "${code}"
  [[ "${i}" -lt "${COUNT}" ]] && sleep "${DELAY}"
done

echo "==> Done. Check Grafana Alerting and Telegram for firing alerts."
