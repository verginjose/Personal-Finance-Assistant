# Preserve the exact Grafana release and refresh only its Alpine OS packages.
FROM grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101
USER 0
RUN apk update \
 && apk upgrade --no-cache \
 && rm -rf /var/cache/apk/*
USER 472
