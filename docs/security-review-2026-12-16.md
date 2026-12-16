# Varavu security review · 16 December 2026

This review covers the dependency changes from master at `c956f9a` and selected source controls. The November audit describes an older architecture. Its findings need individual verification against the current services.

## Changes and evidence

| Area | Finding | Remediation and verification |
| --- | --- | --- |
| Android tooling | Capacitor CLI 8.6.0 resolved tar 7.5.24, including [GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp). This dependency runs during builds. | CLI 8.7.1 resolves tar 8.1.9. Both npm projects returned zero findings with development dependencies included. Android initialization and sync passed. |
| Rust JSON | All three services locked serde_json 1.0.154. RustSec lists RUSTSEC-2026-0649, 0650 and 0659. | Raised the minimum and locked 1.0.157 in each service. |
| Rust database drivers | SQLx feature selection included MySQL and SQLite packages in the lockfiles. These entries alone do not establish runtime exposure. | Moved data type features to sqlx-postgres. The locks no longer contain sqlx-mysql, rsa 0.9 or libsqlite3-sys. |
| Authentication | The general-purpose JWT backend included extra asymmetric crypto dependencies. The application issues HMAC tokens. | Selected the AWS-LC provider. Existing HS256, HS384 and HS512 compatibility and time-claim rejection tests passed. |
| OCR | The GPU build installed python-multipart 0.0.9 independently of the application requirements. FastAPI 0.115.0 constrained Starlette to an older line. | CPU and GPU builds now share FastAPI 0.168.1, Starlette 1.10.0 and python-multipart 0.0.34. The common environment passed pip check and the OCR tests with mocked inference. |

## Control checks

- The edge configuration removes inbound identity headers before forward authentication. The verifier supplies X-User-Id. Command idempotency lookups scope keys by user ID. This sample does not cover every authorization path.
- Application workloads in k8s/apps disable automatic service account token mounting. The OCR container drops all capabilities and uses a read-only root filesystem.
- Native pull request validation uses hosted runners with read-only contents access. The self-hosted deployment workflow runs on selected branch pushes or manual dispatch. The reviewed workflow action references use commit hashes.

## Remaining work and limits

1. Before merging, build and push the new GPU base from this branch on the cluster using `./k8s/start.sh --build-ocr-base`. Confirm `finance/ocr-base:cu126-py311-v2` is available. The normal service build only copies application files. After deployment, verify a real receipt and check readiness.
2. Review replacement options for the RustSec maintenance notices on chrono, instant and rustls-pemfile. They are tracked separately from vulnerability findings.
3. After merge and image promotion, rerun security-inventory on master and review Dependabot, code scanning and secret scanning. No findings were dismissed or scanner categories retired.

The local comparison used the GitHub-reviewed advisory database for npm and Cargo locks and direct Python pins, plus RustSec for the Cargo locks. It found no remaining matching vulnerability records in that scope. Advisory data changes over time. The Paddle GPU wheel comes from a separate index. Its contents, production images, live cluster, repository history and private GitHub alerts were outside this check.
