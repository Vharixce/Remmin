'use strict';

/* Portable self-updater: Remmin running from a plain folder (PORTABLE.txt next to the exe,
 * no installer) checks the GitHub releases of this public repository for a newer
 * Remmin-portable-<version>.zip. After the user agrees it downloads the zip and applies it
 * through a small detached PowerShell helper: the helper waits for Remmin to exit, swaps the
 * app folder with the new one (with rollback on failure) and starts Remmin again.
 * Notes and settings live in AppData (%APPDATA%\remmin-desktop), not in the app folder,
 * so an update never touches them. The repository is public: no token is needed. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = 'Vharixce/Remmin';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

// strictly newer semantic version (x.y.z); never offers a downgrade
function newer(a, b) {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
    return false;
}

function psQuote(s) { return String(s).replace(/'/g, "''"); }

// the detached helper script: wait for Remmin to exit, swap the app folder, relaunch.
// Pure function of its inputs so it can be tested without running an update.
function buildHelperScript({ zipPath, appDir, exeName }) {
    const procName = path.basename(exeName, path.extname(exeName));
    return `$ErrorActionPreference = 'Stop'\n` +
        `$zip = '${psQuote(zipPath)}'\n` +
        `$appDir = '${psQuote(appDir)}'\n` +
        `$exe = '${psQuote(exeName)}'\n` +
        `$proc = Get-Process -Name '${psQuote(procName)}' -ErrorAction SilentlyContinue\n` +
        `if ($proc) { Wait-Process -Name '${psQuote(procName)}' -Timeout 90 -ErrorAction SilentlyContinue }\n` +
        `Start-Sleep -Seconds 2\n` +
        `$parent = Split-Path -Parent $appDir\n` +
        `$new = Join-Path $parent ('Remmin-new-' + [guid]::NewGuid().ToString('N'))\n` +
        `$old = Join-Path $parent ('Remmin-old-' + [guid]::NewGuid().ToString('N'))\n` +
        `try {\n` +
        `  Expand-Archive -LiteralPath $zip -DestinationPath $new -Force\n` +
        `  Move-Item -LiteralPath $appDir -Destination $old\n` +
        `  try { Move-Item -LiteralPath $new -Destination $appDir } catch { Move-Item -LiteralPath $old -Destination $appDir -ErrorAction SilentlyContinue; throw }\n` +
        `  Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue\n` +
        `  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue\n` +
        `  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue\n` +
        `  Start-Process -FilePath (Join-Path $appDir $exe)\n` +
        `} catch {\n` +
        `  if ((Test-Path $old) -and -not (Test-Path $appDir)) { Move-Item -LiteralPath $old -Destination $appDir -ErrorAction SilentlyContinue }\n` +
        `  exit 1\n` +
        `}\n`;
}

function installPortableUpdater({ dialog, getWindow = () => null, logger = console, quit, appDir, exeName, version,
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

    async function fetchLatest() {
        const res = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Remmin-Desktop' } });
        if (!res.ok) throw new Error(`GitHub releases API answered ${res.status}`);
        const data = await res.json();
        const latest = String((data && data.tag_name) || '').replace(/^v/, '');
        const asset = ((data && data.assets) || []).find((a) => /^Remmin-portable-.*\.zip$/i.test((a && a.name) || ''));
        return { version: latest, asset: asset || null };
    }

    async function downloadZip(asset) {
        const dest = path.join(os.tmpdir(), `remmin-portable-${asset.name}`);
        const res = await fetch(asset.browser_download_url, {
            headers: { 'User-Agent': 'Remmin-Desktop' },
            signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
        });
        if (!res.ok || !res.body) throw new Error(`download answered ${res.status}`);
        const out = fs.createWriteStream(dest);
        const reader = res.body.getReader();
        let received = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                received += value.length;
                if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
            }
        } finally { reader.releaseLock(); }
        await new Promise((resolve, reject) => { out.end(resolve); out.on('error', reject); });
        if (asset.size && received !== asset.size) {
            try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
            throw new Error(`incomplete download (${received} of ${asset.size} bytes)`);
        }
        return dest;
    }

    async function promptAndApply(info) {
        if (disposed || busy) return;
        if (!info.asset) { log(`version ${info.version} has no portable zip asset yet`); return; }
        busy = true;
        try {
            const { response } = await showBox({
                type: 'info',
                title: 'Remmin update available',
                message: `Remmin ${info.version} is available.`,
                detail: 'Download and restart now? The update takes a minute. Your notes and settings stay safe in AppData.',
                buttons: ['Update and restart', 'Later'],
                defaultId: 0,
                cancelId: 1,
                noLink: true
            });
            if (response !== 0 || disposed) return;
            log(`downloading ${info.asset.name} (${Math.round((info.asset.size || 0) / 1048576)} MB)`);
            const zipPath = await downloadZip(info.asset);
            if (disposed) return;
            const scriptPath = path.join(os.tmpdir(), `remmin-apply-${Date.now()}.ps1`);
            fs.writeFileSync(scriptPath, buildHelperScript({ zipPath, appDir, exeName }), 'utf8');
            log('spawning the apply helper and quitting Remmin');
            // No detached:true: on Windows a spawned child survives the parent's exit anyway
            // (no job objects), and detached spawns misbehave under some shells. The hidden
            // window style keeps the helper invisible; unref lets Remmin quit without waiting.
            const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath], { stdio: 'ignore' });
            child.on('error', (e) => log(`helper spawn error: ${e.message}`));
            child.unref();
            setTimeout(() => { if (!disposed) quit(); }, 1200); // let the page flush its saves while quitting
        } catch (error) {
            const message = String((error && error.message) || error);
            log(`update failed: ${message}`);
            if (!disposed) {
                try {
                    await showBox({
                        type: 'error', title: 'Remmin update failed',
                        message: 'The update could not be downloaded or applied.',
                        detail: `${message}\n\nRemmin still works; it will try again later.`,
                        buttons: ['OK'], noLink: true
                    });
                } catch (_) { /* ignore */ }
            }
        } finally { busy = false; }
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

module.exports = { installPortableUpdater, newer, buildHelperScript };
