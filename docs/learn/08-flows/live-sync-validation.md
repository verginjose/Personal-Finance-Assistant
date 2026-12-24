[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Deployment and restore](deployment-and-restore.md) / [Next · Observability](../07-observability/README.md)

# How quickly does Dinner change on another screen?

On a loopback mock server, the 95th percentile time to a matching expense list was **27 ms on desktop and 22 ms at phone width**. These numbers cover browser delivery and rendering work up to a matching layout on an animation frame. They exclude the database, real network, gateway, Redis, Android WebView and display hardware.

## Reproduce the measurement

From a checkout with frontend dependencies installed, run the [browser fixture](../../../frontend/browser/live-sync.mjs) with a Chromium binary you trust. It launches a local HTTP server on an ephemeral loopback port. Output goes to a new temporary directory printed on startup.

```sh
cd frontend
npm test -- --maxWorkers=2
CHROME_BIN=/usr/bin/chromium-browser ITERATIONS=10 npm run test:live-sync
```

Tested application revision `b889d56`, Node 22.24.0, Chromium 159.0.8154.107, headless on Fedora. The suite passed 226 tests across 30 files. The [raw browser results](../../screenshots/live-sync/acceptance-results.json) contain 17 passing checks. Two fresh browser contexts signed in as A and stayed connected through ten add, edit and delete cycles. The mock serves B's changes and A's other session. It does not drive a second human through the write form.

```mermaid
sequenceDiagram
  participant B as Fixture
  participant S as Loopback server
  participant D as Desktop
  participant M as Phone width
  B->>S: Mutate shared state
  S-->>D: Change and notice
  S-->>M: Change and notice
  D->>S: Fetch current data
  M->>S: Fetch current data
  D->>D: Check list at animation frame
  M->>M: Check list at animation frame
```

The clock starts immediately before broadcast. Each sample ends when the list contains Dinner and the expected amount, or the empty state after deletion. Both clients share a machine clock. The desktop draft covers part of the underlying list. Balances and activity have separate correctness checks on the first edit. Notification handlers can trigger refresh before the silent event batch fires.

| Viewport | Warm mutations | Median | 95th percentile | Maximum |
|---|---:|---:|---:|---:|
| 1280 × 800 | 30 | 14 ms | 27 ms | 37 ms |
| 360 × 780 | 30 | 14 ms | 22 ms | 37 ms |

The first 30 changes generated zero automatic read writes. An explicit read still targeted the older ID after prepend. A stale save sent revision 7, received HTTP 409 and retained the draft. The mobile context recovered ₹700 through replay after two missed events. The mock supplies the entire inbox, so the badge result alone cannot validate server pagination.

## Compare the interface

The earlier session captured the before images with a different synthetic inbox. Compare layout and controls across the two datasets.

| View | Before | After |
|---|---|---|
| Desktop light | [Original](../../screenshots/live-sync/before-desktop-light-inbox.png) | [Drawer](../../screenshots/live-sync/after-desktop-light-inbox.png) |
| Desktop dark | [Original](../../screenshots/live-sync/before-desktop-dark-inbox.png) | [Drawer](../../screenshots/live-sync/after-desktop-dark-inbox.png) |
| Phone light | [Original](../../screenshots/live-sync/before-mobile-light-inbox.png) | [Sheet](../../screenshots/live-sync/after-mobile-light-inbox.png) |
| Phone dark | [Original](../../screenshots/live-sync/before-mobile-dark-inbox.png) | [Sheet](../../screenshots/live-sync/after-mobile-dark-inbox.png) |

Inspect the [conflict banner](../../screenshots/live-sync/after-conflict-banner.png), [offline state](../../screenshots/live-sync/after-offline-state.png) and [recovered list](../../screenshots/live-sync/after-offline-recovery.png).

## Command regression run

At revision `88b24bd`, run `cargo test --locked --offline -j 2` from command-service. The working tree included an unrelated broker edit. The default run passed 43 tests including the three live-delivery cases. Four ignored cases passed separately using PostgreSQL 15.20 initialized with the repository SQL files and the [CI audit procedure](../../../.github/workflows/native-validation.yml) adapted for Podman. The database tests exercise recurring jobs, outbox leases and subscription handling. Actual cross-pod Redis delivery remains unverified.

## Installed Android and two-replica checklist

These steps remain unverified. Use disposable accounts and an isolated backend. Avoid using a production account or replacing an installed release with a differently signed debug build.

1. Follow the [mobile build guide](../../../mobile/README.md) and run `bash mobile/build-android.sh debug`. Record commit, APK checksum, Android version and WebView provider version. Compare packaged public assets with the output of [build-web.mjs](../../../mobile/build-web.mjs). Verify the configured API origin before signing in.
2. Use a test deployment with two Command replicas. Pin one authorized stream to each replica through test routing, record the serving pod for each connection and repeat through the normal gateway. The repository renders a **two-replica** Command Rollout (`k8s/apps/command-service.yaml`), while the [Rust test](../../../command-service/tests/live_delivery.rs) feeds two hubs in memory.
3. A and B share group 42. C lacks access. Keep an unrelated draft open on A's desktop and phone. Repeat the ₹500 → ₹700 → delete sequence as B, then as A. Check balances, activity, focus, draft text, badge, one intended notice per action, silence for A's own actions and no data for C.
4. Starting fresh for each trial, edit or delete revision 7 after B saved 8. Repeat in airplane mode, restart the app and reconnect. Check the original revision header, conflict, draft preservation and unchanged server rows, notice count and outbox effects. Repeat for revision zero, category only, settlement reversal and a temporary ID after create.
5. Deny Android 13+ permission, then disable the notification channel separately. Verify the in-app inbox still works. Grant permission, background the app and tap two distinct alerts in reverse order while running and after cold start. Check Back, screen lock, deleted targets, account switch and logout. Verify that foreground delivery leaves the item unread.
6. Delay an old inbox response, add a hidden invitation beyond row 25 and mark the original visible row after a new arrival. Queue a clear offline, add another notice and reconnect. Only observed items should clear. Force a group lookup timeout and exercise Retry and the explicit personal destination.
7. Switch networks, interrupt Redis and restart a replica in the isolated deployment. Verify replay without duplicate rows. Force-stop and relaunch to check durable recovery. Delivery during force-stop requires separate push work. Record redacted timings and counts only.

Cold navigation, public tunnel latency, baseline comparison, 50-client load, physical storage writes and production alert delivery remain unmeasured. Leave gateway timeouts and tunnel routing unchanged until a controlled comparison is available.
