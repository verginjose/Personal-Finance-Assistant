# Chainguard publishes a low-to-zero-CVE kubectl build on the cluster's current
# minor track. The workflow records the resolved digest and scans the assembled
# runtime before this candidate can be used by the CronJob.
ARG KUBECTL_IMAGE=chainguard/kubectl@sha256:c66e0a187daeb3e8fdc70f18e0415e139f460f0cfb6ae0266be4f8f9c9ec9c9e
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
