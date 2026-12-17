FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f
LABEL org.opencontainers.image.source="https://github.com/verginjose/Personal-Finance-Assistant"

USER root
ENV DEBIAN_FRONTEND=noninteractive

# Apply currently published Ubuntu security updates to the vendor runner base.
RUN apt-get update \
    && apt-get -y upgrade \
    && rm -rf /var/lib/apt/lists/*

# This is a non-booted container, so service-manager and desktop package
# management daemons are unused. Removing their executables (without running
# autoremove) also keeps Python and the shared Ubuntu libraries used by runner
# jobs.
RUN apt-get purge -y \
      packagekit \
      polkitd \
      systemd \
      systemd-dev \
      systemd-sysv \
      software-properties-common \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Repository workflows use JavaScript and shell actions plus rootless BuildKit
# for image builds. They do not invoke Docker or containerd inside the runner;
# Docker commands in build workflows execute on GitHub-hosted runners. Remove
# the upstream static Docker engine/client bundle and Buildx plugin, which are
# unnecessary in this unprivileged Kubernetes runner and carry their own Go
# dependency advisories.
RUN set -eux; \
    rm -f \
      /usr/bin/docker \
      /usr/bin/dockerd \
      /usr/bin/docker-init \
      /usr/bin/docker-proxy \
      /usr/bin/containerd \
      /usr/bin/containerd-shim \
      /usr/bin/containerd-shim-runc-v2 \
      /usr/bin/ctr \
      /usr/bin/runc; \
    rm -f \
      /usr/local/lib/docker/cli-plugins/docker-buildx \
      /usr/lib/docker/cli-plugins/docker-buildx \
      /usr/libexec/docker/cli-plugins/docker-buildx; \
    rmdir /usr/local/lib/docker/cli-plugins /usr/local/lib/docker 2>/dev/null || true; \
    for tool in docker dockerd docker-init docker-proxy containerd containerd-shim containerd-shim-runc-v2 ctr runc; do \
      if command -v "$tool" >/dev/null 2>&1; then \
        echo "unexpected bundled tool remains: $tool" >&2; \
        exit 1; \
      fi; \
    done; \
    test ! -e /usr/local/lib/docker/cli-plugins/docker-buildx; \
    test ! -e /usr/lib/docker/cli-plugins/docker-buildx; \
    test ! -e /usr/libexec/docker/cli-plugins/docker-buildx

# Actions use the Node executable directly; they do not invoke npm or npx.
# Keep the embedded Node runtimes required by JavaScript Actions, but remove
# their unused package managers and dependency trees (including vulnerable
# transitive packages such as cross-spawn).
RUN set -eux; \
    for prefix in /home/runner/externals/node*; do \
      [ -d "${prefix}" ] || continue; \
      case "${prefix}" in *_alpine*) continue ;; esac; \
      node="${prefix}/bin/node"; \
      test -x "${node}"; \
      "${node}" --version; \
      "${node}" -e 'require("fs"); require("child_process");'; \
      rm -rf "${prefix}/lib/node_modules/npm"; \
      rm -f "${prefix}/bin/npm" "${prefix}/bin/npx"; \
      test ! -e "${prefix}/lib/node_modules/npm"; \
      test ! -e "${prefix}/bin/npm"; \
      test ! -e "${prefix}/bin/npx"; \
      "${node}" -e 'console.log(`Node action runtime still works: ${process.execPath}`)'; \
    done

USER runner
