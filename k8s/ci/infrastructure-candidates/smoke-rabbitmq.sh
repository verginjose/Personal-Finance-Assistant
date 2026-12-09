#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
export RABBITMQ_SMOKE_USER=pfa_smoke RABBITMQ_SMOKE_PASS=pfa-smoke-only-password
set -euo pipefail
docker logout ghcr.io
docker pull "$CANDIDATE_IMAGE"

set -euo pipefail
container=rabbitmq-candidate-smoke
cleanup() {
  docker logs "$container" 2>&1 | tail -n 80 || true
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run -d --name "$container" \
  -e "RABBITMQ_DEFAULT_USER=${RABBITMQ_SMOKE_USER}" \
  -e "RABBITMQ_DEFAULT_PASS=${RABBITMQ_SMOKE_PASS}" \
  -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 \
  "$CANDIDATE_IMAGE"
ready=false
for attempt in $(seq 1 60); do
  if docker exec "$container" rabbitmq-diagnostics -q ping >/dev/null 2>&1 \
    && curl --fail --silent --show-error \
      --user "${RABBITMQ_SMOKE_USER}:${RABBITMQ_SMOKE_PASS}" \
      http://127.0.0.1:15672/api/overview >/dev/null 2>&1; then
    ready=true
    break
  fi
  state="$(docker inspect "$container" --format '{{.State.Status}}' 2>/dev/null || true)"
  if [ "$state" != running ]; then
    echo "RabbitMQ stopped before ready (state=${state:-missing})." >&2
    exit 1
  fi
  sleep 2
done
if [ "$ready" != true ]; then
  echo 'RabbitMQ management API did not become ready within 120 seconds.' >&2
  exit 1
fi
python3 -m venv "${RUNNER_TEMP}/rabbitmq-smoke-venv"
"${RUNNER_TEMP}/rabbitmq-smoke-venv/bin/pip" install --disable-pip-version-check 'pika==1.3.2'
"${RUNNER_TEMP}/rabbitmq-smoke-venv/bin/python" - <<'PY'
import os
import pika

credentials = pika.PlainCredentials(
    os.environ['RABBITMQ_SMOKE_USER'], os.environ['RABBITMQ_SMOKE_PASS'])
parameters = pika.ConnectionParameters(
    host='127.0.0.1', port=5672, credentials=credentials,
    socket_timeout=10, blocked_connection_timeout=10)
connection = pika.BlockingConnection(parameters)
channel = connection.channel()
queue = 'candidate-smoke'
channel.queue_declare(queue=queue, auto_delete=True)
channel.basic_publish(exchange='', routing_key=queue, body=b'pfa-rabbitmq-smoke')
method, _, body = channel.basic_get(queue=queue, auto_ack=True)
assert method is not None and body == b'pfa-rabbitmq-smoke'
connection.close()
print('AMQP queue declare, publish, and consume passed.')
PY
