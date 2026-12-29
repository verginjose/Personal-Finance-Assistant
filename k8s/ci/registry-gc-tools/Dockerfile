# Build kubectl v1.37.4 (within the supported one-minor skew from the v1.36
# cluster) using Go 1.27.5 and a patched golang.org/x/net so the assembled
# helper image carries zero fixable CVEs.
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS kubectl-builder

ARG KUBECTL_VERSION=v1.37.4
ARG X_NET_VERSION=v0.64.0
ARG OTEL_VERSION=v1.47.0

RUN apk add --no-cache git

WORKDIR /src
RUN set -eux; \
    git clone --depth 1 --branch "${KUBECTL_VERSION}" https://github.com/kubernetes/kubernetes.git .; \
    rm -rf vendor; \
    go get "golang.org/x/net@${X_NET_VERSION}" "go.opentelemetry.io/otel@${OTEL_VERSION}" "go.opentelemetry.io/otel/trace@${OTEL_VERSION}"; \
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build \
      -trimpath \
      -ldflags="-s -w -X k8s.io/component-base/version.gitVersion=${KUBECTL_VERSION} -X k8s.io/component-base/version.gitMajor=1 -X k8s.io/component-base/version.gitMinor=37" \
      -o /out/kubectl ./cmd/kubectl

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2

RUN set -eux; \
    apk upgrade --no-cache; \
    apk add --no-cache bash ca-certificates curl jq

COPY --from=kubectl-builder /out/kubectl /usr/local/bin/kubectl

ENV HOME=/tmp
WORKDIR /tmp
USER 65534:65534

ENTRYPOINT ["/bin/bash"]
