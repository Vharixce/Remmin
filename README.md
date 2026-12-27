# Remmin

Remmin is a local-first notes, calendar, and drawing app. It works in a browser, as a Windows desktop app, and as an Android app. Your data stays on your device unless you choose to sync it.

## Download Remmin for Windows

The easiest option is the **portable version**. It does not need an installer or administrator rights.

1. Open **[the latest Remmin release](https://github.com/Vharixce/Remmin/releases/latest)**.
2. Scroll down to **Assets**. If the files are hidden, click **Assets** to expand the list.
3. Download the file that starts with **`Remmin-portable-`** and ends with **`.zip`**. The version number in the name changes with each release.
4. Open your Downloads folder. Right-click the ZIP file and select **Extract All...**.
5. Extract it to a folder you can write to, such as `Documents\Remmin`.
6. Open the extracted folder and double-click **`Remmin.exe`**.

Keep all the extracted files together. Do not move only `Remmin.exe` to another location.

### Which file should I choose?

| File | What it is |
| --- | --- |
| `Remmin-portable-...zip` | **Recommended:** download, extract, and run. No installation needed. |
| `Remmin-Setup-...exe` | Optional installer with Desktop and Start Menu shortcuts. |

## Download Remmin for Android

1. Open **[the latest Remmin release](https://github.com/Vharixce/Remmin/releases/latest)** on your Android phone.
2. Scroll down to **Assets** and download the file that starts with **`Remmin-`** and ends with **`.apk`** (for example `Remmin-2.1.8.apk`).
3. Open the downloaded file. Android asks whether you trust installs from this source — allow it for your browser or file manager, and confirm the install.
4. Open Remmin from your app drawer. Requires Android 8.0 or newer.

### Android updates

Remmin for Android checks GitHub for updates when it starts and every four hours. When a new version is available, a small message appears next to the logo with an **Update and restart** button:

- Most updates are **web updates**: the new version downloads inside the app and applies on restart. No new APK to install.
- Sometimes a release only has a full APK. The button then opens the download, and Android asks one confirmation tap to install it over the existing app. Your notes stay on the device.

You can also watch the releases with an app like [Obtainium](https://github.com/ImranR98/Obtainium), which downloads and installs new APKs from this GitHub repo automatically.

## Updates

Remmin checks GitHub for updates when it starts and every four hours. When a new version is available, click **Update and restart**. Remmin will download the update, restart, and open the new version.

To check manually, open **Settings > Preferences** and click **Check for updates**.

Your notes and settings are stored in `%APPDATA%\remmin-desktop`, separately from the program folder. Updating Remmin does not delete them.

## Run in a browser

The web app needs no build step. Open `index.html` in a modern browser to run it directly.
