# Portainer CE on the Fedora Docker host

After `./scripts/varavu install`, use `varavu portainer start`,
`varavu portainer status` and `varavu portainer stop`. The local Docker
environment shows both `varavu` and `varavu-ci` projects. Stopping the UI
through the CLI preserves its network settings. Use the explicit disconnect
procedure below to withdraw remote access.

For the combined monitoring, alerts and Portainer setup, run `./scripts/setup.sh --portainer-policy` as your regular Fedora user. The individual commands below are for standalone setup or recovery.

Portainer runs separately from Varavu. Its Docker socket grants host-level
administration. Use a unique administrator password and restrict Cloudflare
Access to trusted operators. Do not add the UI to the finance app network.

The first installation requires explicit opt-in to the Fedora policy module.
It assigns a separate MCS-constrained domain and lets that domain connect to
container runtime sockets of the specified types. SELinux matches types, not
individual file paths. The Docker API still grants administrative control.
No other container is assigned this domain automatically. To avoid any policy
changes use `./scripts/setup.sh --monitoring-only` and the terminal menu.
To remove the module, stop Portainer first, then use `sudo semodule -r varavu_portainer`.

1. Run `sudo ./scripts/portainer.sh install --install-policy`. Open https://127.0.0.1:9443 on
   Fedora immediately. Accept the locally generated certificate for this
   loopback address and create the first administrator. Select the local
   Docker environment. If setup times out, run
   `sudo ./scripts/portainer.sh restart` and reload.
2. In Cloudflare Zero Trust, add a **Self-hosted** Access application for
   `portainer.verginjose.cloud` covering every path. Reuse the restricted
   operator policy and identity provider used by `argocd.verginjose.cloud`.
   Verify the allowed identities and avoid Everyone and Bypass policies.
3. In the existing remotely managed tunnel, add a **Published application
   route** for `portainer.verginjose.cloud`. Choose HTTP and service URL
   `portainer:9000`. Enable **Protect with Access** for the Portainer
   application. Keep the existing routes. No host port 9000 is published.
4. Run `sudo ./scripts/portainer.sh connect`. The script tests the local
   admin and both unauthenticated Access redirects before attaching
   cloudflared to the management bridge. A redirect cannot verify who is
   allowed through the policy. Test in a private window and confirm you
   see Access first, then Portainer. Use `sudo ./scripts/portainer.sh status`
   to inspect the connector. The Varavu unit retries attachment on startup.
   If the network was offline at startup, rerun connect after it recovers.

The Docker UI is reachable over the tunnel while the Compose connector runs.
The K3s connector cannot resolve the private Docker service name. Use the
local UI or the [Varavu CLI](shared-runtime.md) to manage the host. Keep Varavu's
deployment and platform switches in the runtime scripts. Avoid recreating the
externally deployed stack through Portainer.

To withdraw remote access, run `sudo ./scripts/portainer.sh disconnect` and
remove the Portainer route and DNS record before retiring its Access policy.
Use `sudo ./scripts/portainer.sh stop` to also stop the UI. The named data
volume remains. Reinstalling with the same project reuses the volume.
