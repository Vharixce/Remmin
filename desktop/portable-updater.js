'use strict';

/* Portable self-updater: Remmin running from a plain folder (PORTABLE.txt next to the exe,
 * no installer) checks the GitHub releases of this public repository for a newer
 * Remmin-portable-<version>.zip. After the user agrees it downloads the zip and applies it
 * through a detached PowerShell helper: the helper shows a progress window, waits for Remmin
 * to exit, swaps the app folder with the new one (with rollback on failure) and starts Remmin
 * again. Notes and settings live in AppData (%APPDATA%\remmin-desktop), not in the app folder,
 * so an update never touches them. The repository is public: no token is needed. */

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

// cmd's start command releases PowerShell from Electron's Windows job object. A direct
// detached PowerShell child is still killed when Electron exits; this launcher survives.
function buildHelperCommand({ scriptPath, zipPath, appDir, exeName, logPath, readyPath, parentPid, env = process.env }) {
    return {
        command: 'cmd.exe',
        args: ['/c', 'start', '', '/b', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-WindowStyle', 'Hidden', '-File', scriptPath],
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
                REMMIN_UPDATE_PARENT_PID: String(parentPid)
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

function installPortableUpdater({ dialog, getWindow = () => null, logger = console, quit, appDir, exeName, version,
    helperLogPath = path.join(os.tmpdir(), 'remmin-portable-update.log'),
    checkIntervalMs = CHECK_INTERVAL_MS, startupDelayMs = STARTUP_DELAY_MS }) {
    if (!dialog || !quit || !appDir || !exeName || !version) throw new Error('portable updater needs dialog, quit, appDir, exeName and version');
    const log = (m) => { if (logger && logger.warn) logger.warn(`portable-update: ${m}`); };

    let disposed = false, checking = false, busy = false, prompted = null;
    let startupTimer = null, intervalTimer = null;

    const showBox = (options) => {
        const w = getWindow();
        const parent = w && (typeof w.isDestroyed !== 'function' || !w.isDestroyed()) ? w : null;
        return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
    };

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

    async function promptAndApply(info) {
        if (disposed || busy) return;
        if (!info.asset) { log(`version ${info.version} has no portable zip asset yet`); return; }
        busy = true;
        let zipPath = null, scriptPath = null, readyPath = null, helperStarted = false;
        try {
            const { response } = await showBox({
                type: 'info',
                title: 'Remmin update available',
                message: `Remmin ${info.version} is available.`,
                detail: 'Download and restart now? A progress window stays visible while Remmin closes, installs the update, and restarts. Your notes and settings stay safe in AppData.',
                buttons: ['Update and restart', 'Later'],
                defaultId: 0,
                cancelId: 1,
                noLink: true
            });
            if (response !== 0 || disposed) { prompted = null; return; }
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
            log('starting the visible apply helper');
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
                for (const file of [zipPath, scriptPath, readyPath]) {
                    if (file) { try { fs.unlinkSync(file); } catch (_) { /* ignore */ } }
                }
            }
            if (!disposed) {
                try {
                    await showBox({
                        type: 'error', title: 'Remmin update failed',
                        message: 'The update could not be downloaded or applied.',
                        detail: `${message}\n\nRemmin still works; it will try again later.\nLog: ${helperLogPath}`,
                        buttons: ['OK'], noLink: true
                    });
                } catch (_) { /* ignore */ }
            }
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
            if (newer(info.version, version) && prompted !== info.version) {
                prompted = info.version;
                void promptAndApply(info);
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
