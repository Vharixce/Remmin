/* Remmin Android updater — loaded only inside the Capacitor APK (injected into the staged
 * index.html by android/sync-web.js; a no-op in the browser, on Pages and on the desktop).
 *
 * Works like the desktop updater: check GitHub releases for a newer version. New web files
 * download automatically as a live bundle through @capgo/capacitor-updater and apply on
 * background or reload — no reinstall, no store. Native updates keep the small message next
 * to the logo and its "Download and restart" button. A release can declare a minimum native
 * version in its notes; an older APK then receives the full APK instead, so native fixes and
 * launcher icons arrive.
 * The plugin refuses a bundle without its SHA-256 checksum, and release asset downloads are
 * CORS-blocked in the WebView, so CI publishes the checksum in the release notes (read through
 * api.github.com, which the WebView may fetch). If the live update fails — or a release has no
 * web bundle — the button opens the full APK download in the system browser instead (Android
 * always asks one confirm tap to install).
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

    const listeners = { available: [], error: [] };
    const emit = (kind, info) => listeners[kind].forEach((f) => { try { f(info); } catch (_) {} });
    let available = null; // { version, kind: 'web' | 'apk', url, checksum, apkUrl }
    let checkPromise = null;
    let applyPromise = null;
    let pendingBundle = null;
    let scheduledVersion = '';
    let retryVersion = '';
    let retryAt = 0;
    let lastCheckAt = 0;
    let appReady = false;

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
                    available = { version: update.version, kind: 'apk', url: update.apkUrl, apkUrl: update.apkUrl };
                    emit('available', { version: update.version, kind: 'apk' });
                } else {
                    available = update;
                    emit('available', { version: update.version, kind: 'web' });
                }
                if (!automatic) {
                    emit('error', { message });
                    if (update.apkUrl) openApk(update.apkUrl);
                }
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
            const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`,
                { headers: { Accept: 'application/vnd.github+json' } });
            if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
            const rel = await res.json();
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
            const nativeNeeded = !!(nativeMin && apk && newer(nativeMin, nativeVersion));
            const webNeeded = newer(version, CURRENT);
            if (!webNeeded && !nativeNeeded) { available = null; return { available: false, current: CURRENT }; }
            const pick = nativeNeeded ? { kind: 'apk', url: apk.browser_download_url }
                : web ? { kind: 'web', url: web.browser_download_url }
                : apk ? { kind: 'apk', url: apk.browser_download_url } : null;
            if (!pick) { available = null; return { available: false, current: CURRENT }; }
            // the bundle checksum travels in the release notes (see the header comment)
            const sum = String(rel.body || '').match(/web-bundle-sha256:\s*([0-9a-f]{64})/i);
            available = { version, ...pick, checksum: sum ? sum[1].toLowerCase() : null,
                apkUrl: apk ? apk.browser_download_url : null };
            if (available.kind === 'web' && available.checksum) {
                if (scheduledVersion === version && pendingBundle && pendingBundle.version === version) {
                    available = null;
                    return { available: false, current: CURRENT, version, kind: 'web', automatic: true, scheduled: true };
                }
                if (retryVersion === version && Date.now() < retryAt) {
                    return { available: true, current: CURRENT, version, kind: available.kind, retry: true };
                }
                const result = await applyWeb(available, true);
                return { available: !!available, current: CURRENT, version,
                    kind: available ? available.kind : 'web', automatic: true,
                    scheduled: !!(result && result.scheduled), error: result && result.error };
            }
            emit('available', { version, kind: available.kind });
            return { available: true, current: CURRENT, version, kind: available.kind };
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
            if (available) { try { f({ version: available.version, kind: available.kind }); } catch (_) {} }
        },
        onUpdateError: (f) => listeners.error.push(f),
        checkForUpdates: check,
        downloadUpdate: async () => {
            if (!available) return;
            if (available.kind === 'apk') {
                openApk(available.url);
                return;
            }
            if (!available.checksum) {
                // the release notes carry no checksum (older release): the plugin would
                // refuse the bundle anyway, so go straight to the full APK when there is one
                if (available.apkUrl) openApk(available.apkUrl);
                else emit('error', { message: 'this release has no bundle checksum and no APK' });
                return;
            }
            retryVersion = '';
            retryAt = 0;
            await applyWeb(available, false);
        }
    };

    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkIfDue(); });
    window.addEventListener('online', checkIfDue);
    setInterval(checkIfDue, CHECK_MS); // every 4 hours
})();
