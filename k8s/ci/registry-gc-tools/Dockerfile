# Minimal runtime for the registry-gc CronJob. Keep this image aligned with
# the kubectl minor used by the cluster; the binary checksum is from dl.k8s.io.
FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2

ARG KUBECTL_VERSION=v1.36.7
ARG KUBECTL_SHA256=b08f96b43904747897fe569b3c51056b00ddfc67847f6db1bf9fe0c9583a2d26

RUN set -eux; \
    apk upgrade --no-cache; \
    apk add --no-cache bash ca-certificates curl jq; \
    curl -fSL --retry 3 --retry-delay 2 \
      "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl" \
      -o /usr/local/bin/kubectl; \
    echo "${KUBECTL_SHA256}  /usr/local/bin/kubectl" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/kubectl; \
    kubectl version --client=true --output=yaml

ENV HOME=/tmp
WORKDIR /tmp
USER 65534:65534

ENTRYPOINT ["/bin/bash"]
