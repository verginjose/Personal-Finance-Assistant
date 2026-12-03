# Chainguard publishes a low-to-zero-CVE kubectl build on the cluster's current
# minor track. The workflow records the resolved digest and scans the assembled
# runtime before this candidate can be used by the CronJob.
ARG KUBECTL_IMAGE=chainguard/kubectl@sha256:c72018fb3a29ea34b1d6190ee2e0d7276bef976c1feb628adb5b1c81256169a8
FROM ${KUBECTL_IMAGE} AS kubectl

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2

RUN set -eux; \
    apk upgrade --no-cache; \
    apk add --no-cache bash ca-certificates curl jq

COPY --from=kubectl /usr/bin/kubectl /usr/local/bin/kubectl

ENV HOME=/tmp
WORKDIR /tmp
USER 65534:65534

ENTRYPOINT ["/bin/bash"]
