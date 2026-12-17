#!/usr/bin/env bash
set -euo pipefail
: "${CANDIDATE_IMAGE:?}"
docker pull "$CANDIDATE_IMAGE"
docker run --rm --entrypoint /bin/sh "$CANDIDATE_IMAGE" -euc '
  grafana server -v
  test -d /usr/share/grafana/data/plugins-bundled/prometheus
  test ! -e /usr/share/grafana/data/plugins-bundled/influxdb
  test ! -e /usr/share/grafana/data/plugins-bundled/tempo
'
