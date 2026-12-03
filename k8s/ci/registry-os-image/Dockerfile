# Keep the Distribution binary from the pinned upstream release, refreshing
# only the Alpine runtime packages for security fixes.
FROM registry:3.1.2@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c
USER 0
RUN apk update \
 && apk upgrade --no-cache \
 && rm -rf /var/cache/apk/*
