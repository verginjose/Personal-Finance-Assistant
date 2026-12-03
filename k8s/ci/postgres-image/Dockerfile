# Preserve upstream PostgreSQL 15.20 and its entrypoint; update only Alpine
# patch releases that have fixes available in the pinned 3.24 repository.
FROM postgres:15.20-alpine3.24@sha256:71280c83ff4f237f613c69f706729310e1ab65f70f6c06824bc53ba6b7480875

RUN apk add --no-cache --upgrade \
    apk-tools=3.0.11-r0 \
    libapk=3.0.11-r0 \
    libffi=3.8.2-r0 \
    libxml2=2.13.9-r5 \
    zstd-libs=1.6.0-r1 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    busybox=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    zstd=1.6.0-r1
