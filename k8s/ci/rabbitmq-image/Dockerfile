# Preserve the exact RabbitMQ/Erlang release and refresh only Debian packages.
FROM rabbitmq:4.2.9-management@sha256:29cdbed2649e55c0af6deb5e5c0500f7c1c703b27393f428a6eb40865a3ce6a9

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
