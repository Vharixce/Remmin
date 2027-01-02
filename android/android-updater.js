/* Remmin Android updater — loaded only inside the Capacitor APK (injected into the staged
 * index.html by android/sync-web.js; a no-op in the browser, on Pages and on the desktop).
 *
 * Works like the desktop updater: check GitHub releases for a newer version. New web files
 * download automatically as a live bundle through @capgo/capacitor-updater and apply on
 * background or reload — no reinstall, no store. Native updates download inside Remmin when
 * the APK bridge and release checksum are available, then open Android's installer. Older
 * APKs and releases without that checksum keep the system-browser fallback. A release can
 * declare a minimum native version in its notes; an older APK then receives the full APK
 * instead, so native fixes and launcher icons arrive.
 * The plugin refuses a bundle without its SHA-256 checksum, and release asset downloads are
 * CORS-blocked in the WebView, so CI publishes the checksums in the release notes (read through
 * api.github.com, which the WebView may fetch). If the live update fails — or a release has no
 * web bundle — the updater uses the full APK instead (Android always asks one confirm tap to
 * install).
 *
 * The page talks to this through window.remminAndroid, the same shape as the desktop's
 * window.remminDesktop bridge (see the update section in app.js).
 */
(function () {
    'use strict';
    const CAP = window.Capacitor;
    if (!CAP || typeof CAP.isNativePlatform !== 'function' || !CAP.isNativePlatform()) return;
    const PLUGIN = CAP.Plugins && CAP.Plugins.CapacitorUpdater;
    if (!PLUGIN || typeof PLUGIN.download !== 'function') return;
    const UPDATE = CAP.Plugins && CAP.Plugins.RemminUpdate;
    const NATIVE_UPDATES = !!(UPDATE && ['getInstallStatus', 'openInstallSettings', 'downloadApk', 'installApk']
        .every((name) => typeof UPDATE[name] === 'function'));

    const REPO = 'Vharixce/Remmin';
    const CURRENT = window.REMMIN_VERSION || '0.0.0';
    const NATIVE_MIN = window.REMMIN_NATIVE_MIN || '';
    const CHECK_MS = 4 * 3600 * 1000; // every 4 hours, like the desktop app
    const CHECK_GAP_MS = 5 * 60 * 1000;
    const RETRY_MS = 30 * 60 * 1000;

    const num = (v) => String(v || '').replace(/^v/, '').split('.').map((p) => parseInt(p, 10) || 0);
    const newer = (a, b) => {
        const x = num(a), y = num(b);
        for (let i = 0; i < 3; i++) {
            if (x[i] !== y[i]) return x[i] > y[i];
        }
        return false;
    };

    const listeners = { available: [], error: [], progress: [] };
    const emit = (kind, info) => listeners[kind].forEach((f) => { try { f(info); } catch (_) {} });
    let available = null; // { version, kind: 'web' | 'apk', url, checksum, apkUrl, apkChecksum }
    let checkPromise = null;
    let applyPromise = null;
    let nativeDownloadPromise = null;
    let nativeDownloadVersion = '';
    let nativeInstallPromise = null;
    let pendingBundle = null;
    let scheduledVersion = '';
    let retryVersion = '';
    let retryAt = 0;
    let nativeRetryVersion = '';
    let nativeRetryAt = 0;
    let lastCheckAt = 0;
    let appReady = false;
    let nativeState = { version: '', status: 'idle', downloaded: 0, total: 0, canInstall: false };

    function openApk(url) {
        // hand the full APK to the system browser; Android shows its own install
        // confirmation (one tap, always). No browser plugin is installed, so use the
        // small RemminLinks bridge and fall back to window.open.
        const links = CAP.Plugins && CAP.Plugins.RemminLinks;
        if (links && typeof links.openUrl === 'function') {
            Promise.resolve(links.openUrl({ url })).catch(() => window.open(url, '_system'));
        } else {
            window.open(url, '_system');
        }
    }

    function updateInfo() {
        if (!available) return null;
        const native = available.kind === 'apk' && nativeState.version === available.version;
        const status = native ? nativeState.status : 'idle';
        const downloaded = native ? nativeState.downloaded : 0;
        const total = native ? nativeState.total : 0;
        return {
            version: available.version,
            kind: available.kind,
            downloading: status === 'downloading',
            downloaded,
            total,
            progress: total > 0 ? Math.min(100, Math.floor(downloaded * 100 / total)) : 0,
            ready: status === 'ready' || status === 'installing',
            needsPermission: status === 'ready' && !nativeState.canInstall,
            installing: status === 'installing',
            canInstall: native ? nativeState.canInstall : false
        };
    }

    function emitAvailable() {
        const info = updateInfo();
        if (info) emit('available', info);
    }

    function setAvailable(update, notify = true) {
        const changed = !available || available.version !== update.version || available.kind !== update.kind;
        available = update;
        if (changed) nativeState = { version: update.kind === 'apk' ? update.version : '', status: 'idle', downloaded: 0, total: 0, canInstall: false };
        if (notify) emitAvailable();
    }

    function isCurrent(update) {
        return !!(available && available.kind === 'apk' && available.version === update.version);
    }

    async function refreshNativeStatus() {
        const update = available;
        if (!update || update.kind !== 'apk' || !NATIVE_UPDATES || !update.apkChecksum || nativeDownloadPromise) return;
        if (nativeState.version === update.version && nativeState.status === 'downloading') return;
        try {
            const versionAtStart = nativeState.version;
            const statusAtStart = nativeState.status;
            const canInstallAtStart = nativeState.canInstall;
            const result = await UPDATE.getInstallStatus({ version: update.version, sha256: update.apkChecksum });
            if (!isCurrent(update) || nativeDownloadPromise || nativeState.version !== versionAtStart
                || nativeState.status !== statusAtStart || nativeState.canInstall !== canInstallAtStart) return;
            const changed = nativeState.status !== (result.ready ? 'ready' : 'idle')
                || nativeState.canInstall !== !!result.canInstall;
            nativeState = {
                version: update.version,
                status: result.ready ? 'ready' : 'idle',
                downloaded: nativeState.downloaded,
                total: nativeState.total,
                canInstall: !!result.canInstall
            };
            if (changed) emitAvailable();
        } catch (_) {}
    }

    async function installNative() {
        const update = available;
        if (!update || update.kind !== 'apk') return { error: 'No APK update is available' };
        if (!NATIVE_UPDATES || !update.apkChecksum) {
            openApk(update.url);
            emitAvailable();
            return { ...updateInfo(), fallback: true };
        }
        if (nativeInstallPromise) return nativeInstallPromise;
        if (nativeState.version !== update.version || nativeState.status !== 'ready') {
            return startNativeDownload(false);
        }
        const run = (async () => {
            try {
                const result = await UPDATE.installApk({ version: update.version, sha256: update.apkChecksum });
                if (!isCurrent(update)) return { stale: true };
                if (result && result.needsPermission) {
                    nativeState.status = 'ready';
                    nativeState.canInstall = false;
                    emitAvailable();
                    await UPDATE.openInstallSettings();
                } else if (result && result.installing) {
                    nativeState.status = 'installing';
                    nativeState.canInstall = true;
                } else if (result && result.ready === false) {
                    nativeState.status = 'idle';
                }
                emitAvailable();
                return updateInfo();
            } catch (err) {
                const message = String((err && err.message) || err);
                await refreshNativeStatus();
                emitAvailable();
                emit('error', { message });
                return { ...updateInfo(), error: message };
            }
        })();
        nativeInstallPromise = run;
        const clear = () => { if (nativeInstallPromise === run) nativeInstallPromise = null; };
        run.then(clear, clear);
        return run;
    }

    async function startNativeDownload(automatic) {
        const update = available;
        if (!update || update.kind !== 'apk') return { error: 'No APK update is available' };
        if (!NATIVE_UPDATES || !update.apkChecksum) {
            if (!automatic) openApk(update.url);
            emitAvailable();
            return { ...updateInfo(), fallback: true };
        }
        if (nativeDownloadPromise) {
            if (nativeDownloadVersion === update.version) return nativeDownloadPromise;
            return { ...updateInfo(), pending: true };
        }
        if (nativeState.version === update.version && nativeState.status === 'installing') return updateInfo();
        if (nativeState.version === update.version && nativeState.status === 'ready') {
            return automatic ? updateInfo() : installNative();
        }
        if (automatic && nativeRetryVersion === update.version && Date.now() < nativeRetryAt) {
            return { ...updateInfo(), retry: true };
        }
        const run = (async () => {
            nativeState = { version: update.version, status: 'downloading', downloaded: 0, total: 0, canInstall: false };
            emitAvailable();
            try {
                const result = await UPDATE.downloadApk({ version: update.version, url: update.url, sha256: update.apkChecksum });
                if (!isCurrent(update)) return { stale: true };
                nativeState = {
                    version: update.version,
                    status: 'ready',
                    downloaded: nativeState.downloaded,
                    total: nativeState.total,
                    canInstall: !!(result && result.canInstall)
                };
                nativeRetryVersion = '';
                nativeRetryAt = 0;
                emitAvailable();
                return updateInfo();
            } catch (err) {
                if (!isCurrent(update)) return { stale: true };
                const message = String((err && err.message) || err);
                nativeState = { version: update.version, status: 'idle', downloaded: 0, total: 0, canInstall: false };
                nativeRetryVersion = update.version;
                nativeRetryAt = Date.now() + RETRY_MS;
                emitAvailable();
                if (!automatic) emit('error', { message });
                return { ...updateInfo(), error: message };
            }
        })();
        nativeDownloadPromise = run;
        nativeDownloadVersion = update.version;
        const clear = () => {
            if (nativeDownloadPromise !== run) return;
            nativeDownloadPromise = null;
            nativeDownloadVersion = '';
            if (available && available.kind === 'apk' && available.version !== update.version) {
                startNativeDownload(true).catch(() => {});
            }
        };
        run.then(clear, clear);
        return run;
    }

    function useApkFallback(update, automatic) {
        setAvailable({
            version: update.version,
            kind: 'apk',
            url: update.apkUrl,
            apkUrl: update.apkUrl,
            apkChecksum: update.apkChecksum || null
        });
        nativeRetryVersion = '';
        nativeRetryAt = 0;
        const browserFallback = !NATIVE_UPDATES || !update.apkChecksum;
        startNativeDownload(automatic).catch(() => {});
        return { ...updateInfo(), pending: !browserFallback, fallback: browserFallback || undefined };
    }

    if (NATIVE_UPDATES && typeof UPDATE.addListener === 'function') {
        try {
            const registration = UPDATE.addListener('updateEvent', (event) => {
                if (event && event.status === 'resume') { refreshNativeStatus(); return; }
                if (!available || available.kind !== 'apk' || !event || event.version !== available.version
                    || event.status !== 'downloading') return;
                nativeState = {
                    version: event.version,
                    status: 'downloading',
                    downloaded: Number(event.downloaded) || 0,
                    total: Number(event.total) || 0,
                    canInstall: nativeState.canInstall
                };
                emit('progress', updateInfo());
            });
            if (registration && typeof registration.catch === 'function') registration.catch(() => {});
        } catch (_) {}
    }

    function applyWeb(update, automatic) {
        if (applyPromise) {
            if (automatic) return applyPromise;
            return applyPromise.then(() => applyWeb(update, false));
        }
        const run = (async () => {
            let bundle = pendingBundle && pendingBundle.version === update.version ? pendingBundle : null;
            try {
                if (!bundle) {
                    const downloaded = await PLUGIN.download({ url: update.url, version: update.version, checksum: update.checksum });
                    if (!downloaded || !downloaded.id) throw new Error('the updater returned no bundle id');
                    bundle = { id: downloaded.id, version: update.version };
                    pendingBundle = bundle;
                }
                if (automatic && typeof PLUGIN.next === 'function') {
                    await PLUGIN.next({ id: bundle.id });
                    scheduledVersion = update.version;
                    available = null;
                    retryVersion = '';
                    retryAt = 0;
                    return { scheduled: true };
                }
                await PLUGIN.set({ id: bundle.id }); // terminal: applies the bundle and reloads the app
                scheduledVersion = '';
                available = null;
                retryVersion = '';
                retryAt = 0;
                return { installed: true };
            } catch (err) {
                if (bundle) pendingBundle = null;
                const message = String((err && err.message) || err);
                retryVersion = update.version;
                retryAt = Date.now() + RETRY_MS;
                if (update.apkUrl) {
                    const fallback = await useApkFallback(update, automatic);
                    return { ...fallback, fallback: 'apk', webError: message };
                }
                setAvailable(update);
                if (!automatic) emit('error', { message });
                return { error: message };
            }
        })();
        applyPromise = run;
        const clear = () => { if (applyPromise === run) applyPromise = null; };
        run.then(clear, clear);
        return run;
    }

    async function checkRelease() {
        try {
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timeout = controller ? setTimeout(() => controller.abort(), 20000) : 0;
            const options = { headers: { Accept: 'application/vnd.github+json' } };
            if (controller) options.signal = controller.signal;
            let res, rel;
            try {
                res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, options);
                if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
                rel = await res.json();
            } finally {
                if (timeout) clearTimeout(timeout);
            }
            const version = String(rel.tag_name || rel.name || '').replace(/^v/, '');
            if (!version) { available = null; return { available: false, current: CURRENT }; }
            const assets = Array.isArray(rel.assets) ? rel.assets : [];
            const web = assets.find((a) => /^Remmin-web-.*\.zip$/i.test(a.name || ''));
            const apk = assets.find((a) => /^Remmin-.*\.apk$/i.test(a.name || ''));
            const marked = String(rel.body || '').match(/^android-native-min:\s*(\d+\.\d+\.\d+)\s*$/im);
            const nativeMin = marked ? marked[1] : (version === CURRENT ? NATIVE_MIN : '');
            let nativeVersion = '';
            if (nativeMin && apk && typeof PLUGIN.getBuiltinVersion === 'function') {
                try {
                    const info = await PLUGIN.getBuiltinVersion();
                    nativeVersion = String((info && info.version) || '');
                } catch (_) {}
            }
            const webNeeded = newer(version, CURRENT);
            const nativeNeeded = !!(nativeMin && apk && (nativeVersion
                ? newer(nativeMin, nativeVersion)
                : (newer(nativeMin, CURRENT) || webNeeded)));
            if (!webNeeded && !nativeNeeded) { available = null; return { available: false, current: CURRENT }; }
            const sum = String(rel.body || '').match(/web-bundle-sha256:\s*([0-9a-f]{64})/i);
            const apkSum = String(rel.body || '').match(/android-apk-sha256:\s*([0-9a-f]{64})/i);
            const webChecksum = sum ? sum[1].toLowerCase() : null;
            const apkChecksum = apkSum ? apkSum[1].toLowerCase() : null;
            const apkUpdate = apk ? {
                kind: 'apk', url: apk.browser_download_url, checksum: null,
                apkUrl: apk.browser_download_url, apkChecksum
            } : null;
            const webUpdate = web ? {
                kind: 'web', url: web.browser_download_url, checksum: webChecksum,
                apkUrl: apk ? apk.browser_download_url : null, apkChecksum
            } : null;
            const pick = apkUpdate && (nativeNeeded || !webUpdate || !webChecksum) ? apkUpdate : webUpdate;
            if (!pick) { available = null; return { available: false, current: CURRENT }; }
            setAvailable({ version, ...pick }, pick.kind === 'apk');
            if (available.kind === 'web' && available.checksum) {
                if (scheduledVersion === version && pendingBundle && pendingBundle.version === version) {
                    available = null;
                    return { available: false, current: CURRENT, version, kind: 'web', automatic: true, scheduled: true };
                }
                if (retryVersion === version && Date.now() < retryAt) {
                    return { available: true, current: CURRENT, version, kind: available.kind, retry: true };
                }
                const result = await applyWeb(available, true);
                const info = updateInfo();
                return { available: !!available, current: CURRENT, version,
                    kind: available ? available.kind : 'web', automatic: true,
                    scheduled: !!(result && result.scheduled), ...(info || {}),
                    error: result && result.error, fallback: result && result.fallback,
                    pending: result && result.pending, webError: result && result.webError };
            }
            if (available.kind === 'apk' && NATIVE_UPDATES && available.apkChecksum) {
                startNativeDownload(true).catch(() => {});
                return { available: true, current: CURRENT, automatic: true,
                    pending: !!nativeDownloadPromise, ...updateInfo() };
            }
            emitAvailable();
            return { available: true, current: CURRENT, ...updateInfo() };
        } catch (err) {
            return { error: String((err && err.message) || err) };
        }
    }

    function check() {
        if (!appReady) return Promise.resolve({ skipped: true });
        if (checkPromise) return checkPromise;
        lastCheckAt = Date.now();
        const run = checkRelease();
        checkPromise = run;
        const clear = () => { if (checkPromise === run) checkPromise = null; };
        run.then(clear, clear);
        return run;
    }

    function checkIfDue() {
        if (Date.now() - lastCheckAt < CHECK_GAP_MS) return Promise.resolve({ skipped: true });
        return check();
    }

    window.remminAndroid = {
        notifyAppReady: () => {
            if (appReady) return;
            appReady = true;
            try { PLUGIN.notifyAppReady(); } catch (_) {}
            check();
        },
        onUpdateAvailable: (f) => {
            listeners.available.push(f);
            const info = updateInfo();
            if (info) { try { f(info); } catch (_) {} }
        },
        onUpdateProgress: (f) => {
            listeners.progress.push(f);
            const info = updateInfo();
            if (info && info.downloading) { try { f(info); } catch (_) {} }
        },
        onUpdateError: (f) => listeners.error.push(f),
        checkForUpdates: check,
        downloadUpdate: async () => {
            if (!available) return;
            if (available.kind === 'apk') {
                nativeRetryVersion = '';
                nativeRetryAt = 0;
                return startNativeDownload(false);
            }
            if (!available.checksum) {
                // the release notes carry no checksum (older release): the plugin would
                // refuse the bundle anyway, so go straight to the full APK when there is one
                if (available.apkUrl) {
                    retryVersion = '';
                    retryAt = 0;
                    return useApkFallback(available, false);
                }
                emit('error', { message: 'this release has no bundle checksum and no APK' });
                return;
            }
            retryVersion = '';
            retryAt = 0;
            await applyWeb(available, false);
        }
    };

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { refreshNativeStatus(); checkIfDue(); }
    });
    window.addEventListener('online', checkIfDue);
    setInterval(checkIfDue, CHECK_MS); // every 4 hours
})();
