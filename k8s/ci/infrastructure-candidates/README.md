# Infrastructure candidate publishing

Use **Actions → Infrastructure images → Run workflow**. Choose one of seven candidate images to publish, or `verify-registry-gc` to build, smoke-test and scan the registry helper without publishing. The three existing maintenance branches retain their path-filtered push triggers after they incorporate the new workflow. Changes to the shared publisher trigger only components assigned to the matching maintenance branch. Pull requests run the local registry helper checks and validate the selector and shell scripts without publishing.

The common build script publishes to the same GHCR repositories, preserves existing tag conventions and build flags, and records the exact immutable digest. Component smoke scripts preserve the original checks. Registry-GC blocks fixable vulnerabilities; the other scans are inventory/reporting, not a zero-CVE gate. SARIF categories remain stable. JSON-only scans do not get security-event write permission. Candidates never update active deployment manifests.

Run the selector tests with `python3 -I -m unittest discover -s k8s/ci/infrastructure-candidates -p 'test_*.py' -v`. Run `bash -n` on the shell scripts to check syntax. A full candidate build requires Docker, GHCR credentials and the GitHub-hosted runner environment.
