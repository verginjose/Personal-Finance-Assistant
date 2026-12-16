# Preserve the exact RabbitMQ/Erlang release and refresh only Debian packages.
FROM rabbitmq:4.4.2-management@sha256:55a4d0c7057da93a9888eaba861745a673c863b6fd161e2bb01f0de4802c1df5

USER root
RUN set -eux; \
    dpkg-query -W -f='${binary:Package}\n' \
      | awk '/^(rabbitmq-server|erlang-)/ { print $1 }' \
      | xargs -r apt-mark hold; \
    apt-get update; \
    apt-get upgrade -y --no-install-recommends; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*

USER rabbitmq
