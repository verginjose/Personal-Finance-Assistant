# Hardened self-hosted runner image

The official runner image bundles npm inside both Node runtimes. This
repository's workflows need the Node executables to run JavaScript Actions but
do not invoke npm or npx; application builds run in separate BuildKit
containers. The derived image retains those Node runtimes and removes the
unused npm trees, including vulnerable transitive packages such as
`cross-spawn`.

Build and smoke-check the amd64 candidate from the repository root:

```sh
docker build --platform linux/amd64 \
  --file k8s/ci/runner-image/Dockerfile \
  --tag pfa-ci-runner:candidate \
  k8s/ci/runner-image

docker run --rm --entrypoint /bin/bash pfa-ci-runner:candidate -euc '
  test -x /home/runner/run.sh
  for runtime in node20 node24; do
    prefix="/home/runner/externals/${runtime}"
    test -x "${prefix}/bin/node"
    "${prefix}/bin/node" -e "require(\"fs\"); require(\"child_process\")"
    test ! -e "${prefix}/lib/node_modules/npm"
    test ! -e "${prefix}/bin/npm"
    test ! -e "${prefix}/bin/npx"
  done
  command -v bash curl openssl jq
'

trivy image --scanners vuln pfa-ci-runner:candidate
```

Do not deploy a candidate until its scan is reviewed and the runner can
complete the repository's normal validation workflow.
