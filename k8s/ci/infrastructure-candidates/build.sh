#!/usr/bin/env bash
set -euo pipefail
component="${1:?component required}"
case "$component" in
  buildkit) package=pfa-buildkit; context=k8s/system/buildkit-image ;;
  grafana) package=pfa-grafana; context=k8s/ci/grafana-image ;;
  postgres) package=pfa-postgres; context=k8s/ci/postgres-image ;;
  rabbitmq) package=pfa-rabbitmq; context=k8s/ci/rabbitmq-image ;;
  registry-gc) package=pfa-registry-gc-tools; context=k8s/ci/registry-gc-tools ;;
  registry-os) package=pfa-registry-os-patched; context=k8s/ci/registry-os-image ;;
  runner) package=pfa-ci-runner; context=k8s/ci/runner-image ;;
  *) echo 'Unknown component' >&2; exit 1 ;;
esac
owner="${GITHUB_REPOSITORY_OWNER,,}"
image="ghcr.io/$owner/$package"
tag="${GITHUB_SHA::12}"
flags=()
case "$component" in
  buildkit) tag="$tag-$GITHUB_RUN_ID" ;;
  rabbitmq|registry-os) flags+=(--provenance=false) ;;
esac
metadata="$RUNNER_TEMP/$component-image-metadata.json"
docker buildx build --pull --platform linux/amd64 \
  "${flags[@]}" --file "$context/Dockerfile" \
  --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
  --tag "$image:$tag" --push --metadata-file "$metadata" "$context"
digest="$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$metadata")"
image_ref="$image@$digest"
printf 'image_ref=%s\ndigest=%s\n' "$image_ref" "$digest" >> "$GITHUB_OUTPUT"
printf 'CANDIDATE_IMAGE=%s\n' "$image_ref" >> "$GITHUB_ENV"
{
  printf '## %s candidate published\n\n- Exact image: %s\n' "$component" "$image_ref"
  echo '- Active manifests were not changed.'
  case "$component" in
    postgres) echo '- PostgreSQL 15.20 Alpine 3.24; package revisions pinned in the Dockerfile.' ;;
    rabbitmq) echo '- RabbitMQ and Erlang held at upstream versions; Debian packages upgraded.' ;;
    registry-gc) echo '- Visibility will be checked by anonymous pull.' ;;
    registry-os) echo '- Verify GHCR public read access before pinning or deploying.' ;;
    runner) visibility="$(gh api "users/$owner/packages/container/pfa-ci-runner" --jq '.visibility')"
      printf -- '- GHCR visibility: %s\n' "$visibility" ;;
  esac
} >> "$GITHUB_STEP_SUMMARY"
