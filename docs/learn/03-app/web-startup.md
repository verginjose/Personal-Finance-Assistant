[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Overview](README.md) / [Next · Android Capacitor](android-capacitor.md)

# What happens when a browser opens Varavu?

When you load Varavu in a web browser, Nginx always serves a fresh copy of `index.html`, runs a tiny synchronous theme script before CSS paints, loads the versioned ECMAScript (ES) module graph from `/static/<hash>/`, restores the in-memory access token via an `HttpOnly` refresh cookie, and mounts the Single-Page Application (SPA) shell and live Server-Sent Events (SSE) stream.

In Varavu's architecture, this web shell is the entry point for both desktop and mobile browsers—and the exact same `frontend/` source tree is packaged into the Android app. Understanding the startup sequence explains why there is no flash of the wrong theme, why cached JavaScript never mixes two builds, and why refreshing a tab does not lose your login even though no token is stored in `localStorage`.

```mermaid
sequenceDiagram
  participant B as Browser
  participant SW as Service Worker
  participant N as Nginx
  participant App as "app.js + api.js"
  participant Auth as "auth-service"
  participant Cmd as "command-service"
  B->>N: "GET /dashboard (or cached navigation fallback)"
  N-->>B: "index.html (Cache-Control: no-store)"
  B->>B: "Run theme-init.js synchronously (sets data-theme)"
  B->>SW: "Load /static/<hash>/js/app.js + CSS + assets"
  SW-->>B: "Serve from varavu-shell-<hash> or fetch from Nginx"
  App->>Auth: "POST /api/auth/refresh (HttpOnly pfa_refresh cookie)"
  Auth-->>App: "In-memory JWT access token + rotated cookie"
  App->>App: "renderShell() + renderView()"
  App->>Auth: "POST /api/auth/stream-ticket"
  Auth-->>App: "120s single-purpose stream ticket"
  App->>Cmd: "GET /api/command/notifications/stream?ticket=..."
```

The diagram shows the browser cold-start sequence from initial navigation to live synchronization. Nginx prevents stale HTML, `theme-init.js` paints the right palette before stylesheets render, and `app.js` waits for `ensureSession()` and vault status checks before rendering the authenticated shell.

## 1. Build-time asset versioning and Nginx caching

The frontend has no bundler at runtime—it ships native ES modules—so mixing a new `index.html` with an older JS file would break imports. At Docker image build time, [build-assets.sh](../../../frontend/build-assets.sh) solves this by hashing every file in `js/`, `css/`, `assets/`, `index.html`, `service-worker.js`, and `manifest.webmanifest` into a 20-character SHA-256 `version` directory (`/static/<version>/`):

- It copies `js/`, `css/`, and `assets/` under `/static/<version>/` and rewrites `index.html` to point at `/static/<version>/...` while injecting `<meta name="varavu-build" content="<version>">`.
- It prepends `SHELL_VERSION` and `SHELL_FILES` to [service-worker.js](../../../frontend/service-worker.js) so the Service Worker precaches the exact file list referenced by that build.
- In [nginx.conf](../../../frontend/nginx.conf), `/index.html` and `/service-worker.js` are served with `Cache-Control: no-store, no-cache, must-revalidate`, while `/static/` is served with `Cache-Control: public, max-age=31536000, immutable`. Unknown SPA paths fall back to `/index.html` via `try_files $uri $uri/ /index.html`.
- Nginx also sets strict security headers—including Content Security Policy (`Content-Security-Policy`, blocking inline scripts), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Permissions-Policy`.

## 2. First paint and static shell in `index.html`

[index.html](../../../frontend/index.html) intentionally stays minimal:

1. It loads [theme-init.js](../../../frontend/js/theme-init.js) synchronously in `<head>` before any stylesheet. That script reads `localStorage.getItem('pfa_theme')` (`light`, `dark`, or `system`), resolves `prefers-color-scheme`, sets `document.documentElement.dataset.theme`, and updates `<meta name="theme-color">` so dark mode never flashes white.
2. Third-party UI libraries (`Chart.js`, `Cropper.js`, `Flatpickr`, and `Tom Select`) are loaded with `defer` and pinned Subresource Integrity (`integrity="sha384-..."`) hashes so they do not block parsing and cannot be tampered with on the Content Delivery Network (CDN).
3. The body contains only `<div id="app"></div>` and `<script type="module" src="js/app.js?v=...">`.

## 3. Service Worker isolation

[service-worker.js](../../../frontend/service-worker.js) is only registered when a user opts into encrypted web offline storage (`prepareWebOfflineShell()` in [api.js](../../../frontend/js/utils/api.js)):

- **Install**: Fetches `/index.html` with `cache: 'reload'` and verifies that its `<meta name="varavu-build">` tag matches `SHELL_VERSION`. If a deployment is mid-rollout and the HTML does not match the worker, installation aborts cleanly instead of caching a split build.
- **Activate**: Deletes older `varavu-shell-*` caches and calls `self.clients.claim()`.
- **Fetch**: Explicitly ignores every non-`GET` request, every cross-origin request, and every `/api` or `/api/` path (`if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;`). Financial API responses are never placed in unencrypted CacheStorage. Versioned `/static/<version>/` requests are cache-first; navigation requests are network-first with fallback to cached `/index.html` on network error or `5xx`.

## 4. `DOMContentLoaded`: session restore, vault check, and SPA routing

When [app.js](../../../frontend/js/app.js) evaluates:

1. Top-level module initialization calls `initLiveSync()` ([live-sync.js](../../../frontend/js/utils/live-sync.js)) and `initNotificationCenter({ navigate: navigateTo })` ([notifications-center.js](../../../frontend/js/utils/notifications-center.js)), wiring event listeners before the first render.
2. On `DOMContentLoaded`, a browser tab runs `await Promise.all([ensureSession(), refreshWebVaultStatus()])` before calling `renderShell()`:
   - `Auth.getToken()` starts as `null` after every reload because the JWT access token lives only in module memory in [api.js](../../../frontend/js/utils/api.js).
   - If `localStorage` has `pfa_session = "1"` (a non-secret hint) and no local sign-out flag (`pfa_logout_pending`) is set, `ensureSession()` sends `POST /api/auth/refresh` with `credentials: 'same-origin'`. The browser automatically attaches the `HttpOnly` `pfa_refresh` cookie, and `api.js` stores the fresh access token in memory and schedules a proactive refresh 5 minutes before expiry.
   - If an encrypted browser vault is configured and the browser is offline (no access token yet, vault locked), `renderShell()` displays the offline passphrase unlock screen instead of the login form.
3. Once authenticated (or unlocked offline), `renderShell()` renders the sidebar, bottom mobile bar, sync status pill, and notification bell, connects `SseManager.connect()`, resolves the current path against `VIEW_BY_PATH` (`/dashboard`, `/split`, `/transactions`, `/bill-scanner`, `/analytics`, `/subscriptions`, `/goals`, `/profile`), renders the active view, refreshes notifications, and kicks off `GET /api/auth/me` followed by background offline prefetch (`downloadOfflineData`).

## 5. Client-side caches, totals, and live invalidation

To avoid redundant network chatter across views, the frontend layers three short-lived, generation-guarded caches in memory:

- **In-flight GET deduplication and private read cache** ([api.js](../../../frontend/js/utils/api.js)): Concurrent identical `GET` requests share one promise (`inflightGets`). A tiny `privateReadCache` keeps `/query/groups` for 60 s and `/query/groups/{id}/members` and `/auth/me` for 300 s, invalidated on any mutation or live change by bumping `readCacheGeneration`.
- **Unified Earned / Spent / Net totals** ([totals.js](../../../frontend/js/utils/totals.js)): Dashboard, Analytics, and Insights all call `getTotals()`, which caches `/query/summary` responses for 60 s keyed by user, currency, timezone offset, and date range, clearing on `mobile-ledger-change`, `varavu-live-update`, and `auth-change`.
- **Live sync batching** ([live-sync.js](../../../frontend/js/utils/live-sync.js)): Incoming SSE `change` frames are coalesced over a 180 ms window (`BATCH_MS`), invalidate matching read cache prefixes, mark affected views dirty, and dispatch `varavu-live-update` so the active screen re-renders without a full page reload.
