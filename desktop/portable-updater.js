'use strict';

/* Portable self-updater: Remmin running from a plain folder (PORTABLE.txt next to the exe,
 * no installer) checks the GitHub releases of this public repository for a newer
 * Remmin-portable-<version>.zip. It reports a new version to the renderer (the small update
 * message next to the logo); after the user chooses Download and restart there, it downloads
 * the zip and applies it through a detached PowerShell helper: the helper shows a progress
 * window, waits for Remmin to exit, swaps the app folder with the new one (with rollback on
 * failure) and starts Remmin again. Notes and settings live in AppData
 * (%APPDATA%\remmin-desktop), not in the app folder, so an update never touches them.
 * The repository is public: no token is needed. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const REPO = 'Vharixce/Remmin';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const HELPER_SOURCE = path.join(__dirname, 'portable-apply.ps1');

// strictly newer semantic version (x.y.z); never offers a downgrade
function newer(a, b) {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
    return false;
}

// The helper must survive Remmin quitting (a direct detached child does not always do),
// and it must not open ANY console window. cmd start / powershell -WindowStyle Hidden still
// shows a window on machines where Windows Terminal is the default console host (Terminal
// ignores both). wscript.exe is a GUI app: it allocates no console, and WScript.Shell.Run
// with window style 0 keeps the PowerShell window hidden there too. Verified on a Windows
// Terminal machine: no window appears, the env vars arrive, and the helper survives the
// parent exiting. The script path travels as a VBS argument, so spaces need no escaping.
const vbsPathFor = (scriptPath) => scriptPath.replace(/\.ps1$/i, '') + '.vbs';
function buildHelperCommand({ scriptPath, zipPath, appDir, exeName, logPath, readyPath, parentPid, env = process.env }) {
    const vbsPath = vbsPathFor(scriptPath);
    fs.writeFileSync(vbsPath,
        'CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & WScript.Arguments(0) & """", 0, False\r\n');
    return {
        vbsPath,
        command: 'wscript.exe',
        args: ['//nologo', '//B', vbsPath, scriptPath],
        options: {
            stdio: 'ignore',
            detached: true,
            windowsHide: true,
            cwd: path.dirname(scriptPath),
            env: {
                ...env,
                REMMIN_UPDATE_ZIP: zipPath,
                REMMIN_UPDATE_APPDIR: appDir,
                REMMIN_UPDATE_EXE: exeName,
                REMMIN_UPDATE_LOG: logPath,
                REMMIN_UPDATE_READY: readyPath,
                REMMIN_UPDATE_PARENT_PID: String(parentPid),
                REMMIN_UPDATE_VBS: vbsPath
            }
        }
    };
}

async function waitForFile(filePath, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return fs.existsSync(filePath);
}

function installPortableUpdater({ getWindow = () => null, logger = console, quit, appDir, exeName, version,
    onUpdate = null,        // ({ version }) → show the small update message next to the logo
    onDownloadError = null, // (error) → the Download and restart button failed
    helperLogPath = path.join(os.tmpdir(), 'remmin-portable-update.log'),
    checkIntervalMs = CHECK_INTERVAL_MS, startupDelayMs = STARTUP_DELAY_MS }) {
    if (!quit || !appDir || !exeName || !version) throw new Error('portable updater needs quit, appDir, exeName and version');
    const log = (m) => { if (logger && logger.warn) logger.warn(`portable-update: ${m}`); };

    let disposed = false, checking = false, busy = false, notified = null;
    let pending = null; // the newest version a check has found, with its zip asset (if published yet)
    let startupTimer = null, intervalTimer = null;

    const showDownloadProgress = (value) => {
        const w = getWindow();
        if (w && (typeof w.isDestroyed !== 'function' || !w.isDestroyed()) && typeof w.setProgressBar === 'function') {
            w.setProgressBar(value);
        }
    };

    async function fetchLatest() {
        const res = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Remmin-Desktop' } });
        if (!res.ok) throw new Error(`GitHub releases API answered ${res.status}`);
        const data = await res.json();
        const latest = String((data && data.tag_name) || '').replace(/^v/, '');
        const asset = ((data && data.assets) || []).find((a) => /^Remmin-portable-.*\.zip$/i.test((a && a.name) || ''));
        return { version: latest, asset: asset || null };
    }

    async function downloadZip(asset, onProgress) {
        const dest = path.join(os.tmpdir(), `remmin-update-${Date.now()}.zip`);
        const partial = `${dest}.part`;
        try {
            const res = await fetch(asset.browser_download_url, {
                headers: { 'User-Agent': 'Remmin-Desktop' },
                signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
            });
            if (!res.ok || !res.body) throw new Error(`download answered ${res.status}`);
            let received = 0;
            const counter = new Transform({
                transform(chunk, encoding, callback) {
                    received += chunk.length;
                    if (onProgress) onProgress(received, asset.size || 0);
                    callback(null, chunk);
                }
            });
            await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(partial));
            if (asset.size && received !== asset.size) {
                throw new Error(`incomplete download (${received} of ${asset.size} bytes)`);
            }
            fs.renameSync(partial, dest);
            return dest;
        } catch (error) {
            for (const file of [partial, dest]) { try { fs.unlinkSync(file); } catch (_) { /* ignore */ } }
            throw error;
        }
    }

    // the Download and restart button of the update message: download and apply without asking again
    async function downloadAndApply(info) {
        if (disposed || busy) return;
        if (!info) {
            if (onDownloadError) onDownloadError(new Error('no update has been found yet'));
            return;
        }
        if (!info.asset) {
            const error = new Error(`Remmin ${info.version} has no portable zip yet; try again later`);
            log(error.message);
            if (onDownloadError) onDownloadError(error);
            return;
        }
        busy = true;
        let zipPath = null, scriptPath = null, readyPath = null, helperStarted = false;
        try {
            log(`downloading ${info.asset.name} (${Math.round((info.asset.size || 0) / 1048576)} MB)`);
            showDownloadProgress(0);
            zipPath = await downloadZip(info.asset, (received, total) => {
                if (total > 0) showDownloadProgress(Math.min(0.95, received / total));
            });
            showDownloadProgress(-1);
            if (disposed) {
                try { fs.unlinkSync(zipPath); } catch (_) { /* ignore */ }
                return;
            }

            scriptPath = path.join(os.tmpdir(), `remmin-apply-${Date.now()}.ps1`);
            readyPath = `${scriptPath}.ready`;
            fs.copyFileSync(HELPER_SOURCE, scriptPath);
            const helper = buildHelperCommand({
                scriptPath, zipPath, appDir, exeName,
                logPath: helperLogPath, readyPath, parentPid: process.pid
            });
            log('starting the apply helper (progress window, no console window)');
            const child = spawn(helper.command, helper.args, helper.options);
            helperStarted = true;
            child.on('error', (error) => log(`helper spawn error: ${error.message}`));
            await new Promise((resolve, reject) => {
                child.once('spawn', resolve);
                child.once('error', reject);
            });
            child.unref();
            if (!await waitForFile(readyPath, 15000)) {
                throw new Error('the update progress window did not start; Remmin will stay open');
            }
            log('update progress window is ready; quitting Remmin');
            setTimeout(() => { if (!disposed) quit(); }, 800); // let the page flush its saves while quitting
        } catch (error) {
            const message = String((error && error.message) || error);
            log(`update failed: ${message}`);
            if (!helperStarted) {
                for (const file of [zipPath, scriptPath, readyPath, scriptPath && vbsPathFor(scriptPath)]) {
                    if (file) { try { fs.unlinkSync(file); } catch (_) { /* ignore */ } }
                }
            }
            if (!disposed && onDownloadError) onDownloadError(error);
        } finally {
            showDownloadProgress(-1);
            busy = false;
        }
    }

    // same shape as the electron-updater result the installed mode returns
    async function checkNow() {
        if (disposed || checking) return null;
        checking = true;
        try {
            const info = await fetchLatest();
            if (!info.version) return null;
            if (newer(info.version, version)) {
                pending = info;
                // tell the renderer once per version per run, and only when the zip exists
                // (the X in the message dismisses until the next start)
                if (info.asset && notified !== info.version) {
                    notified = info.version;
                    if (onUpdate) onUpdate({ version: info.version });
                }
            }
            return { updateInfo: { version: info.version } };
        } catch (error) {
            log(`check failed: ${(error && error.message) || error}`);
            return null;
        } finally { checking = false; }
    }

    if (startupDelayMs != null) {
        startupTimer = setTimeout(() => { startupTimer = null; void checkNow(); }, startupDelayMs);
    }
    if (checkIntervalMs > 0) {
        intervalTimer = setInterval(() => void checkNow(), checkIntervalMs);
        if (intervalTimer && typeof intervalTimer.unref === 'function') intervalTimer.unref();
    }

    return {
        checkNow,
        downloadAndApply: () => downloadAndApply(pending),
        dispose() {
            disposed = true;
            if (startupTimer != null) clearTimeout(startupTimer);
            if (intervalTimer != null) clearInterval(intervalTimer);
            startupTimer = null;
            intervalTimer = null;
        }
    };
}

module.exports = { installPortableUpdater, newer, buildHelperCommand };
