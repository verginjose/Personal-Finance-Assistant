#!/usr/bin/env bash
# Exercise the setup coordinator with stubbed external commands and no host changes.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export XDG_STATE_HOME="$work/state" PATH="$work:$PATH" CALLS="$work/calls"
cat > "$work/sudo" <<'STUB'
#!/bin/bash
echo "$*" >> "$CALLS"
[[ $* != *install-compose* ]] || exit 3
[[ $* != *upgrade-monitoring* || ${FAIL_HOST:-} != yes ]]
STUB
cat > "$work/python3" <<'STUB'
#!/bin/bash
echo grafana >> "$CALLS"
[[ ${FAIL_RULES:-} != yes ]]
STUB
printf '#!/bin/bash\necho 204\n' > "$work/curl"
printf '#!/bin/bash\nexit 0\n' > "$work/systemctl"
chmod +x "$work"/{sudo,python3,curl,systemctl}
if FAIL_HOST=yes ./scripts/setup.sh <<<skip >"$work/log" 2>&1; then exit 1; fi
! grep -q grafana "$CALLS" || exit 1
grep -q 'portainer.sh install' "$CALLS"
if FAIL_RULES=yes ./scripts/setup.sh <<<'' >"$work/log"; then exit 1; fi
grep -q 'Pending: Grafana alerts' "$work/log"
grep -q 'portainer.sh connect' "$CALLS"
if ./scripts/setup.sh <<<skip >"$work/log"; then exit 1; fi
grep -q 'Pending: Cloudflare' "$work/log"
./scripts/setup.sh <<<'' >"$work/log"
[[ $(grep -c '^grafana$' "$CALLS") == 2 ]]
./scripts/setup.sh --refresh <<<'' >"$work/log"
[[ $(grep -c '^grafana$' "$CALLS") == 3 ]]
if grep -q install-compose "$CALLS"; then exit 1; fi
if grep -q -- '--install-policy' "$CALLS"; then exit 1; fi
: > "$CALLS"
./scripts/setup.sh --monitoring-only >"$work/log"
if grep -q portainer "$CALLS"; then exit 1; fi
./scripts/setup.sh --portainer-policy <<<'' >"$work/log"
grep -q 'portainer.sh install --install-policy' "$CALLS"
echo 'Setup failure, deferral, resume, refresh and policy opt-in checks passed.'
