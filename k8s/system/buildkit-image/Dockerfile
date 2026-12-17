FROM moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585
USER root
RUN apk upgrade --no-cache \
    && rm -f /usr/bin/buildkit-cni-loopback /usr/bin/buildkit-cni-host-local /usr/bin/buildkit-cni-firewall /usr/bin/buildkit-cni-bridge
USER 1000:1000
