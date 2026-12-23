/* Remmin account sessions, account UI and encrypted chunk transport.
 * The server never receives the encryption passphrase, recovery key or raw DEK.
 */
(function (root) {
    'use strict';

    const E = root.RemminE2EE;
    const URL_KEY = 'remmin.account.url';
    const ENABLED_KEY = 'remmin.account.enabled';
    const AUTO_KEY = 'remmin.account.autoSync';
    const DEFAULT_URL = 'http://localhost:8788';
    const $ = (id) => document.getElementById(id);
    const state = {
        enabled: false,
        serverUrl: DEFAULT_URL,
        user: null,
        envelope: null,
        keyEtag: null,
        dek: null,
        activated: false,
        pendingRecovery: null,
        busy: false,
        mode: 'login'
    };
    let onChange = () => {};
    let onSync = () => {};
    let wired = false;

    const read = (key, fallback = null) => { try { return localStorage.getItem(key) ?? fallback; } catch (_) { return fallback; } };
    const write = (key, value) => { try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (_) {} };
    const bool = (value) => value === true || value === '1' || value === 'true';
    const status = () => ({
        enabled: state.enabled,
        authenticated: !!state.user,
        unlocked: isUnlocked(),
        pendingRecovery: !!state.pendingRecovery,
        email: state.user && state.user.email || '',
        accountId: state.user && state.user.id || '',
        keyId: state.envelope && state.envelope.keyId || '',
        serverUrl: state.serverUrl,
        autoSync: getAutoSync(),
        busy: state.busy
    });
    function notify() {
        const value = status();
        try { onChange(value); } catch (err) { console.error('Account change handler failed:', err); }
        try { root.dispatchEvent(new CustomEvent('remmin-account-changed', { detail: value })); } catch (_) {}
    }
    function isEnabled() { return state.enabled; }
    function isUnlocked() { return !!(state.enabled && state.user && state.envelope && state.dek && state.activated); }
    function getAutoSync() { return read(AUTO_KEY, '1') !== '0'; }
    function setAutoSync(value) { write(AUTO_KEY, value ? '1' : '0'); notify(); }
    function requireUnlocked() {
        if (!E || !E.isSupported()) throw new Error('End-to-end encryption requires Web Crypto in a secure context (HTTPS or localhost).');
        if (!isUnlocked()) throw new Error('Log in and unlock the account encryption key first.');
        return { accountId: state.user.id, keyId: state.envelope.keyId, dek: state.dek };
    }
    function clearAuth() {
        state.user = null;
        state.envelope = null;
        state.keyEtag = null;
        state.dek = null;
        state.activated = false;
        state.pendingRecovery = null;
    }
    function clearSecrets() {
        ['accountPassword', 'accountSecret', 'accountSecretRepeat', 'accountUnlockSecret'].forEach((id) => {
            const el = $(id); if (el) el.value = '';
        });
    }
    function showError(err) {
        const el = $('accountError');
        if (el) el.textContent = err && err.message || 'The account request failed.';
    }
    function clearError() { const el = $('accountError'); if (el) el.textContent = ''; }
    function setBusy(value) {
        state.busy = value;
        ['accountSubmit', 'accountUnlockBtn', 'accountLogoutBtn', 'accountDisableBtn', 'accountSyncNow'].forEach((id) => {
            const el = $(id); if (el) el.disabled = value;
        });
        const button = $('loginBtn'); if (button) button.disabled = value;
    }
    function validServerUrl(value) {
        try {
            const url = new URL(value);
            return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
        } catch (_) { return false; }
    }
    function apiUrl(path) { return state.serverUrl.replace(/\/+$/, '') + '/api' + path; }

    async function request(path, options = {}) {
        const { method = 'GET', body, ifMatch, ifNoneMatch, allow404 = false, timeout = 20000 } = options;
        if (root.location && root.location.protocol === 'file:') {
            throw new Error('Account login cannot be used from a file:// page. Serve this folder over HTTP as described in ACCOUNT-SYNC.md, then open http://localhost:8080.');
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        let response;
        try {
            response = await fetch(apiUrl(path), {
                method,
                credentials: 'include',
                cache: 'no-store',
                headers: {
                    Accept: 'application/json',
                    'X-Remmin-Client': 'remmin-web',
                    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                    ...(ifMatch ? { 'If-Match': ifMatch } : {}),
                    ...(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {})
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                signal: controller.signal
            });
        } catch (err) {
            throw new Error(controller.signal.aborted ? 'The account server took too long to answer.' : 'Cannot reach the account server. Check the address, HTTPS, CORS and whether the server is running.');
        } finally { clearTimeout(timer); }
        if (response.status === 401) {
            clearAuth();
            render();
            notify();
        }
        if (allow404 && response.status === 404) return { status: 404, data: null, etag: null, response };
        if (response.status === 304) return { status: 304, data: null, etag: response.headers.get('ETag'), response };
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const err = new Error(data && data.error || `Account server error ${response.status}`);
            err.status = response.status;
            throw err;
        }
        return { status: response.status, data, etag: response.headers.get('ETag'), response };
    }

    function saveEnabled() { write(ENABLED_KEY, state.enabled ? '1' : '0'); }
    function setServerUrl(value) {
        const next = String(value || '').trim().replace(/\/+$/, '');
        if (!validServerUrl(next)) throw new Error('Enter an HTTPS server address, or HTTP on localhost.');
        if (state.user || state.dek) throw new Error('Log out before changing the account server.');
        state.serverUrl = next;
        write(URL_KEY, next);
    }
    function setAuthenticated(data) {
        state.enabled = true;
        saveEnabled();
        state.user = data.user;
        state.envelope = data.keyEnvelope || null;
        state.keyEtag = data.keyEtag || null;
        state.dek = null;
        state.activated = false;
        state.pendingRecovery = null;
    }

    async function login(form) {
        const email = form.email.trim();
        const password = form.password;
        const secret = form.secret;
        if (password === secret) throw new Error('Use a different encryption passphrase from your login password.');
        setServerUrl(form.serverUrl);
        setBusy(true); clearError();
        try {
            const result = await request('/auth/login', { method: 'POST', body: { email, password } });
            setAuthenticated(result.data);
            if (!state.envelope) {
                clearAuth(); // keep E2EE enabled/fail-closed, but return to the login form
                throw new Error('This account has no encryption key envelope. Account E2EE remains paused; contact the account administrator or disable E2EE below.');
            }
            const unlocked = await E.unlockKeyEnvelope(state.envelope, secret, state.user.id);
            state.dek = unlocked.dek;
            state.activated = true;
            clearSecrets();
            render(); notify();
            return status();
        } catch (err) {
            clearSecrets(); render(); notify(); throw err;
        } finally { setBusy(false); }
    }

    async function register(form) {
        const email = form.email.trim();
        const password = form.password;
        const secret = form.secret;
        if (password === secret) throw new Error('Use a different encryption passphrase from your login password.');
        if (secret !== form.repeat) throw new Error('The two encryption passphrases are not the same.');
        setServerUrl(form.serverUrl);
        setBusy(true); clearError();
        try {
            // The account id binds the wrapped key, so create both before registration.
            // One request now publishes the account and key together; a network failure
            // cannot leave the UI with an account that has no way to finish key setup.
            const accountId = E.randomId();
            const created = await E.createKeyEnvelope(accountId, secret);
            const result = await request('/auth/register', {
                method: 'POST',
                body: { email, password, accountId, keyEnvelope: created.envelope }
            });
            const saved = result.data && result.data.keyEnvelope;
            if (!result.data || !result.data.user || result.data.user.id !== accountId || !saved || saved.keyId !== created.envelope.keyId) {
                try { await request('/auth/logout', { method: 'POST', body: {} }); } catch (_) {}
                throw new Error('The account server did not confirm the encryption setup. Update the Remmin account server and try again with a new email address.');
            }
            setAuthenticated(result.data);
            state.dek = created.dek;
            state.activated = false;
            state.pendingRecovery = created.recoveryKey;
            state.mode = 'login';
            clearSecrets();
            render(); notify();
            return status();
        } catch (err) {
            clearSecrets(); render(); notify(); throw err;
        } finally { setBusy(false); }
    }

    async function unlock(secret) {
        if (!state.user || !state.envelope) throw new Error('Log in before unlocking the account.');
        setBusy(true); clearError();
        try {
            const unlocked = await E.unlockKeyEnvelope(state.envelope, secret, state.user.id);
            state.dek = unlocked.dek;
            state.activated = true;
            state.pendingRecovery = null;
            clearSecrets(); render(); notify();
            return status();
        } catch (err) { clearSecrets(); throw err; }
        finally { setBusy(false); }
    }

    async function logout() {
        setBusy(true);
        try { await request('/auth/logout', { method: 'POST', body: {} }); }
        catch (_) { /* Local logout still revokes access to the in-memory key. */ }
        finally {
            clearAuth(); clearSecrets(); state.mode = 'login'; setBusy(false); render(); notify();
        }
    }
    async function disable() {
        if (!root.confirm('Disable account E2EE and allow the legacy GitHub/server sync routes again? Existing encrypted data is not deleted.')) return;
        await logout();
        state.enabled = false;
        saveEnabled();
        render(); notify();
    }
    function recoveryDone() {
        if (!state.pendingRecovery) return;
        state.pendingRecovery = null;
        state.activated = true;
        const field = $('accountRecoveryKey'); if (field) field.value = '';
        render(); notify(); close();
    }
    function downloadRecovery() {
        if (!state.pendingRecovery) return;
        const blob = new Blob([state.pendingRecovery + '\n'], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'remmin-recovery-key.txt'; a.rel = 'noopener';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
    }

    async function uploadSnapshot(blob, rev, onProgress) {
        const key = requireUnlocked();
        const ids = [];
        const result = await E.encryptBlob(blob, {
            ...key, purpose: 'sync',
            onChunk: async (chunk, context) => {
                const id = E.randomId();
                ids[chunk.index] = id;
                await request(`/sync/chunks/${context.generation}/${id}`, {
                    method: 'PUT',
                    body: { format: E.FORMAT_CHUNK, version: E.VERSION, index: chunk.index, iv: chunk.iv, ciphertext: chunk.ciphertext },
                    timeout: 120000
                });
            },
            onProgress
        });
        const manifest = {
            format: E.FORMAT_MANIFEST, version: E.VERSION, header: result.headerText,
            chunks: ids.map((id, index) => ({ index, id }))
        };
        const saved = await request('/sync/manifest', { method: 'PUT', body: manifest, ifMatch: rev || undefined, ifNoneMatch: rev ? undefined : '*', timeout: 120000 });
        return saved.etag;
    }

    async function downloadSnapshot(knownEtag) {
        const key = requireUnlocked();
        const result = await request('/sync/manifest', { ifNoneMatch: knownEtag || undefined, allow404: true, timeout: 120000 });
        if (result.status === 404) return null;
        if (result.status === 304) return { unchanged: true, etag: knownEtag || result.etag };
        const manifest = result.data;
        if (!manifest || manifest.format !== E.FORMAT_MANIFEST || manifest.version !== E.VERSION || typeof manifest.header !== 'string' || !Array.isArray(manifest.chunks)) {
            throw new Error('The account server returned an invalid encrypted manifest.');
        }
        const header = E.parseHeader(manifest.header, { accountId: key.accountId, keyId: key.keyId, purpose: 'sync' });
        if (manifest.chunks.length !== header.chunkCount) throw new Error('The encrypted manifest has an invalid chunk list.');
        const blob = await E.decryptChunks({
            headerText: manifest.header, dek: key.dek, accountId: key.accountId, keyId: key.keyId, purpose: 'sync',
            getChunk: async (index) => {
                const item = manifest.chunks[index];
                if (!item || item.index !== index || typeof item.id !== 'string') throw new Error('The encrypted manifest has an invalid chunk reference.');
                const chunk = await request(`/sync/chunks/${header.generation}/${encodeURIComponent(item.id)}`, { timeout: 120000 });
                return chunk.data;
            }
        });
        return { etag: result.etag, blob };
    }

    async function encryptExport(blob) {
        const key = requireUnlocked();
        const result = await E.encryptBlob(blob, { ...key, purpose: 'export', collectChunks: true });
        return E.makeExportBlob(result);
    }
    async function decryptExport(text) {
        const key = requireUnlocked();
        const parsed = E.parseExport(text);
        if (parsed.header.accountId !== key.accountId || parsed.header.keyId !== key.keyId) {
            const error = new Error('This export belongs to a different account or encryption key.');
            error.code = 'E2EE_DECRYPT';
            throw error;
        }
        return E.decryptChunks({
            headerText: parsed.headerText, chunks: parsed.chunks,
            dek: key.dek, accountId: key.accountId, keyId: key.keyId, purpose: 'export'
        });
    }

    function render() {
        if (!wired) return;
        const value = status();
        const loginButton = $('loginBtn');
        if (loginButton) {
            loginButton.classList.toggle('account-active', value.unlocked);
            loginButton.title = value.unlocked ? 'Account unlocked' : value.enabled ? 'Account locked or logged out' : 'Log in';
            loginButton.setAttribute('aria-label', loginButton.title);
        }
        const label = $('loginBtnLabel'); if (label) label.textContent = value.unlocked ? 'Account' : 'Log in';
        const loggedOut = $('accountLoggedOut'), loggedIn = $('accountLoggedIn'), recovery = $('accountRecovery');
        if (loggedOut) loggedOut.hidden = !!(state.user || state.pendingRecovery);
        if (loggedIn) loggedIn.hidden = !state.user || !!state.pendingRecovery;
        if (recovery) recovery.hidden = !state.pendingRecovery;
        const title = $('accountTitle');
        if (title) title.textContent = state.pendingRecovery ? 'Save your recovery key' : state.user ? 'Remmin account' : state.mode === 'register' ? 'Create Remmin account' : 'Log in to Remmin';
        const statusEl = $('accountStatus');
        if (statusEl) statusEl.textContent = state.pendingRecovery ? 'Copy or download this key now. It is shown only once and is never stored by Remmin.' : value.unlocked ? `Logged in as ${value.email}. Account E2EE is unlocked; legacy sync is paused.` : state.user ? `Logged in as ${value.email}. Enter the encryption passphrase or recovery key to unlock your data.` : state.enabled ? 'Account E2EE is enabled but logged out. Legacy sync remains paused.' : 'Use a separate login password and encryption passphrase. The server stores only wrapped keys and ciphertext.';
        const unlockForm = $('accountUnlockForm'); if (unlockForm) unlockForm.hidden = !state.user || !!state.dek || !!state.pendingRecovery;
        const accountActions = $('accountActions'); if (accountActions) accountActions.hidden = !state.user || !!state.pendingRecovery;
        const disableRow = $('accountDisableRow'); if (disableRow) disableRow.hidden = !state.enabled || !!state.pendingRecovery;
        const auto = $('accountAutoSync'); if (auto) auto.checked = getAutoSync();
        const modeToggle = $('accountModeToggle'); if (modeToggle) modeToggle.textContent = state.mode === 'register' ? 'Back to log in' : 'Create an account';
        const submit = $('accountSubmit'); if (submit) submit.textContent = state.mode === 'register' ? 'Create account' : 'Log in';
        const repeatRow = $('accountSecretRepeatRow'); if (repeatRow) repeatRow.hidden = state.mode !== 'register';
        const secretLabel = $('accountSecretLabel'); if (secretLabel) secretLabel.textContent = state.mode === 'register' ? 'Encryption passphrase' : 'Encryption passphrase or recovery key';
        const recoveryKey = $('accountRecoveryKey'); if (recoveryKey && state.pendingRecovery) recoveryKey.value = state.pendingRecovery;
        const server = $('accountServerUrl'); if (server && document.activeElement !== server) server.value = state.serverUrl;
        const email = $('accountEmail'); if (email && !email.value) email.value = value.email || '';
    }

    function formValues() {
        return {
            serverUrl: $('accountServerUrl').value,
            email: $('accountEmail').value,
            password: $('accountPassword').value,
            secret: $('accountSecret').value,
            repeat: $('accountSecretRepeat').value
        };
    }
    function wire() {
        if (wired) return;
        wired = true;
        state.enabled = bool(read(ENABLED_KEY, '0'));
        state.serverUrl = read(URL_KEY, DEFAULT_URL) || DEFAULT_URL;
        $('loginBtn').addEventListener('click', open);
        $('accountClose').addEventListener('click', close);
        $('accountBackdrop').addEventListener('click', close);
        $('accountModeToggle').addEventListener('click', () => { state.mode = state.mode === 'login' ? 'register' : 'login'; clearError(); render(); });
        $('accountForm').addEventListener('submit', async (event) => {
            event.preventDefault();
            try { if (state.mode === 'register') await register(formValues()); else await login(formValues()); }
            catch (err) { showError(err); }
        });
        $('accountUnlockForm').addEventListener('submit', async (event) => {
            event.preventDefault();
            try { await unlock($('accountUnlockSecret').value); }
            catch (err) { showError(err); }
        });
        $('accountLogoutBtn').addEventListener('click', () => logout().catch(showError));
        $('accountDisableBtn').addEventListener('click', () => disable().catch(showError));
        $('accountAutoSync').addEventListener('change', (event) => setAutoSync(event.target.checked));
        $('accountSyncNow').addEventListener('click', () => { if (isUnlocked()) onSync(); else open(); });
        $('accountRecoveryDone').addEventListener('click', recoveryDone);
        $('accountRecoveryDownload').addEventListener('click', downloadRecovery);
        document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && $('accountModal').classList.contains('active')) { clearSecrets(); close(); } });
        render();
    }
    function init(options = {}) {
        onChange = options.onChange || (() => {});
        onSync = options.onSync || (() => {});
        wire();
        return api;
    }
    async function restore() {
        wire();
        // A saved server address is not consent to re-enable E2EE. In particular,
        // an offline Disable must stay disabled even if its old cookie still works.
        if (!state.enabled) { render(); return status(); }
        try {
            const result = await request('/auth/me', { timeout: 6000 });
            setAuthenticated(result.data);
            if (!state.envelope) clearAuth();
        } catch (err) {
            if (err.status === 401 || !state.enabled) clearAuth();
            else { state.dek = null; state.activated = false; }
        }
        render(); notify();
        return status();
    }
    function open() { wire(); clearError(); render(); $('accountModal').classList.add('active'); }
    function close() { clearSecrets(); const modal = $('accountModal'); if (modal) modal.classList.remove('active'); }

    const api = {
        init, restore, open, close, isEnabled, isUnlocked, getStatus: status,
        getAutoSync, setAutoSync, uploadSnapshot, downloadSnapshot, encryptExport, decryptExport,
        logout, disable,
        getServerUrl: () => state.serverUrl
    };
    root.RemminAccount = api;
})(typeof window !== 'undefined' ? window : globalThis);
