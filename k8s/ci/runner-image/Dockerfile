FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300
LABEL org.opencontainers.image.source="https://github.com/verginjose/Personal-Finance-Assistant"

USER root
ENV DEBIAN_FRONTEND=noninteractive

# Apply currently published Ubuntu security updates to the vendor runner base.
RUN apt-get update \
    && apt-get -y upgrade \
    && rm -rf /var/lib/apt/lists/*

# Actions use the Node executable directly; they do not invoke npm or npx.
# Keep the embedded Node runtimes required by JavaScript Actions, but remove
# their unused package managers and dependency trees (including vulnerable
# transitive packages such as cross-spawn). The repository workflows do not
# call npm or npx; application builds happen in separate BuildKit containers.
RUN set -eux; \
    for runtime in node20 node24; do \
      prefix="/home/runner/externals/${runtime}"; \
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
