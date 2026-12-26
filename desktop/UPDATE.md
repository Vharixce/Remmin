# Windows automatic updates

The packaged Windows app uses `electron-updater` with the public GitHub Releases
feed for `Vharixce/Remmin`.

- Packaged apps check five seconds after startup and then every four hours.
- New versions download automatically. A native dialog offers **Restart now** or
  **Later**; a downloaded update is also eligible to install when the app quits.
- Development mode (`npm start`) does not check for updates.
- Only stable releases are used; drafts and prereleases are not update channels.

## Portable update progress

Portable updates use `portable-updater.js` and `portable-apply.ps1`. Version 2.0.12
launches the helper through `cmd.exe /c start /b` so Windows does not kill it when
Electron quits. A visible progress dialog shows the wait, extraction, installation,
and restart stages. Remmin quits only after that dialog reports ready. Helper
messages are appended to `remmin-crash-log.txt`; a failed update restores and
restarts the previous version when possible.

## Electron runtime pin

Version 2.0.11 pins Electron 45.8.0. Electron 45.8.1 and 45.8.2 can crash the
renderer with `STATUS_BREAKPOINT` during style/layout updates in container-query
and `content-visibility` layouts; see `electron/electron#56405`:
<https://github.com/electron/electron/issues/56405>. Keep 45.8.0 until a stable
Electron release contains the upstream fix, then retest calendar dragging and
other layout-heavy redraws before upgrading.

## Publish a release

1. Increase the version by exactly `0.0.1` in both `package.json` and
   `package-lock.json`.
2. Commit and push the source first. Publish from a clean checkout so the
   `v<version>` release tag points to the same code as the installer.
3. Set `GH_TOKEN` in the terminal to a GitHub token allowed to create releases
   and upload assets in `Vharixce/Remmin`. Never commit the token.
4. Run this from the `desktop` directory:

   ```sh
   npm run publish:win
   ```

`publish:win` builds and publicly uploads the NSIS installer and its update
metadata to the `v<version>` GitHub release. It does not create a draft. The
existing `npm run build:win` command remains a local-only build with
`--publish never`.

Use only `publish:win` for releases. Manually created stable releases can lack
`latest.yml` or point to an older version, breaking the feed for every client.

## First updater-enabled installation

Version 2.0.2 is the first build containing the updater. Install that version
manually once; older installed versions cannot acquire the updater by themselves.
Later published versions can then be downloaded by the app.

The current build is not code-signed. Update metadata contains hashes, but Windows
SmartScreen can still warn about an unsigned installer. A code-signing certificate
is recommended before distributing automatic updates to other users.
