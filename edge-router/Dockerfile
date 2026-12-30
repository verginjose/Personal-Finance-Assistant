ARG BASE_IMAGE_REGISTRY=docker.io/rancher
FROM ${BASE_IMAGE_REGISTRY}/mirrored-library-traefik:3.7.13
COPY --chown=65534:65534 --chmod=0644 traefik.yaml /etc/traefik/traefik.yaml
COPY --chown=65534:65534 --chmod=0644 routes.yaml /etc/traefik/routes.yaml
USER 65534:65534
EXPOSE 8080 9090
ENTRYPOINT ["traefik"]
CMD ["--configFile=/etc/traefik/traefik.yaml"]
