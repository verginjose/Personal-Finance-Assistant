
# Varavu Web Frontend

Live at [https://verginjose.cloud](https://verginjose.cloud). Zero-dependency Vanilla ES6+ SPA served by Nginx behind Traefik and Cloudflare Tunnel.

## Static asset caching and group list loading

The image build publishes app assets under `/static/<content-version>/`. The
version covers HTML, JS modules, CSS, and bundled images, so dependency changes
also change the entry URLs. The HTTP response for HTML requests revalidates. The opt-in service worker keeps a matching public shell for offline navigation. Versioned assets are cached
for one year with `immutable`; legacy URLs revalidate using ETags. Static text
responses support gzip; API/SSE responses keep compression disabled.

Group names, balances, and actions render before optional member/avatar data.
Member enrichment uses `GET /query/groups/members?groupIds=...` in batches of
20 with at most two batches in flight. The backend accepts at most 50 IDs and
requires accepted membership in every group; member reads share one replica
wait budget. Delayed responses cannot overwrite a later view. Notification
badges use the unread count already included in the inbox response.

## Offline browser preview

Use **Enable offline storage** in the account menu on a private device after
signing in. Set a separate passphrase and visit the views you want to save.
Ledger pages and details, searches, summaries, goals, budgets, subscriptions
and selected analytics reports retain exact previously visited query results.
An offline reload prompts for the passphrase. The app labels saved results
and requires a fresh online identity check after seven days from the last
verification. The vault locks after 15 minutes without input or on sign-out.

The service worker stores only the versioned public app shell. IndexedDB keeps
encrypted snapshots and a passphrase-wrapped vault key. The profile and
current session still use the existing browser identity preferences. The
browser can evict its storage, and third-party UI assets still require a
network when absent from the normal browser cache. After the initial personal ledger download, browsers with Web Locks can
create, edit and delete personal transactions offline. Pending changes appear
in the ledger and sync when the browser reconnects with the vault unlocked.
Single notifications can be marked as read offline. Group edits, receipt
uploads, imports, clear-all and bulk mark-as-read still require a connection. Offline sign-out immediately locks local snapshots.
A failed logout request leaves server revocation unconfirmed.

Disable rollout by removing the account-menu entry and keeping compatible vault
handling for existing users. Preserve IndexedDB when rolling back. Service
workers already installed by users require a compatible replacement worker to
retire their cached shell.

With offline storage unlocked, you can also create goals, record contributions,
and create budgets. A contribution to a goal that was created offline waits
for the server to assign that goal an ID. Pending budgets show their limit
while spending and utilization wait for confirmation.

## Email OTP rollout

The registration and password-recovery UI requires the updated Auth image,
the recovery-email database migration, the Brevo Secret and egress proxy.
See [the deployment runbook](../docs/password-recovery.md). Verify that both
Auth and frontend images were promoted: a successful Android release or
frontend image push alone does not confirm that the backend is deployed.
If a multi-service build fails before promotion, rebuild and promote both
Auth and frontend after correcting the failure. No APK rebuild is needed
for a backend-only build fix.


## Offline spending breakdown

Once the personal ledger download completes, both the Android app and the
unlocked web vault calculate Money in, Money out, the income/spending/net
timeline, and both category breakdowns from their existing local ledger. Date
presets, custom ranges, currencies, and daily/weekly/monthly/yearly buckets
work without a server connection, including previously unused filter
combinations. The named device time zone is applied at each entry's instant
(including DST); refunds reduce spending and transfers remain excluded.
Queued personal edits are reflected in the charts. Before the first complete
download, only exact saved server responses are available; missing figures are
not reported as zero. Group membership and remote rules still require their
own sync. Chart.js 4.4.7 is included in the versioned shell and Android assets
using the same SRI-verified bytes as the prior CDN script (MIT license included).
