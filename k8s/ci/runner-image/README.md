# Hardened self-hosted runner image

The official runner image bundles npm inside both Node runtimes and Docker,
Buildx, containerd, and runc. The [Fedora runner](../README.md) jobs need Node to run
JavaScript Actions but do not invoke npm or npx. Image builds use rootless
BuildKit in a separate Compose container, so the runner does not need a Docker engine or
client. The derived image retains the Node runtimes and removes the unused
package managers, dependency trees, and container tooling. It also removes
Ubuntu's unused service-manager and package-management daemons. It does not run
`apt autoremove`, which would remove Python and other shared libraries expected
by runner jobs.

Build and smoke-check the amd64 candidate from the repository root:

```sh
docker build --platform linux/amd64 \
  --file k8s/ci/runner-image/Dockerfile \
  --tag pfa-ci-runner:candidate \
  k8s/ci/runner-image

docker run --rm --entrypoint /bin/bash pfa-ci-runner:candidate -euc '
  test -x /home/runner/run.sh
  /home/runner/bin/Runner.Listener --version
  for runtime in node20 node24; do
    prefix="/home/runner/externals/${runtime}"
    test -x "${prefix}/bin/node"
    "${prefix}/bin/node" -e "require(\"fs\"); require(\"child_process\")"
    test ! -e "${prefix}/lib/node_modules/npm"
    test ! -e "${prefix}/bin/npm"
    test ! -e "${prefix}/bin/npx"
  done
  command -v bash curl openssl jq
  for tool in docker dockerd docker-init docker-proxy containerd containerd-shim containerd-shim-runc-v2 ctr runc; do
    ! command -v "$tool" >/dev/null 2>&1
  done
  test ! -e /usr/local/lib/docker/cli-plugins/docker-buildx
'

trivy image --scanners vuln pfa-ci-runner:candidate
```

Do not deploy a candidate until its scan is reviewed and the runner can
complete the repository's normal validation workflow.
