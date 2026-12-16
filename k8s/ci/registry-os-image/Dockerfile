# Keep the Distribution binary from the pinned upstream release, refreshing
# only the Alpine runtime packages for security fixes.
FROM registry:3.1.4@sha256:41d26afe8fcc6a4207477775043700b6a3af939268b9d5b44b8af9bd6aeef2c0
USER 0
RUN apk update \
 && apk upgrade --no-cache \
 && rm -rf /var/cache/apk/*
