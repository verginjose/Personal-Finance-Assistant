# Email OTP password recovery (Brevo)

Varavu supports verified email registration and online password recovery in the shared web and Android UI.
No provider account, DNS record, or credential is created by the application.

## Account flow

New users select **Create account**, enter their email, request a six-digit
code, enter it and complete registration. The server consumes the email-bound
registration code atomically before inserting the account and sets the
recovery email as verified. The code is required even when calling the API
directly. If Brevo is not configured or the migration is missing, public
registration fails closed; existing sign-in continues. New accounts need no
separate enrollment. For an existing account:

1. While signed in, open **Profile → Security → Verify recovery email**.
   Confirm the current password and enter the six-digit code sent to the
   account's registered address. Existing accounts remain unverified until
   this step; sign-in alone is not evidence of inbox ownership.
2. Later, choose **Forgot password?** on the sign-in screen, enter the same
   registered email, verify the code, then enter and confirm the new password.
3. Sign in again. All existing refresh/access sessions are revoked and active
   live streams are notified. Recovery never logs a user in automatically
   or resets/deletes the separate encrypted browser/Android offline vault.
   An unenrolled account still needs the current password or administrator
   assistance; do not set its verification flag manually without proof.

The account email is immutable in the current API. If email changes are
introduced, reset verified recovery enrollment and invalidate outstanding
recovery credentials in the same change.

## Security and capacity

- Cryptographically random, unbiased six-digit OTPs; secret-keyed,
  domain-separated HMACs in Redis (not plaintext); five-minute TTL;
  five wrong attempts consume a challenge.
- A correct reset OTP is atomically exchanged for a 256-bit single-use,
  five-minute reset token, also stored only as a keyed digest. Credentials
  are bound to account ID, email, password hash and purpose. Password changes
  therefore invalidate in-flight grants and OTPs. Locked/disabled accounts
  cannot recover. Redis failure prevents a password update from committing.
- Public request acknowledgement does not reveal account eligibility or
  delivery/cooldown status. Email delivery is asynchronous and bounded; a
  timing floor reduces, but cannot mathematically eliminate, timing inference
  under dependency latency. Global and trusted-edge IP rate limits remain
  enabled under load-test bypass. Account cooldown is 60 seconds with three
  sends per 30-minute window. A conservative 200-message shared 24-hour window
  includes reset notifications. Check Brevo's account quota, especially if
  other applications share the API key. If delivery is unconfirmed, request a
  new code after cooldown. No automatic resend or real-mail integration tests.
- Auth never logs codes, recipient addresses, passwords, or provider replies.
  The fixed-target proxy disables access logs; use provider logs for delivery
  diagnostics without sharing credentials.

## Deploy safely

1. Verify the sender/domain in [Brevo](https://app.brevo.com/) and send a
   harmless real test email to your own inbox outside K3s. Sandbox mode alone
   does not demonstrate delivery. Generate a dedicated API key; never paste it
   into chat, commit it or put it into an image.
2. Back up the PostgreSQL primary and apply [029_recovery_email.sql](../db-init/029_recovery_email.sql)
   to the **actual Varavu database** using the usual administrative migration
   process. Fresh database initialization includes it. Existing database
   volumes do not rerun init scripts. The additive column defaults FALSE.
   Confirm its existence/default and Auth's access before enabling recovery.
3. After the PR's Auth and frontend images are promoted, install the optional
   fixed-target egress proxy (one small nginx container plus existing Istio
   sidecar). It uses the already mirrored nginx image. Do not grant Auth
   arbitrary internet access: its only added route is the proxy Service;
   mTLS and AuthorizationPolicy restrict the proxy to Auth's service account
   and POST /v3/smtp/email, while nginx fixes the external upstream and verifies
   its TLS identity. NetworkPolicy's proxy egress allows public TCP 443;
   ordinary Kubernetes NetworkPolicy does not implement DNS-name filtering.
   Standard Istio injection and working DNS to Brevo are required.

   ```bash
   kubectl kustomize k8s/optional/brevo-egress
   kubectl apply --dry-run=server -k k8s/optional/brevo-egress
   kubectl apply -k k8s/optional/brevo-egress
   kubectl -n pfa rollout status deployment/brevo-egress
   ```

4. Provide an **optional** Secret named `auth-recovery-mail` in namespace
   `pfa`, with keys `BREVO_API_KEY` and `BREVO_SENDER_EMAIL`. Use the existing
   sealed-secret workflow from a protected local shell (do not commit a plain
   Secret). For an immediate local test, read the API key without echo and
   pipe it from stdin rather than placing it in command arguments:

   ```bash
   read -r -p 'Verified sender email: ' sender
   read -r -s -p 'Brevo API key: ' key; echo
   printf '%s' "$key" | kubectl -n pfa create secret generic auth-recovery-mail \
     --from-file=BREVO_API_KEY=/dev/stdin --from-literal=BREVO_SENDER_EMAIL="$sender"
   unset key sender
   ```

   If the Secret already exists, rotate it via the existing sealed-secret
   workflow rather than printing or replacing an unknown live secret.
   Restart the Auth Rollout using the usual Argo Rollouts process and wait for
   healthy replicas. Existing sign-in remains available without the optional Secret;
   public registration and recovery are disabled until both values and migration 029 are present.
   For Compose, set the two variables in the ignored local .env and use
   direct TLS to Brevo (no Kubernetes proxy necessary).
5. Use a disposable account with an inbox you control. Register with the emailed OTP and verify recovery is already enabled in Profile; for an existing account, enroll while signed in. Log out, request the reset OTP, reset the password, verify old sessions
   fail and new sign-in works, then check web and installed Android. Check
   the recovery status from the signed-in profile rather than relying on
   Auth health alone. Verify a real email arrives and no secret/code appears
   in logs. Neither the PR's tests nor a healthy proxy proves live delivery.

Rollback: remove/disable the optional recovery Secret through its owning
workflow and restart Auth. Delete the optional proxy overlay only after
recoveries are disabled. Keep the additive schema and user data intact.
A previously enrolled user will regain recovery when configuration returns.

## Validation

The same OTP, rate-limit and mail budget apply to registration. Registration
codes are purpose-bound and cannot be used for recovery or a different email.
The only unverified-account exception is the existing operator-only Traefik
pod-loopback test listener, restricted to reserved `@example.invalid` fixture
accounts. The marker is stripped on public ingress; there is no public
registration bypass. Existing scheduled probes keep their accounts. For a
fresh database or rotated synthetic seed, first run this local operator setup:

```bash
# Terminal 1, authenticated cluster operator:
kubectl -n pfa port-forward deployment/edge-router 18085:8085 --address 127.0.0.1
# Terminal 2:
python3 k8s/cluster-test/provision-accounts.py
```

The script derives only the two synthetic accounts from the existing seed
without printing credentials. Do not make this listener public.

The auth Rust test suite includes pure crypto checks and a separate
`recovery_http_round_trip` exercising PostgreSQL, Redis, HTTP routes and a
mock Brevo sender. CI starts disposable containers; it never uses a real
provider key. The public cluster probe exercises safe invalid requests,
not actual recovery mail. The same frontend bundle is packaged into Android;
verify on a physical device after the normal release builds.
