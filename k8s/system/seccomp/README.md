# Fedora BuildKit seccomp profile

[CI preparation](../../../scripts/ci/oci.py) copies [buildkitd.json](buildkitd.json) to `/etc/varavu-oci-ci/buildkitd/seccomp.json` for the [BuildKit container](../../ci/compose.yml). The OCI node hosts the registry. It does not need a kubelet profile for this builder.

`buildkitd.json` replaces the `seccompProfile: Unconfined` that rootless
BuildKit used to need. It is a deny-list, because the runtime needs a wide set
of syscalls and an allow-list is where builds break.

What it blocks, and why:

| Group | Syscalls | Effect |
|---|---|---|
| Cross-process access | `ptrace`, `process_vm_readv`, `process_vm_writev` | A build step can no longer inspect or control the daemon (`--oci-worker-no-process-sandbox` shares its namespaces). |
| Kernel observability | `bpf`, `perf_event_open`, `io_uring_*` | Removes the common memory-corruption/escape surface. |
| Memory trickery | `userfaultfd` | Removes the classic heap-grooming primitive. |
| Credentials | *(not denied)* | `runc` joins a session keyring when initialising every container, so denying `keyctl`/`add_key`/`request_key` breaks every `RUN` with `unable to join session keyring`. Left allowed; the process sandbox was the layer that would have isolated it. |
| Kernel code | `init_module`, `finit_module`, `delete_module`, `kexec_load`, `kexec_file_load` | No module loading or kexec. |
| Misc | `reboot`, `acct`, `swapon`, `swapoff`, `open_by_handle_at`, `nfsservctl`, `lookup_dcookie` | Not needed by a build; cheap to deny. |

## Validate a change

Check JSON syntax with `python3 -m json.tool k8s/system/seccomp/buildkitd.json >/dev/null`. Once the runner is idle, stop CI, repeat [CI preparation](../../../scripts/README.md#install) and start a fresh session. Exercise a build with a Dockerfile `RUN` instruction and inspect `varavu ci logs buildkitd` for denied operations.
