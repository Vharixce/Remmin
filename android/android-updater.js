/* Remmin Android updater — loaded only inside the Capacitor APK (injected into the staged
 * index.html by android/sync-web.js; a no-op in the browser, on Pages and on the desktop).
 *
 * Works like the desktop updater: check GitHub releases for a newer version, show the small
 * message next to the logo, and on "Download and restart" apply it. New web files arrive as a
 * live bundle through @capgo/capacitor-updater (downloaded from the release asset, applied on
 * reload — no reinstall, no store). If a release has no web bundle but a full APK, the button
 * opens the APK download instead (Android always asks one confirm tap to install).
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
    const CHECK_MS = 4 * 3600 * 1000; // every 4 hours, like the desktop app

    // tell the native layer this bundle booted, BEFORE any network request — without this
    // call the plugin rolls the app back to the previous bundle after its timeout
    try { PLUGIN.notifyAppReady(); } catch (_) { /* older plugin */ }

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
    let available = null; // { version, url, kind: 'web' | 'apk' }

    async function check() {
        try {
            const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`,
                { headers: { Accept: 'application/vnd.github+json' } });
            if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
            const rel = await res.json();
            const version = String(rel.tag_name || rel.name || '').replace(/^v/, '');
            if (!version || !newer(version, CURRENT)) { available = null; return { available: false, current: CURRENT }; }
            const assets = Array.isArray(rel.assets) ? rel.assets : [];
            const web = assets.find((a) => /^Remmin-web-.*\.zip$/i.test(a.name || ''));
            const apk = assets.find((a) => /^Remmin-.*\.apk$/i.test(a.name || ''));
            const pick = web ? { kind: 'web', url: web.browser_download_url } : apk ? { kind: 'apk', url: apk.browser_download_url } : null;
            if (!pick) { available = null; return { available: false, current: CURRENT }; }
            available = { version, ...pick };
            emit('available', { version });
            return { available: true, current: CURRENT, version };
        } catch (err) {
            return { error: String((err && err.message) || err) };
        }
    }

    window.remminAndroid = {
        onUpdateAvailable: (f) => listeners.available.push(f),
        onUpdateError: (f) => listeners.error.push(f),
        checkForUpdates: check,
        downloadUpdate: async () => {
            if (!available) return;
            if (available.kind === 'apk') {
                // no web bundle in this release: hand the full APK to the system browser;
                // Android shows its own install confirmation (one tap, always)
                window.open(available.url, '_system');
                return;
            }
            try {
                const bundle = await PLUGIN.download({ url: available.url, version: available.version });
                await PLUGIN.set({ id: bundle.id }); // terminal: applies the bundle and reloads the app
            } catch (err) {
                emit('error', { message: String((err && err.message) || err) });
            }
        }
    };

    check(); // on start…
    setInterval(check, CHECK_MS); // …and every 4 hours
})();
