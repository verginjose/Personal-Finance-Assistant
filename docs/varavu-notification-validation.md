# PR #230 implementation slice: contextual Android notifications

This change follows #229. PR #230 is the implementation roadmap.
This slice implements the privacy-safe bridge and rendering portion of section 6.
It is not the full readiness implementation.

## Automated validation
From the repository root, with Node 22+:
```sh
cd frontend
npm ci
npm test
cd ..
bash mobile/build-android.sh debug
bash mobile/build-android.sh unsigned
```
Use the existing release signing configuration in mobile/README.md, not a new
key. Check versionCode and certificate before installing an update.
With a test account on a physical Android device, verify OCR success/failure,
group and invitation events, unknown events, lock-screen privacy, permission
denial, duplicate and distinct server IDs, account switching and logout.
Do not clear storage or uninstall a device with pending operations.

## Remaining work
Tests cover the current expense, settlement, invitation and OCR producer
payloads. Physical-device behavior still needs verification. Unmatched events
use a generic activity category. Repeated IDs replace active alerts; this is
not durable deduplication after dismissal. Tap opens the app only; authenticated
inbox/resource routing, explicit preview settings, channel categories and
background push remain open. No changes to browser notification behavior.
The broader restore, reconciliation, offline, OCR lifecycle, operational and
release gates remain tracked in #230.
