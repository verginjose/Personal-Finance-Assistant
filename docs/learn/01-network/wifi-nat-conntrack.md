[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Cloudflare Tunnel](cloudflare-tunnel.md) · [Next · Linux packet path](linux-packet-path.md)

# How do Wi-Fi roaming, router NAT, conntrack, and firewalld affect Varavu?

Running Kubernetes on a Fedora laptop over Wi-Fi creates four networking hazards that a data-center server with a static Ethernet IP never faces: changing DHCP (Dynamic Host Configuration Protocol) addresses when switching Wi-Fi networks, residential router NAT (Network Address Translation) expiring idle UDP/TCP flows, Linux kernel `conntrack` (connection tracking) holding stale NAT state across pod restarts, and Fedora's `firewalld` dropping forwarded pod traffic by default. Varavu solves each of these explicitly in its host configuration and manifests.

```mermaid
flowchart LR
  subgraph PodNet["K3s pod network (10.42.0.0/16)"]
    CFD["cloudflared pod (10.42.0.x)"]
    Core["CoreDNS pod (10.43.0.10)"]
  end

  subgraph Fedora["Fedora laptop kernel"]
    FW["firewalld (trusted: 10.42.0.0/16, 10.43.0.0/16)"]
    CT["nf_conntrack table (SNAT/DNAT + UDP/TCP state)"]
    Dummy["dummy0 (10.99.99.1/32 static K3s Node IP)"]
    WiFi["wlp* Wi-Fi NIC (DHCP LAN IP)"]
  end

  subgraph HomeLAN["Home router / ISP"]
    NAT["Home router NAT (LAN -> public WAN IP)"]
    Internet["Cloudflare Edge (7844) & DNS (1.1.1.1 / 8.8.8.8)"]
  end

  CFD --> FW
  Core --> FW
  FW --> CT
  CT -->|"MASQUERADE to Wi-Fi IP"| WiFi
  WiFi --> NAT
  NAT --> Internet
  Dummy -. "decouples K3s API from Wi-Fi IP" .-> CT
```

Outbound traffic from pods (`10.42.0.0/16`) crosses Fedora's `firewalld` and `nf_conntrack` table, gets source-NATted (masqueraded) onto the laptop's active Wi-Fi interface, and is NATted a second time by the home router onto the ISP's public IP. Meanwhile, K3s's own control-plane address is anchored to `dummy0` (`10.99.99.1/32`) so Wi-Fi IP changes never break the cluster's `kubernetes` Service endpoint.

## Four laptop-network hazards and Varavu's mitigations

| Hazard on a Fedora laptop | What breaks without a fix | Varavu's mitigation in this repo |
|---|---|---|
| **Wi-Fi DHCP IP changes** | K3s node `InternalIP` changes; the `kubernetes` Service endpoint (`10.43.0.1 -> <node>:6443`) and `NetworkPolicy` allowlists for `10.99.99.1` break | [k8s/host/k3s-node-ip.service](../../../k8s/host/k3s-node-ip.service) creates `dummy0` with `10.99.99.1/32` before K3s starts |
| **Wi-Fi DHCP DNS server changes** | CoreDNS runs with `dnsPolicy: Default` and snapshots `/etc/resolv.conf` at pod start; moving to a new router leaves CoreDNS forwarding to an unreachable gateway IP (`server misbehaving`) | [k8s/infrastructure/coredns-custom.yaml](../../../k8s/infrastructure/coredns-custom.yaml) pins upstream forwarding to `1.1.1.1` and `8.8.8.8` |
| **Fedora `firewalld` default `FORWARD` drop** | Service `ClusterIP` packets marked by `kube-proxy` may pass, while Ingress or pod-to-pod packets addressed to a pod IP get dropped -> `502 Bad Gateway` | [k8s/setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh) adds `10.42.0.0/16` and `10.43.0.0/16` to `firewalld`'s `trusted` zone |
| **Router NAT & idle timeouts on long-lived flows** | Residential routers drop idle UDP mappings (QUIC `7844`) or idle TCP sockets (SSE `/api/command/notifications`) after 30–300 seconds | `cloudflared` sends QUIC/HTTP2 keepalives and reconnects automatically; `frontend/nginx.conf` sets `proxy_read_timeout 86400s` and `edge-router/routes.yaml` sets `notifications` `responseHeaderTimeout: 1800s` with `flushInterval: -1ms`; SSE heartbeats keep intermediate NAT tables warm |

## Where NAT happens (and where it does not)

Trace a single outbound connection from `cloudflared` to Cloudflare edge (`UDP 7844`):

1. **Pod origination:** `cloudflared` binds an ephemeral source port on its pod IP (`10.42.0.x`, illustrative) and sends a UDP packet to a Cloudflare edge IP on port `7844`.
2. **Host masquerade (SNAT #1):** Because `10.42.0.x` is private to the laptop, the kernel's `POSTROUTING` NAT chain rewrites the source IP to the laptop's Wi-Fi IP (for example, `192.168.x.y`, runtime-dependent) and records a 5-tuple entry in Fedora's `nf_conntrack` table.
3. **Home router NAT (SNAT #2):** Your Wi-Fi router rewrites the source IP from the LAN IP to your ISP WAN IP and records the flow in the router's own NAT table. (If your ISP uses CGNAT—Carrier-Grade NAT—there is a third NAT hop at the ISP; outbound `cloudflared` survives CGNAT transparently because it never needs inbound port forwarding.)
4. **Return path:** Cloudflare replies to the WAN IP:port -> home router reverses SNAT #2 -> Fedora `nf_conntrack` reverses SNAT #1 -> kernel routes back to `cni0` and `cloudflared`'s `veth` interface.

By contrast, **pod-to-pod traffic inside K3s** (for example, `frontend` -> `edge-router` -> `command-service`) never leaves the laptop and never hits Wi-Fi or the home router. It only undergoes Kubernetes Service DNAT (Destination NAT) via `kube-proxy` or Envoy endpoint selection inside the host kernel.

## Connection tracking (`conntrack`) and pod restarts

Linux `nf_conntrack` caches the translation for every active TCP and UDP flow so the kernel does not re-evaluate full NAT rules on every packet. Two subtle behaviors matter on this laptop:

- **UDP flows stay pinned until timeout:** Unlike TCP (which has `FIN`/`RST`), UDP has no teardown packet. If CoreDNS restarts or a Wi-Fi link flaps, stale UDP conntrack entries (such as DNS queries to `10.43.0.10:53` or QUIC flows on `7844`) can linger until `nf_conntrack_udp_timeout` expires unless flushed or re-bound on a new source port.
- **Double-accounting avoided in laptop metrics:** Notice how [k8s/host/laptop_metrics.py](../../../k8s/host/laptop_metrics.py) filters `/sys/class/net/*` to interfaces that have a `/device` symlink (physical NICs only). Counting `cni0`, `veth*`, `flannel.1`, and `dummy0` alongside Wi-Fi would count the same bytes multiple times.

> **Runtime facts requiring live host verification:** Your active Wi-Fi interface name (e.g., `wlp*`), current DHCP IP, whether your ISP uses CGNAT, current `nf_conntrack_count` vs `nf_conntrack_max`, and live `firewalld` zones can only be confirmed on the Fedora host.

## Worked example: switching the laptop from home Wi-Fi to a phone hotspot

1. You disconnect from home Wi-Fi and join a mobile hotspot. NetworkManager assigns a new LAN IP and a new DHCP DNS server to your Wi-Fi interface.
2. **What stays completely unaffected:**
   - `dummy0` still holds `10.99.99.1/32`, so K3s API server, `kubelet`, `prometheus`, and `vector` keep working without a restart.
   - CoreDNS still forwards external lookups to `1.1.1.1` / `8.8.8.8` via `coredns-custom`, ignoring the changed host `/etc/resolv.conf`.
   - Internal pod-to-pod traffic (`frontend` -> `edge-router` -> Rust services -> PostgreSQL) never touched Wi-Fi.
3. **What reconnects:**
   - Existing `cloudflared` QUIC/TCP connections bound to the old Wi-Fi IP time out, fail keepalives, and open fresh outbound sockets using the new hotspot IP and NAT path. Public requests to `https://verginjose.cloud` pause briefly during reconnect and resume once Cloudflare registers the new connectors.
   - Any active browser SSE stream drops and automatically reconnects per [Stream delivery and reconnect](../05-async/sse-and-reconnect.md).

## Realistic failure case: `502 Bad Gateway` from local Ingress after a Fedora firewall reset

If `firewalld` is reset or reinstalled without re-running the trusted-zone step from [k8s/setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh):

- **Symptom:** `kubectl get pods` shows everything `Running` and `Ready`, `ClusterIP` probes inside pods work, yet `curl -H 'Host: finance.local' http://127.0.0.1/` returns `502 Bad Gateway` (documented in [k8s/README.md](../../../k8s/README.md) and [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)).
- **Root cause:** Fedora's `firewalld` default `FORWARD` policy drops forwarded packets between the K3s Traefik pod and the `frontend` pod IP (`10.42.0.0/16`).
- **Verification & fix:** Check `firewall-cmd --zone=trusted --list-sources` for both `10.42.0.0/16` and `10.43.0.0/16`.

## Safe read-only verification commands

```bash
# 1. Inspect host interfaces (look for dummy0 10.99.99.1/32, cni0, and your physical Wi-Fi NIC)
ip -brief -4 addr show

# 2. Check Fedora firewalld trusted sources (requires sudo or polkit auth on Fedora)
sudo firewall-cmd --zone=trusted --list-all

# 3. Check Linux conntrack utilization (read-only procfs sysctls)
cat /proc/sys/net/netfilter/nf_conntrack_count /proc/sys/net/netfilter/nf_conntrack_max

# 4. Inspect active outbound tunnel sockets or host listeners
ss -tunap | grep -E '7844|6443|30500' || true

# 5. Check default route and Wi-Fi link state
ip -4 route show default
```

Illustrative `firewall-cmd --zone=trusted --list-all` excerpt on a configured host:

```text
trusted (active)
  target: ACCEPT
  sources: 10.42.0.0/16 10.43.0.0/16
```

---

Previous: [Cloudflare Tunnel](cloudflare-tunnel.md) · Next: [Linux packet path](linux-packet-path.md)
