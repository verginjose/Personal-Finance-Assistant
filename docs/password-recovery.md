# Email OTP password recovery

In Profile → Security, choose Set recovery email or Change recovery email.
Enter your current password and confirm the six-digit code sent to the new
address within five minutes. Until verification succeeds, the existing
recovery address remains active. Changing the address invalidates pending
reset codes and grants. Your sign-in email stays the same.

For Forgot password, enter your sign-in email. Check the verified recovery
inbox for the code. Accounts verified before migration 031 continue to
receive codes at their sign-in address until they choose another inbox.

## OCI K3s setup

1. Check that migrations 029 and 031 in db-init have been applied to the
   existing database. Auth startup can apply 031 when its role owns
   auth.users. Otherwise the database owner needs to apply it.
2. From a private terminal on the Fedora operator machine, run
   `varavu recovery-setup`. Enter the verified Brevo sender address and
   paste the Brevo API key at the hidden prompt. The command creates
   `pfa/auth-recovery-mail` over SSH with `BREVO_API_KEY` and
   `BREVO_SENDER_EMAIL`. It leaves any existing secret intact.
3. Roll out auth-service with the direct transport and network policy
   before publishing the frontend. Restart auth-service after secret changes.
   The provider URL is fixed to https://api.brevo.com/v3/smtp/email.
   The network policy permits TCP 443 to public IPv4 addresses and cannot
   restrict traffic by hostname.
4. Check Prometheus targets and request GET /api/auth/recovery/status
   while signed in. An enabled response indicates startup configuration.
   Confirm actual delivery with a test account by changing its recovery
   address and requesting a reset using its sign-in email.

## Local integration test

From auth-service, set `PFA_RECOVERY_DATABASE_URL` and
`PFA_RECOVERY_REDIS_URL` to disposable PostgreSQL and Redis instances.
Run `cargo test --lib recovery_http_round_trip -- --ignored`.
The test captures mail with a local mock provider.
