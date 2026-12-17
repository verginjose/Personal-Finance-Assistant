# Preserve upstream PostgreSQL 15.20 and its entrypoint; update only Alpine
# patch releases that have fixes available in the pinned 3.24 repository.
FROM postgres:15.20-alpine3.24@sha256:71280c83ff4f237f613c69f706729310e1ab65f70f6c06824bc53ba6b7480875

# Upgrade Alpine packages and replace the Go-compiled gosu binary with Alpine's
# C-based su-exec (CLI-compatible with docker-entrypoint.sh, zero Go stdlib CVEs).
# Delete gosu in its own layer so the OCI whiteout removes the base Go binary
# cleanly before copying su-exec into place.
RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec \
    && rm -f /usr/local/bin/gosu

RUN cp /sbin/su-exec /usr/local/bin/gosu
