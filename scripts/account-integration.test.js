'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { webcrypto } = require('crypto');
const { createAccountServer } = require('./remmin-account-server.js');

class Element {
    constructor(id) {
        this.id = id;
        this.value = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.textContent = '';
        this.title = '';
        this.handlers = {};
        this.attributes = {};
        this.classes = new Set();
        this.classList = {
            add: (name) => this.classes.add(name),
            remove: (name) => this.classes.delete(name),
            contains: (name) => this.classes.has(name),
            toggle: (name, force) => { if (force === undefined ? !this.classes.has(name) : force) this.classes.add(name); else this.classes.delete(name); }
        };
    }
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
    setAttribute(name, value) { this.attributes[name] = value; }
    async fire(type, event = {}) { for (const fn of this.handlers[type] || []) await fn({ preventDefault() {}, target: this, ...event }); }
}

const ids = [
    'loginBtn', 'loginBtnLabel', 'accountModal', 'accountClose', 'accountBackdrop', 'accountTitle',
    'accountStatus', 'accountError', 'accountLoggedOut', 'accountLoggedIn', 'accountRecovery',
    'accountForm', 'accountServerUrl', 'accountEmail', 'accountPassword', 'accountSecret',
    'accountSecretRepeat', 'accountSecretRepeatRow', 'accountSecretLabel', 'accountModeToggle',
    'accountSubmit', 'accountUnlockForm', 'accountUnlockSecret', 'accountUnlockBtn', 'accountActions',
    'accountAutoSync', 'accountSyncNow', 'accountLogoutBtn', 'accountDisableBtn', 'accountDisableRow', 'accountRecoveryKey',
    'accountRecoveryDone', 'accountRecoveryDownload'
];

async function startBackend(t) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remmin-account-integration-'));
    const server = createAccountServer({ dataDir, allowOrigins: ['http://localhost:8080'], rateLimit: { windowMs: 60000, max: 1000 } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(async () => {
        await new Promise((resolve) => { server.close(resolve); if (server.closeAllConnections) server.closeAllConnections(); });
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    return { server, dataDir, base: `http://127.0.0.1:${server.address().port}` };
}

function installBrowser(base) {
    const elements = new Map(ids.map((id) => [id, new Element(id)]));
    const storage = new Map();
    const cookie = { value: '' };
    const document = {
        activeElement: null,
        getElementById: (id) => elements.get(id) || null,
        addEventListener() {},
        createElement: () => new Element('created'),
        body: new Element('body')
    };
    const localStorage = {
        getItem: (key) => storage.has(key) ? storage.get(key) : null,
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key)
    };
    const window = {
        crypto: webcrypto,
        btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
        atob: (value) => Buffer.from(value, 'base64').toString('binary'),
        location: { protocol: 'http:', href: 'http://localhost:8080/' },
        dispatchEvent() {},
        confirm: () => true
    };
    global.window = window;
    global.document = document;
    global.localStorage = localStorage;
    const nativeFetch = global.fetch;
    let offline = false;
    global.fetch = async (url, options = {}) => {
        if (offline) throw new Error('offline');
        const headers = { ...(options.headers || {}) };
        headers.origin = 'http://localhost:8080';
        if (cookie.value) headers.cookie = cookie.value;
        const response = await nativeFetch(url, { ...options, headers });
        const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
        for (const item of setCookies) {
            const pair = item.split(';')[0];
            if (pair.startsWith('remmin_session=')) {
                const value = pair.slice(pair.indexOf('=') + 1);
                cookie.value = !value || /(?:^|;)\s*Max-Age=0(?:;|$)/i.test(item) ? '' : pair;
            }
        }
        return response;
    };
    const E = require('../e2ee.js');
    window.RemminE2EE = E;
    require('../account.js');
    return { window, elements, storage, cookie, account: window.RemminAccount, setOffline(value) { offline = !!value; } };
}

async function submitForm(elements, mode, base, email, password, secret) {
    const toggle = elements.get('accountModeToggle');
    const current = elements.get('accountSubmit').textContent === 'Create account' ? 'register' : 'login';
    if (current !== mode) await toggle.fire('click');
    elements.get('accountServerUrl').value = base;
    elements.get('accountEmail').value = email;
    elements.get('accountPassword').value = password;
    elements.get('accountSecret').value = secret;
    elements.get('accountSecretRepeat').value = secret;
    await elements.get('accountForm').fire('submit');
    assert.equal(elements.get('accountError').textContent, '', elements.get('accountError').textContent);
}

test('real account client and backend complete an encrypted round trip', async (t) => {
    const backend = await startBackend(t);
    const browser = installBrowser(backend.base);
    const { account, elements, dataDir } = { ...browser, dataDir: backend.dataDir };
    account.init({ onChange() {}, onSync() {} });
    await account.restore();

    const email = 'person@example.com';
    const password = 'login password 123';
    const secret = 'encryption passphrase 456';
    await submitForm(elements, 'register', backend.base, email, password, secret);
    assert.equal(account.getStatus().pendingRecovery, true);
    assert.equal(account.isUnlocked(), false);
    const recovery = elements.get('accountRecoveryKey').value;
    assert.ok(recovery.startsWith('REMMIN-RECOVERY-'));
    await elements.get('accountRecoveryDone').fire('click');
    assert.equal(account.isUnlocked(), true);

    const plaintext = JSON.stringify({ app: 'Remmin', notes: [{ id: 'n1', title: 'secret note' }], folders: [] });
    const etag = await account.uploadSnapshot(new Blob([plaintext]), null);
    assert.ok(etag);
    const downloaded = await account.downloadSnapshot(null);
    assert.equal(await downloaded.blob.text(), plaintext);
    const unchanged = await account.downloadSnapshot(etag);
    assert.equal(unchanged.unchanged, true);

    const exported = await account.encryptExport(new Blob([plaintext]));
    const exportText = await exported.text();
    assert.ok(exportText.includes('remmin-e2ee-export'));
    assert.ok(!exportText.includes('secret note'));
    const imported = await account.decryptExport(exportText);
    assert.equal(await imported.text(), plaintext);
    const wrongAccount = JSON.parse(exportText);
    const wrongHeader = JSON.parse(wrongAccount.header);
    wrongHeader.accountId = webcrypto.randomUUID();
    wrongAccount.header = JSON.stringify(wrongHeader);
    await assert.rejects(account.decryptExport(JSON.stringify(wrongAccount)), (err) => err.code === 'E2EE_DECRYPT');

    const files = [];
    const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, entry.name); if (entry.isDirectory()) walk(p); else files.push(p); } };
    walk(dataDir);
    for (const file of files) {
        const content = fs.readFileSync(file, 'utf8');
        assert.ok(!content.includes('secret note'), `${file} contains plaintext`);
        assert.ok(!content.includes(secret), `${file} contains the encryption passphrase`);
        assert.ok(!content.includes(password), `${file} contains the login password`);
    }

    await account.logout();
    assert.equal(account.isEnabled(), true);
    assert.equal(account.isUnlocked(), false);
    await assert.rejects(account.downloadSnapshot(null), /unlock/);
    await submitForm(elements, 'login', backend.base, email, password, secret);
    assert.equal(account.isUnlocked(), true);
    const afterLogin = await account.downloadSnapshot(null);
    assert.equal(await afterLogin.blob.text(), plaintext);
    assert.equal(elements.get('accountDisableRow').hidden, false);

    // Disabling while offline must survive a restart even though the old cookie
    // could not be revoked and would still authenticate /auth/me.
    browser.setOffline(true);
    await account.disable();
    assert.equal(account.isEnabled(), false);
    assert.equal(elements.get('accountDisableRow').hidden, true);
    assert.equal(browser.storage.get('remmin.account.enabled'), '0');
    assert.ok(browser.cookie.value);
    browser.setOffline(false);
    await account.restore();
    assert.equal(account.isEnabled(), false);
    assert.equal(account.getStatus().authenticated, false);
    assert.equal(browser.storage.get('remmin.account.enabled'), '0');

    // Legacy API registration can still create an account without a key. Login
    // must return to the logged-out form, keep legacy sync paused, and offer Disable.
    const legacyEmail = 'legacy@example.com';
    const legacyResponse = await global.fetch(`${backend.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remmin-Client': 'remmin-web' },
        body: JSON.stringify({ email: legacyEmail, password })
    });
    assert.equal(legacyResponse.status, 201);
    assert.equal((await legacyResponse.json()).keyEnvelope, null);
    elements.get('accountServerUrl').value = backend.base;
    elements.get('accountEmail').value = legacyEmail;
    elements.get('accountPassword').value = password;
    elements.get('accountSecret').value = secret;
    await elements.get('accountForm').fire('submit');
    assert.match(elements.get('accountError').textContent, /no encryption key envelope/);
    assert.equal(account.getStatus().authenticated, false);
    assert.equal(account.isEnabled(), true);
    assert.equal(elements.get('accountLoggedOut').hidden, false);
    assert.equal(elements.get('accountUnlockForm').hidden, true);
    assert.equal(elements.get('accountDisableRow').hidden, false);
    await account.restore();
    assert.equal(account.getStatus().authenticated, false);
    assert.equal(account.isEnabled(), true);
    assert.equal(elements.get('accountDisableRow').hidden, false);
    await account.disable();
    assert.equal(account.isEnabled(), false);
});
