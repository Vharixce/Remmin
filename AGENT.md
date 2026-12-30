# AGENT.md

## Project: Remmin

Remmin is a local-first notes, calendar and drawing web app. All data is stored in the
browser (IndexedDB), no server or account required. GitHub / a server can keep a synced copy.
Plain HTML/CSS/JS — no build step, no npm. Open `index.html` to run.

### Key files
- `app.js` — the entire application logic (~26k lines)
- `grid3d.js` — optional Three.js 3D Grid; loads on first use and pauses when hidden. Its pixel
  ratio is capped at 1.5× and the drawing buffer is not retained between frames; PNG export
  renders immediately before reading the canvas
- `import-stream.js` — chunked JSON reader for large plain backup imports; validates first,
  then imports notes and media item by item (used above 64 MiB)
- `index.html` — markup and settings UI; also the inline boot splash (`#boot-splash`: dark grey
  screen with a hexagon spinner, no external files needed), used in the browser and as the
  desktop fallback. app.js removes it once the app is drawn; an inline timer offers a Reload
  button when the boot takes over 20 s
- `desktop/main.js` — Electron shell. The normal resizable main window stays hidden while a small
  frameless, click-through transparent `desktop/loader.html` shows only the hexagon animation.
  The renderer's `remmin-boot-done` IPC (via `desktop/preload.js`) closes the loader and shows the
  main window; errors and a 25 s timeout use the dark fallback instead. One auto-retry on
  `did-fail-load` then a dark error page (Try again via `remmin-retry-load`), and one auto-reload
  on `render-process-gone` (renderer crash). A single-instance lock focuses the existing window
  on a second launch instead of duplicating alarms, sync, shortcuts and Chromium memory use.
  System tray: a tray icon (from `remmin_logo_and_icon.png`) with a Show/Quit menu is created on startup.
  Clicking the window's X button hides to the tray instead of quitting (default on; the
  `closeToTray` pref in Settings → Preferences, synced via `remmin-set-close-to-tray` IPC).
  Settings → Preferences also has **Start Remmin automatically when Windows starts** (default
  off; the `openAtLogin` pref, synced via `remmin-set-open-at-login` IPC →
  `app.setLoginItemSettings`; packaged builds only, so a dev run never adds electron.exe to
  startup).
  Real quit paths (tray Quit, Ctrl+Shift+Q, updater, `before-quit`) set `isQuitting` first so the
  close interception does not block them. Kiosk mode skips the tray entirely.
  Crash diagnostics: every renderer/GPU crash, load failure and frozen page is appended to
  `remmin-crash-log.txt` in the app data folder (`app.getPath('userData')`). Safe mode: after
  ≥2 normal-mode crashes of the current version within 24 h the next start calls
  `app.disableHardwareAcceleration()` (software rendering, avoids GPU-driven white screens).
  Crashes from older versions, crashes older than 24 h, and crashes while already in safe mode
  stop counting. Force it with `--safe-mode` or `REMMIN_SAFE_MODE=1`
- `.github/workflows/release.yml` — GitHub Actions: on every push to `main`, if the version in
  `desktop/package.json` has no GitHub release yet, build the NSIS setup and the portable zip
  (windows-latest runner, `npm ci`, `electron-builder --win nsis dir`, `make-portable.ps1`) and
  publish both with `gh release create` (automatic `GITHUB_TOKEN`, no secrets). A second `android`
  job (`needs: release`, ubuntu-latest, node 24, temurin 21) then runs `android/sync-web.js` +
  `npx cap sync android`, zips `android/web/` as `Remmin-web-<version>.zip`, builds the signed
  APK with `gradlew assembleRelease -PremminVersion=<version>` and uploads both to the same
  release with `gh release upload`. It needs four repo secrets: `REMMIN_KEYSTORE` (base64 of the
  .p12), `REMMIN_KEYSTORE_PASSWORD`, `REMMIN_KEY_ALIAS`, `REMMIN_KEY_PASSWORD`; without them the
  job fails with a clear message. All four are configured on the repo since 2026-12-27
  (added via the API with the user's stored git credential, with permission) — do NOT ask the
  user to add them again. The first signed APK (Remmin-2.2.0.apk) is verified: its v2
  certificate matches the local keystore exactly. Pushes without a version bump only run the quick existence
  check, no build. Settings → Preferences has a **Check for updates** button
  (`remmin-check-updates` IPC via `desktop/preload.js`), hidden in the browser where no updater
  exists.
- `android/` — the Capacitor Android shell (APK). Layout: `android/` is the Capacitor root
  (`package.json` pins @capacitor/core|cli|android 9.2.1 + @capgo/capacitor-updater 9.1.9,
  `capacitor.config.json` appId `app.remmin.android`, webDir `web`, plugin config
  `autoUpdate: false` + `statsUrl: ""` = plugin auto mode off, no Capgo cloud; the JS bridge controls updates), `android/android/`
  is the generated native Gradle project (commit it; minSdk 26, compileSdk/targetSdk 37 (the API 37 platform ships as platforms;android-37.0/.1/.2 — minor versions; androidx.core 1.19.1 requires minCompileSdk 37, verified in its AAR metadata),
  AGP 9.4.1, Gradle 9.8.2), `android/web/` is the generated staging dir (gitignored, rebuilt by
  `sync-web.js`), `android/node_modules/` is gitignored (CI uses `npm ci` with the committed
  `package-lock.json`). `android/sync-web.js` stages the web files (same list as the desktop
  build) into `android/web/`, adds `android-updater.js` + a generated `version.js`
  (`window.REMMIN_VERSION` from `desktop/package.json`, `REMMIN_VERSION_CODE` =
  major*10000+minor*100+patch, monotonic across the odometer rollover, and
  `REMMIN_NATIVE_MIN` from `android/native-min-version.txt`) and injects their script
  tags into the STAGED index.html only. `android/android-updater.js` is the in-APK update
  bridge: no-op outside Capacitor; checks the public GitHub releases API (startup, throttled
  foreground/network checks + every 4 h) and exposes `window.remminAndroid` with the same shape
  as the desktop's `window.remminDesktop` (app.js picks whichever bridge exists). app.js calls
  `notifyAppReady()` at its entry point, before storage or network initialization; the updater waits
  for that signal before its first check, and a script parse failure prevents it, so a broken bundle
  rolls back. A newer
  `Remmin-web-*.zip` downloads automatically through `download({url, version, checksum})` and
  `next({id})`, then activates on background/restart; the manual button uses `set({id})` for an
  immediate reload. Native-only releases offer the APK download in the system browser. CI also
  publishes `android-native-min` in the release notes: when that minimum is newer than the
  installed APK, the updater offers the full APK instead of the web bundle. The native
  `RemminWidget*` classes provide the resizable 3×2–4×6 agenda widget; app.js projects scheduled,
  non-private occurrences into its persistent snapshot and consumes refresh/new/open actions.
  Bump `android/native-min-version.txt` for every Java, manifest or native-resource change; leave
  it unchanged for web-only releases. Requires **node >= 24** locally (Capacitor CLI 9);
  on this machine use the portable node at `C:\tmp\node24\node-v24.24.0-win-x64`.
  Signing: `android/android/app/build.gradle` reads `REMMIN_KEYSTORE_PATH/PASSWORD`,
  `REMMIN_KEY_ALIAS`, `REMMIN_KEY_PASSWORD` from the environment (PKCS12 keystore, alias
  `remmin`) and takes the version from `-PremminVersion` (versionCode = same monotonic formula).
  The release keystore lives OUTSIDE the repo at `C:\Users\alexa\Documents\Remmin\remmin-release.p12`
  (generated with Python `cryptography` because this machine has no keytool; instructions and
  passwords in `ANDROID-SECRETS.txt` next to it). **Never lose this keystore: every future APK
  must be signed with the same key or Android refuses the update install.** Launcher icons and
  splash screens in `android/android/app/src/main/res/` are generated from the 256px frame of
  `desktop/build/remmin-icon.ico`. The manifest declares RECORD_AUDIO + MODIFY_AUDIO_SETTINGS;
  Capacitor's WebChromeClient asks the runtime mic permission itself the first time Dictate
  uses getUserMedia (trusted origins only).
- Update modes (`desktop/main.js` → `startUpdates()`): both modes report a new version to the
  renderer, which shows a small message directly under the sidebar logo (top left) with a
  **Download and restart** button and an X (dismisses until the next start) — no popup dialogs.
  Installed (NSIS) uses electron-updater (`desktop/updater.js`, `autoDownload = false`): the
  button downloads with taskbar progress and then `quitAndInstall`. Portable — a plain folder
  with `PORTABLE.txt` next to `Remmin.exe` — uses `desktop/portable-updater.js`: checks the
  public GitHub releases API (startup + every 4 h + the button), and the button downloads
  `Remmin-portable-<version>.zip`, after which a detached PowerShell helper waits for exit,
  swaps the app folder (rollback on failure) and relaunches. Notes stay in
  `%APPDATA%\remmin-desktop`, shared between installed and portable. Build portable locally
  with `npm run build:portable` (`electron-builder --win dir` + `desktop/make-portable.ps1`,
  which adds the marker and zips `dist/win-unpacked`)
- `style.css` — all styling
- `i18n.js` — translations (8 languages)
- `vendor/tinyld/` — vendored tinyld 1.3.4 language detector (MIT, classic script exposing
  `window.tinyld`; converted from the ESM browser bundle). Used by `textLang()` in app.js
  to pick the voice language of longer read-aloud text; falls back to the site language
- `vendor/eld/` — eld 2.1.1 language detector (Apache-2.0), only the n-grams of en/nl/de/fr/es,
  as a classic script exposing `window.eldTitles`. Built by `scripts/build-eld-titles.mjs`.
  Used by `shortTextLang()` in app.js for texts of 2–12 words (note titles, alarm speech):
  tinyld cannot tell the language of such short texts. One-word titles keep the site language
- `lang/` — language files

### Settings sync (remmin.json)
- All user settings travel in the `settings` field of every sync snapshot (GitHub, own server,
  account E2EE, .json export): `SYNC_SETTINGS` in app.js (near `savePrefs`) lists them —
  preferences from `state.prefs` (sidebar side, tray/startup, background lines, vibration,
  calendar day hours, snapping, …), theme / language / highlight colour / grid line width
  (local storage), read-aloud voice/rate/volume, email address, alarm sounds, and the secrets:
  the AI config (`remmin.dictate.v1`, OpenAI + Mistral keys; NOT its per-device `wake` flag) and
  the KLIPY key. Secrets are written as `"b64:…"` (base64 of the JSON) — obfuscation only, the
  protection is the private repo / own server / E2EE.
- Format: `settings.items[name] = { v, at }`; per setting the newest `at` wins
  (`mergeSettings`), equal dates → the remote one. Dates live in `remmin.settingsMeta.v1`
  (`{ name: { s: hash, at } }`); `refreshSettingsMeta()` dates every change (only after
  `syncReady`). On first sight a value that was already set gets an old date (2000-01-01, or the
  old `settingsAt` for the legacy fields), a default gets none — so a fresh device with only the
  GitHub token never overwrites another device's keys. The old flat fields (holidays, clocks,
  broadcast, imgSize, collageColors, email, alarmSound, alarmSounds, `at`) are still written for
  older clients, and a remote without `items` is read through them.
- Not synced (per device): the GitHub/server/account connection itself, window/sidebar sizes,
  open tabs, active view, expanded folders, recording/camera sources, the wake watcher, and the
  calendar's "Scale to fit" toggle (`calendarScaleToFit` — deliberately left out of `SYNC_SETTINGS`)
- New synced setting: add it to `SYNC_SETTINGS` (with `valid`, and `def` if it has a default);
  a change is picked up via `savePrefs()`, `RemminStore.set/remove` of its `storeKey`, or an
  explicit `settingsTouched()` call (local-storage settings).

### AI / TTS / STT architecture
- **STT (speech-to-text)**: OpenAI (`gpt-4o-mini-transcribe`, `whisper-1`) and
  Mistral Voxtral (`voxtral-mini-latest`). Configured in AI settings (Dictate tab).
- **TTS (text-to-speech)**: the settings (AI settings → section 2) choose the voice for dictate
  answers and alarms explicitly: `ai` = OpenAI TTS API (`gpt-4o-mini-tts`, `tts-1`; uses the saved
  OpenAI key), `mistral` = Mistral TTS API (Voxtral `voxtral-mini-tts-3-1`, `POST /v1/audio/speech`;
  answers JSON with base64 `audio_data`, decoded by `mistralTtsBlob()` in app.js; preset
  `voice_id`s auto-picked per text language (`MISTRAL_VOICES`), picker in AI settings;
  uses the saved Mistral key), or `off`. The read-aloud bar (🔊) has its own picker with the two
  AI voices. The browser speechSynthesis voice is no longer a choice anywhere: it is only the
  automatic fallback when no API key is configured or a request fails (in the bar it shows as a
  disabled "Browser voice (fallback)" option while active). Legacy configs are migrated in
  `dictateCfg()` via a `v: 2` flag (old single "AI voice" + Mistral provider → `mistral`).
- Settings dropdowns (`.dictate-select`) use `appearance: base-select` (Chromium 135+): the popup
  is styled with the app's panel colours and the same 8 px `var(--border)` scrollbar as the rest
  of the app; other browsers keep the native popup and ignore those rules.
- **Dictate**: voice commands → STT → chat model → JSON actions. Providers: OpenAI / Mistral.
  Actions: `plan` (calendar note), `note` (Explorer note; the AI writes the content when asked),
  `agenda` (what is planned), `find` (search notes by title/content; a second AI call tells what
  is inside), `open`, `edit` (new title and/or text appended at the end) and `delete` (to trash,
  with Undo). The app matches the `query` of `find`/`open`/`edit`/`delete` against the notes
  itself (note titles are never put in the prompt); `open`/`edit`/`delete` only act on one clear
  title match — with several matches the user picks a candidate in the result list
  (`dict.pending`). Private notes are never read to the AI (hidden like in the agenda data).
- **Hands-free Dictate (wake phrase + conversation)**: optional (AI settings → Dictate →
  "Always listen for the wake phrase", default off; saved as `wake` in the Dictate config).
  The wake phrase is watched with the browser's built-in speech recognition
  (`webkitSpeechRecognition`, continuous + interim results; Chrome/Edge/Electron only — the
  settings show a warning otherwise): "Hey Remmin" / "Start Remmin" / "Start dictate" (+
  "dictee") starts a session, "Stop Remmin" / "Stop dictate" ends it; said while only
  watching, a stop phrase mutes the watcher for the session. The watcher (`updateWakeWatch` /
  `startWakeRec` in app.js) is suspended while recording, thinking or speaking, so it never
  hears itself; it restarts on `onend` with backoff and mutes after 5 failures or a permission
  error. A hands-free session (`dict.handsfree`) auto-stops a turn after 1.5 s of silence
  (`dictWatchdog` + the analyser peak) and ends after 30 s without speech; after each answer it
  waits for the spoken answer to finish (`dictSpeech.waiters`) and listens again. The stop
  phrase is also detected in the transcribed turn itself (≤5 words). Conversation:
  `dict.history` (last 8 turns) is added to the `dictateInterpret`/`dictateAnswer` prompts; a
  pending "which one?" keeps its candidates (`dict.pending.ids`/`.titles`), is offered to the
  AI as context, and short order-word answers ("the top one", "de bovenste", "number two", …
  en/nl/de/fr/es) resolve it app-side via `dictateOrdinalPick` → `resolvePending` (shared with
  the click pick). `desktop/main.js` sets `backgroundThrottling: false` so timers and audio
  keep running while the window is hidden to the tray.
- The old local Piper runtime and voice picker are removed. On startup, app.js deletes only the
  legacy Piper preference and OPFS voice models; notes and other settings are not touched.

### UI language rule (IMPORTANT)
- **All UI text in `index.html` and `app.js` must be in English.** The site has an
  i18n system (`i18n.js`, 8 languages) that translates UI text based on the user's
  language preference. Never hardcode Dutch (or any other language) in the UI —
  the conversation language is irrelevant to the code language.
- New UI strings go in English; translations are handled via the i18n system.

### No notes in the code (IMPORTANT — standing user instruction)
- **The agent must never write notes in the code.** No comments that are notes or memos:
  no TODO/FIXME/NOTE reminders, no change history ("added in 2.4.x", "removed", "moved here"),
  no comments explaining what was changed, why a decision was made, or what a future agent
  should do, and nothing addressed to the user.
- Code must be self-explanatory through naming and structure. If something needs explaining,
  put it in the commit message or in the reply to the user — never in the code.
- When changing code, add no new comments; leave existing comments that describe current
  behavior untouched.

### Icon rule (IMPORTANT — standing user instruction)
- **Never leave a plain system emoji as a UI icon.** The site has its own icon system:
  the code keeps normal emoji characters (📋, 🔒, 🧲, …), but the custom colour font
  `emoji/remmin-emoji.woff2` — built from the drawings in `emoji/svg/` — draws them in
  the site's own style and theme colour (`@font-face 'Remmin Emoji'` in `style.css`).
  Theme colours are embedded as numbered CPAL palettes by `scripts/build-emoji-font.py`; keep
  the `base-palette` indices in `style.css` in sync. Do not reintroduce `override-colors`:
  Electron 45.8.0 can crash while freeing DirectWrite palette overrides.
- **New or changed icon:** draw/edit its 24×24 SVG in `emoji/svg/`, named
  `<unicode-hex>-<name>.svg` (colours: `#8b7ff5` lines, `#c9c2ff` light details,
  `#3a3178` filling — copy an existing file as the example), then run
  `py -3 scripts/build-emoji-font.py` (needs `pip install fonttools brotli picosvg skia-pathops`)
  and add the code it prints to `unicode-range` in `style.css`.
- An icon whose codepoint is NOT in the font's `unicode-range` renders as a plain system
  emoji — that is exactly the bug to avoid (this was wrong with the 🧲 snapping icon:
  no `1f9f2-magnet.svg` existed). Inline SVG icons (like the topbar folder) are only
  for special cases, not for toolbar icons.

### Transcribe (meeting recording)
- Records in 2-minute pieces, transcribes per speaker (diarization).
- OpenAI: `gpt-4o-transcribe-diarize` with voice references.
- Mistral: Voxtral with diarize (speakers numbered per piece).
- "Copy speech only" button copies text without timestamps/speaker labels.

## Versie bij elke update (IMPORTANT — standing user instruction)

- **Verhoog bij elke update het versienummer met exact 0.0.1** in zowel
  `desktop/package.json` als `desktop/package-lock.json`.
- **De laatste twee getallen (minor en patch) zijn elk maximaal 9** — het telt als een
  kilometerteller: staat de patch op 9, dan is de volgende versie minor + 1 met patch 0
  (bijvoorbeeld 2.0.9 → 2.1.0); staat ook de minor op 9, dan major + 1 met minor en patch 0
  (2.9.9 → 3.0.0). Reeks: 2.0.8 → 2.0.9 → 2.1.0 → 2.1.1 → … → 2.1.9 → 2.2.0 → … → 2.9.9 → 3.0.0.
  Een patch die al boven 9 staat (bijv. 2.0.19) rolt bij de volgende update eveneens om (→ 2.1.0).
- Doe dit vóór het bouwen van de Windows-installer en vóór het committen van de update.

## Broadcast bij elke update (IMPORTANT — standing user instruction)

- **Vast formaat van de broadcast-tekst**: die begint altijd met `Broadcast: Update X.X.X: `,
  waarin X.X.X het versienummer van de nieuwste release is, gevolgd door de laatst gewijzigde
  functies (de `XXX` wordt vervangen door de nieuwste patch-regel). Voorbeeld:
  `Broadcast: Update 2.2.12: XXX`.
- **Werk bij elke update ook de broadcast-tekst bij**, zodat die altijd de patch notes van de
  nieuwste versie laat zien:
  - voeg bovenaan `PATCH_HISTORY` in `app.js` een nieuwe eerste regel toe met de belangrijkste
    wijzigingen van deze update (nieuwste eerst: `PATCH_NOTE = PATCH_HISTORY[0]` wordt via `XXX`
    in de broadcast getoond; klikken op de broadcast toont de hele geschiedenis);
  - werk het versienummer in `DEFAULT_BROADCAST` in `app.js` en in de placeholder van
    `broadcastInput` in `index.html` bij;
  - voeg de vertaling van de nieuwe regel toe aan alle bestanden in `lang/`.

## Summary language (standing user instruction)

- The conversation itself may be in Dutch, but **the summary at the end of every task
  must always be written in English**. The user has the replies read aloud by TTS
  (text-to-speech), and TTS pronounces English much better than Dutch.

## Na elke taak: committen én pushen

Na elke afgeronde taak:
1. **Commit** met een duidelijke Engelstalige message (zie formaat hieronder)
2. **Push direct daarna** met `git push origin main` — niet alleen lokaal committen.
   De gebruiker wil dat alles altijd gesynchroniseerd is met GitHub.

### Commit-tekst formaat

- **in het Engels**, ook als het gesprek in het Nederlands is;
- een eerste regel van maximaal ~60 tekens: wat er veranderd is;
- daarna een lege regel en **maximaal 3–4 korte punten** (één regel per punt) met de belangrijkste wijzigingen;
- suffix met:
  ```
  Generated by Mistral Vibe.
  Co-Authored-By: Mistral Vibe <vibe@mistral.ai>
  ```
