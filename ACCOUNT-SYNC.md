# Remmin account sync and end-to-end encryption

## Status

This is a **local-development implementation** of the own-account E2EE flow. It is not yet a production hosting setup. GitHub Pages can serve the static Remmin files, but it cannot run the Node account API, keep sessions, or provide the required persistent private data directory.

The account server uses only Node.js 18+ built-ins. The browser uses Web Crypto; no account password, encryption passphrase, recovery key, raw DEK, or plaintext note is written to the account database.

## Run locally

1. Start the account API from the repository root:

   ```bash
   node scripts/remmin-account-server.js
   ```

   Defaults: `http://localhost:8788`, data in `./data-accounts`. That directory is ignored by Git. Use a persistent directory outside the repository for real data.

2. Serve the frontend over HTTP, rather than opening `index.html` as `file://`:

   ```bash
   py -3 -m http.server 8080
   ```

   Open `http://localhost:8080`. The default development CORS list includes localhost/127.0.0.1 on ports 3000, 8000, 8080 and 8788. `file://` origins are deliberately not allowed by default. The optional Electron shell currently loads `index.html` as `file://`, so use the HTTP URL above for account login rather than the desktop shell's local file.

3. Click the key/Account button next to Settings. Choose **Create an account**, enter the API address (`http://localhost:8788`), email, a login password of at least 12 characters, and a **different** encryption passphrase of at least 12 characters.

4. Copy or download the recovery key and confirm that you saved it. Only then is the new account unlocked for sync. Existing local notes are uploaded in encrypted form by the normal local-first merge/sync flow. Old GitHub/server copies are not deleted.

The login password authenticates the session. The encryption passphrase is used only in the browser to derive the key-encryption key. Registration creates the account ID and wrapped key in the browser and sends them in one request; the server publishes the account and key together, avoiding a half-configured account after a failed second request. The recovery key is shown once and is not persisted by the app. Losing both the encryption passphrase and recovery key makes the encrypted data unrecoverable.

## What is encrypted

- The complete sync snapshot, including notes, folders, settings, trash and inline media, is split into 3 MiB chunks.
- Every chunk uses AES-256-GCM with a fresh random 96-bit IV. Authentication data binds the exact header, account, key, purpose and chunk index.
- The server stores random generation/chunk UUIDs, ciphertext, a wrapped per-account DEK and KDF parameters. It does not receive plaintext media identifiers or note contents.
- Export uses a versioned `remmin-e2ee-export` JSON envelope. Import authenticates and decrypts every chunk before changing app state.
- The DEK is non-extractable and memory-only. PBKDF2-HMAC-SHA-256 uses 600,000 iterations for new envelopes; accepted parameters are capped to prevent malicious downgrade or excessive work.

Account E2EE is mutually exclusive with legacy GitHub/server sync. A persistent local enabled flag keeps those routes paused even when the account is locked, offline, or its script fails to load. The account session/configuration keys are explicitly excluded from the old localStorage-to-IndexedDB migration so they remain available during startup. Pending legacy jobs are blocked as well. Disable E2EE explicitly in the Account dialog if you intentionally want to return to legacy sync; the button is also available while logged out. A saved server address or surviving cookie never re-enables E2EE by itself during startup.

## Migration and limitations

- Existing local IndexedDB data remains plaintext on the device. Use OS/full-disk encryption and a locked browser profile for local protection.
- Existing plaintext exports, GitHub history and server backups remain plaintext. Enabling E2EE does not erase them.
- The current GitHub Actions email reminders require plaintext notes and are incompatible with account E2EE. They must be redesigned or explicitly disabled; the app does not change that shared workflow automatically.
- Sync upload is chunked. Export/import and the existing JSON merge still have browser memory limits for very large media collections; test your actual files before relying on them.
- Every sync push re-encrypts and uploads the **complete snapshot** into a new generation with fresh IVs and random chunk IDs. Unchanged chunks are not deduplicated, so automatic-sync bandwidth and server disk growth are roughly proportional to `number of pushes × vault size`.
- Old encrypted generations are retained for recovery and are not automatically deleted in v1. Generation reuse and safe garbage collection must be designed before production; do not rely on this version for a large or media-heavy vault.
- Sessions are memory-only: restarting the Node process logs everyone out. Use one process or add a shared, expiring session store before running multiple instances.
- E2EE does not protect against XSS, malicious client code, a compromised unlocked device, traffic/metadata analysis, or a server rolling back to an older valid ciphertext. The existing last-writer-wins merge and clock-skew behavior still applies.
- A production release still needs a CSP/XSS audit, browser testing (Chrome, Firefox, Safari/iOS, Android WebView and Electron), large-file tests, administrative recovery/password-reset flows, and a key-rotation UI.

## Later: a separate production server

Run the same script behind an HTTPS reverse proxy with a persistent volume. Prefer the app and API on the same origin (for example `/api` through the app proxy) or same-site subdomains. Do not rely on third-party cookies across unrelated sites; Safari and Firefox may block them.

Example environment (adjust to your deployment):

```bash
DATA_DIR=/persistent/remmin-accounts
ALLOW_ORIGIN=https://app.example.com
COOKIE_SECURE=1
COOKIE_SAMESITE=Lax
TRUST_PROXY=1
node scripts/remmin-account-server.js
```

`COOKIE_SAMESITE=None` requires `COOKIE_SECURE=1` and is only for a deliberately tested cross-site deployment. The Node server itself speaks HTTP; TLS termination is the reverse proxy's responsibility. `REQUEST_TIMEOUT_MS` defaults to 300000 (5 minutes); browser chunk requests currently have their own 120-second timeout. Keep `DATA_DIR` private, back it up securely, and never commit it.

## Tests

```bash
node --test scripts/remmin-account-server.test.js scripts/e2ee.test.js scripts/account-integration.test.js scripts/import-stream.test.js
node --check app.js
node --check account.js
node --check e2ee.js
node --check import-stream.js
```

The integration test uses the real account client and backend with a test DOM and temporary data directory. It covers registration, recovery, encrypted upload/download, ETag reuse, export/import, wrong-account rejection, logout/login, offline disable/restart and legacy accounts without a key. Browser rendering and the full mobile/Electron matrix still require manual verification.
