# All RUN steps execute on Fedora's native CPU. The ARM stage only copies files.
FROM --platform=$BUILDPLATFORM docker.io/library/rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94 AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc-aarch64-linux-gnu g++-aarch64-linux-gnu libc6-dev-arm64-cross cmake \
    && rustup target add aarch64-unknown-linux-gnu
ENV CARGO_BUILD_JOBS=2 \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
    CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
    AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar
WORKDIR /build
ARG CARGO_MIRROR_URL=
ARG BINARY
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=shared \
    --mount=type=cache,id=a1-${BINARY},target=/build/target,sharing=locked \
    --mount=type=secret,id=ci_ca,required=true \
    set -eu; \
    if [ -n "$CARGO_MIRROR_URL" ]; then \
      printf '[source.crates-io]\nreplace-with = "pfa-cache"\n[source.pfa-cache]\nregistry = "sparse+%s"\n' "$CARGO_MIRROR_URL" > /usr/local/cargo/config.toml; \
      export CARGO_HTTP_CAINFO=/run/secrets/ci_ca; \
    fi; \
    cargo clean -p "$BINARY"; \
    cargo clean --release --target aarch64-unknown-linux-gnu -p "$BINARY"; \
    cargo test --locked; \
    cargo build --locked --release --target aarch64-unknown-linux-gnu --bin "$BINARY"; \
    cp "target/aarch64-unknown-linux-gnu/release/$BINARY" /service; \
    aarch64-linux-gnu-readelf -h /service | grep -q 'Machine:.*AArch64'

FROM docker.io/library/debian:bookworm-slim
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /service /usr/local/bin/service
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/service"]
