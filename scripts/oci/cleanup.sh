#!/usr/bin/env bash
set -euo pipefail
cd /opt/varavu-data
[[ $(sort -u synthetic-users | grep -Exc 'probe_[a-f0-9]{12}@example[.]invalid') == 20 ]]
[[ $(wc -l < synthetic-users) == 20 ]]
image=$(docker inspect -f '{{.Image}}' postgres-primary)
role=$(docker exec postgres-primary printenv POSTGRES_USER)
[[ $(wc -l < cleanup-key) == 1 && $(grep -Exc '[0-9a-f]{64}' cleanup-key) == 1 ]]
# Feed the dedicated verification key over stdin, outside process arguments and logs.
{
    echo 'CREATE TEMP TABLE verifier (key text);'
    echo 'COPY verifier FROM STDIN;'
    cat cleanup-key
    echo '\.'
    cat cleanup.sql
} | docker run --rm -i --name varavu-test-cleanup --network container:postgres-primary \
    --pull never --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 32m --memory-swap 32m --cpus 0.10 --pids-limit 8 --user postgres \
    --entrypoint psql "$image" -X -w -h 127.0.0.1 -U "$role" -d pfa_oci \
    -v ON_ERROR_STOP=1 -v emails="$(paste -sd, synthetic-users)" -v apply="${1:-false}"
