# Grafana 13.4.0 with unused bundled Go datasource plugin binaries removed.
# Keeps core Grafana, Prometheus, Postgres, and user-installed VictoriaLogs/Redis plugins.
FROM grafana/grafana:13.4.0@sha256:0dcf4655bb133fe9f477dadc16c89b28d3da234b4598221ea693c391ac0d68b2

USER root
RUN apk upgrade --no-cache \
    && rm -rf \
      /usr/share/grafana/data/plugins-bundled/tempo \
      /usr/share/grafana/data/plugins-bundled/influxdb \
      /usr/share/grafana/data/plugins-bundled/stackdriver \
      /usr/share/grafana/data/plugins-bundled/mysql \
      /usr/share/grafana/data/plugins-bundled/zipkin \
      /usr/share/grafana/data/plugins-bundled/opentsdb \
      /usr/share/grafana/data/plugins-bundled/mssql \
      /usr/share/grafana/data/plugins-bundled/loki \
      /usr/share/grafana/data/plugins-bundled/jaeger \
      /usr/share/grafana/data/plugins-bundled/grafana-pyroscope-datasource \
      /usr/share/grafana/data/plugins-bundled/elasticsearch \
      /usr/share/grafana/data/plugins-bundled/cloudwatch \
      /usr/share/grafana/data/plugins-bundled/azuremonitor \
      /usr/share/grafana/data/plugins-bundled/graphite \
      /usr/share/grafana/data/plugins-bundled/parca \
      /usr/share/grafana/data/plugins-bundled/alertmanager
USER 472
