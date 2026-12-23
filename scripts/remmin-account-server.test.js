/*
 * Tests for scripts/remmin-account-server.js.
 *
 *   node --test scripts/remmin-account-server.test.js
 *
 * Uses only Node 18+ built-ins: node:test, temp dirs under os.tmpdir() (never the
 * tracked source tree), ephemeral ports (listen(0)) and global fetch with
 * manually handled cookies.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { createAccountServer } = require('./remmin-account-server.js');

const ORIGIN = 'http://localhost:8788';
const EVIL_ORIGIN = 'https://evil.example';
const PASSWORD = 'correct horse battery staple';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function startServer(options = {}) {
    const dataDir = options.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'remmin-account-test-'));
    const ownsDir = !options.dataDir;
    const server = createAccountServer({
        allowOrigins: [ORIGIN, 'https://app.example.com'],
        rateLimit: { windowMs: 60_000, max: 1000 }, // high by default; specific tests override
        ...options,
        dataDir,
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
        server,
        dataDir,
        base,
        async close() {
            await new Promise((resolve) => {
                server.close(resolve);
                if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            });
            if (ownsDir) fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

// Minimal fetch client with a manually managed cookie jar (no cookie store in fetch).
class Client {
    constructor(base, defaults = {}) {
        this.base = base;
        this.origin = defaults.origin === undefined ? ORIGIN : defaults.origin;
        this.clientHeader = defaults.clientHeader === undefined ? true : defaults.clientHeader;
        this.cookie = '';
    }

    async req(method, reqPath, { body, rawBody, headers = {}, origin, clientHeader } = {}) {
        const h = { ...headers };
        const useOrigin = origin === undefined ? this.origin : origin;
        const useClientHeader = clientHeader === undefined ? this.clientHeader : clientHeader;
        if (useOrigin) h.origin = useOrigin;
        if (useClientHeader && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) h['x-remmin-client'] = 'remmin-web';
        if (this.cookie) h.cookie = this.cookie;
        let payload;
        if (rawBody !== undefined) payload = rawBody;
        else if (body !== undefined) {
            payload = JSON.stringify(body);
            if (!h['content-type']) h['content-type'] = 'application/json';
        }
        const res = await fetch(this.base + reqPath, { method, headers: h, body: payload });
        const setCookies = typeof res.headers.getSetCookie === 'function'
            ? res.headers.getSetCookie()
            : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
        for (const sc of setCookies) {
            const pair = sc.split(';')[0];
            const eq = pair.indexOf('=');
            if (eq < 0) continue;
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            if (name !== 'remmin_session') continue;
            if (value === '' || /(?:^|;)\s*Max-Age=0(?:;|$)/i.test(sc)) this.cookie = '';
            else this.cookie = `${name}=${value}`;
        }
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, headers: res.headers, text, json };
    }

    get(p, opts) { return this.req('GET', p, opts); }
    post(p, body, opts) { return this.req('POST', p, { ...opts, body }); }
    put(p, body, opts) { return this.req('PUT', p, { ...opts, body }); }
}

async function registerClient(ctx, email = 'user@example.com', password = PASSWORD) {
    const client = new Client(ctx.base);
    const res = await client.post('/api/auth/register', { email, password });
    assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.json)}`);
    return { client, user: res.json.user };
}

const b64 = (n) => crypto.randomBytes(n).toString('base64');

function makeKeyEnvelope(uid, keyId = crypto.randomUUID()) {
    return {
        format: 'remmin-key-envelope',
        version: 1,
        accountId: uid,
        keyId,
        kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt: b64(16) },
        wrap: { iv: b64(12), ciphertext: b64(48) },
        recovery: { iv: b64(12), ciphertext: b64(48) },
    };
}

// plaintextBytes of plaintext + 16-byte GCM tag, as the client would produce.
function makeChunk(index, plaintextBytes) {
    return {
        format: 'remmin-e2ee-chunk',
        version: 1,
        index,
        iv: b64(12),
        ciphertext: b64(plaintextBytes + 16),
    };
}

function makeManifest(headerObj, chunks) {
    return {
        format: 'remmin-e2ee-manifest',
        version: 1,
        header: typeof headerObj === 'string' ? headerObj : JSON.stringify(headerObj),
        chunks,
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('health, 404, security headers and module export', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());

    const res = await fetch(`${ctx.base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('access-control-allow-origin'), null); // never '*'

    assert.equal((await fetch(`${ctx.base}/nope`)).status, 404);

    // Requiring the module must not start listening; createAccountServer returns
    // an unlistened server for tests (the rate-limit sweeper is unref'd).
    const extra = createAccountServer({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'remmin-acct-export-')),
        allowOrigins: [ORIGIN],
    });
    assert.equal(extra.listening, false);
    assert.equal(extra.config.port, 8788); // default local port
    assert.equal(extra.config.requestTimeoutMs, 300000);
    assert.equal(extra.requestTimeout, 300000);
});

test('CORS is exact-origin credentialed; mutations need X-Remmin-Client', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());

    // Preflight from an allowed origin.
    let res = await fetch(`${ctx.base}/api/auth/login`, {
        method: 'OPTIONS',
        headers: {
            origin: ORIGIN,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type,x-remmin-client',
        },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    assert.notEqual(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-headers') || '', /x-remmin-client/i);

    // Preflight from a disallowed origin.
    res = await fetch(`${ctx.base}/api/auth/login`, {
        method: 'OPTIONS',
        headers: { origin: EVIL_ORIGIN, 'access-control-request-method': 'POST' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('access-control-allow-origin'), null);

    const client = new Client(ctx.base);
    // Mutation with a disallowed Origin -> 403.
    res = await client.post('/api/auth/register', { email: 'a@b.co', password: PASSWORD }, { origin: EVIL_ORIGIN });
    assert.equal(res.status, 403);
    // Mutation without the X-Remmin-Client header -> 403.
    res = await client.post('/api/auth/register', { email: 'a@b.co', password: PASSWORD }, { clientHeader: false });
    assert.equal(res.status, 403);
    // Reads from a disallowed origin are refused too.
    res = await client.get('/api/auth/me', { origin: EVIL_ORIGIN });
    assert.equal(res.status, 403);
    // Non-browser client: no Origin header at all, but with the client header -> allowed.
    res = await client.post('/api/auth/register', { email: 'a@b.co', password: PASSWORD }, { origin: null });
    assert.equal(res.status, 201);
    // Allowed origin gets exact ACAO + credentials on actual responses.
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
});

test('all /api routes except register/login require a session', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const client = new Client(ctx.base); // no cookie
    const gen = crypto.randomUUID();
    const id = crypto.randomUUID();
    const cases = [
        ['GET', '/api/auth/me'],
        ['POST', '/api/auth/logout'],
        ['GET', '/api/account/key'],
        ['PUT', '/api/account/key'],
        ['GET', '/api/sync/manifest'],
        ['PUT', '/api/sync/manifest'],
        ['GET', `/api/sync/chunks/${gen}/${id}`],
        ['PUT', `/api/sync/chunks/${gen}/${id}`],
    ];
    for (const [method, p] of cases) {
        const res = await client.req(method, p, { body: method === 'GET' ? undefined : {} });
        assert.equal(res.status, 401, `${method} ${p} -> ${res.status}`);
    }
});

test('register, me, login, logout, rotation and revocation', async (t) => {
    const ctx = await startServer({ sessionRotation: true });
    t.after(() => ctx.close());
    const client = new Client(ctx.base);

    // Weak password / bad email.
    let res = await client.post('/api/auth/register', { email: 'user@example.com', password: 'short' });
    assert.equal(res.status, 400);
    res = await client.post('/api/auth/register', { email: 'not-an-email', password: PASSWORD });
    assert.equal(res.status, 400);

    // Register normalizes the email.
    res = await client.post('/api/auth/register', { email: '  User@Example.COM ', password: PASSWORD });
    assert.equal(res.status, 201);
    assert.equal(res.json.user.email, 'user@example.com');
    assert.ok(res.json.user.id);
    assert.equal(res.json.keyEnvelope, null);
    assert.equal(res.json.keyEtag, null);
    const setCookie = res.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /Max-Age=\d+/);
    assert.doesNotMatch(setCookie, /Secure/);
    const uid = res.json.user.id;

    // Duplicate email in any case -> 409.
    res = await client.post('/api/auth/register', { email: 'USER@example.com', password: PASSWORD });
    assert.equal(res.status, 409);

    // me returns the sanitized user.
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 200);
    assert.equal(res.json.user.id, uid);
    assert.equal(res.json.user.email, 'user@example.com');
    assert.equal(res.json.user.scrypt, undefined);
    assert.equal(res.json.user.password, undefined);
    assert.equal(res.json.user.hash, undefined);

    // Sessions in memory hold only SHA-256 hashes of the token, never the token.
    const token = client.cookie.slice(client.cookie.indexOf('=') + 1);
    const hashes = [...ctx.server.sessions.keys()];
    assert.ok(hashes.length >= 1);
    assert.ok(hashes.every((h) => /^[0-9a-f]{64}$/.test(h)));
    assert.ok(!hashes.includes(token));
    assert.ok(hashes.includes(crypto.createHash('sha256').update(token).digest('hex')));

    // Logout revokes the session and clears the cookie.
    res = await client.post('/api/auth/logout');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true });
    assert.equal(client.cookie, '');
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 401);

    // Wrong password and unknown email: same status and same message.
    res = await client.post('/api/auth/login', { email: 'user@example.com', password: 'wrong wrong wrong' });
    assert.equal(res.status, 401);
    const wrongMessage = res.json.error;
    res = await client.post('/api/auth/login', { email: 'nobody@example.com', password: PASSWORD });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, wrongMessage);

    // Login works with a different email case and sets a fresh cookie.
    res = await client.post('/api/auth/login', { email: 'USER@EXAMPLE.COM', password: PASSWORD });
    assert.equal(res.status, 200);
    assert.equal(res.json.user.id, uid);
    const cookieAfterLogin = client.cookie;
    assert.ok(cookieAfterLogin.startsWith('remmin_session='));

    // Rotation: an authenticated response sets a new cookie and revokes the old token.
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 200);
    const cookieAfterMe = client.cookie;
    assert.notEqual(cookieAfterMe, cookieAfterLogin);
    client.cookie = cookieAfterLogin; // replay the rotated-out cookie
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 401);
    client.cookie = cookieAfterMe;
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 200);

    // Tampered cookie -> 401.
    client.cookie = `remmin_session=${crypto.randomBytes(32).toString('base64url')}`;
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 401);
});

test('atomic registration publishes the account and wrapped key together', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const client = new Client(ctx.base);
    const uid = crypto.randomUUID();
    const envelope = makeKeyEnvelope(uid);

    let res = await client.post('/api/auth/register', {
        email: 'atomic@example.com', password: PASSWORD, accountId: uid, keyEnvelope: envelope
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.user.id, uid);
    assert.deepEqual(res.json.keyEnvelope, envelope);
    assert.ok(res.json.keyEtag);
    assert.equal(fs.existsSync(path.join(ctx.dataDir, 'accounts', uid, 'account.json')), true);
    assert.equal(fs.existsSync(path.join(ctx.dataDir, 'accounts', uid, 'key.json')), true);

    res = await client.get('/api/auth/me');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keyEnvelope, envelope);
    await client.post('/api/auth/logout');
    res = await client.post('/api/auth/login', { email: 'atomic@example.com', password: PASSWORD });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keyEnvelope, envelope);

    const other = new Client(ctx.base);
    res = await other.post('/api/auth/register', {
        email: 'duplicate-id@example.com', password: PASSWORD, accountId: uid, keyEnvelope: makeKeyEnvelope(uid)
    });
    assert.equal(res.status, 409);

    const rejectedUid = crypto.randomUUID();
    res = await other.post('/api/auth/register', {
        email: 'mismatched@example.com', password: PASSWORD,
        accountId: rejectedUid, keyEnvelope: makeKeyEnvelope(crypto.randomUUID())
    });
    assert.equal(res.status, 400);
    assert.equal(fs.existsSync(path.join(ctx.dataDir, 'accounts', rejectedUid)), false);
    res = await other.post('/api/auth/register', {
        email: 'incomplete@example.com', password: PASSWORD, accountId: crypto.randomUUID()
    });
    assert.equal(res.status, 400);
    res = await other.post('/api/auth/register', {
        email: 'null-key@example.com', password: PASSWORD, accountId: rejectedUid, keyEnvelope: null
    });
    assert.equal(res.status, 400);
    assert.equal(fs.existsSync(path.join(ctx.dataDir, 'accounts', rejectedUid)), false);
    res = await other.get('/health');
    assert.equal(res.status, 200);
});

test('auth rate limiting answers 429', async (t) => {
    const ctx = await startServer({ rateLimit: { windowMs: 60_000, max: 3 } });
    t.after(() => ctx.close());
    const client = new Client(ctx.base);
    for (let i = 0; i < 3; i++) {
        const res = await client.post('/api/auth/login', { email: 'nobody@example.com', password: PASSWORD });
        assert.equal(res.status, 401);
    }
    const res = await client.post('/api/auth/login', { email: 'nobody@example.com', password: PASSWORD });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
});

test('key envelope: validation, put/get, If-Match and ETags', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const { client, user } = await registerClient(ctx);
    const uid = user.id;

    let res = await client.get('/api/account/key');
    assert.equal(res.status, 404);

    const valid = makeKeyEnvelope(uid);
    const badCases = [
        { ...valid, format: 'other' },
        { ...valid, version: 2 },
        { ...valid, accountId: crypto.randomUUID() },
        { ...valid, keyId: 'not-a-uuid' },
        { ...valid, kdf: { ...valid.kdf, name: 'scrypt' } },
        { ...valid, kdf: { ...valid.kdf, hash: 'SHA-1' } },
        { ...valid, kdf: { ...valid.kdf, iterations: 599999 } },
        { ...valid, kdf: { ...valid.kdf, iterations: 2000001 } },
        { ...valid, kdf: { ...valid.kdf, salt: b64(8) } },
        { ...valid, kdf: { ...valid.kdf, salt: b64(65) } },
        { ...valid, kdf: { ...valid.kdf, salt: '!!!not-base64!!!' } },
        { ...valid, wrap: { ...valid.wrap, iv: b64(16) } },
        { ...valid, wrap: { ...valid.wrap, ciphertext: b64(47) } },
        { ...valid, recovery: undefined },
    ];
    for (const body of badCases) {
        res = await client.put('/api/account/key', body);
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 100)}`);
    }

    // Valid envelope.
    res = await client.put('/api/account/key', valid);
    assert.equal(res.status, 200);
    const etag1 = res.headers.get('etag');
    assert.ok(etag1);
    assert.equal(res.json.keyEtag, etag1);

    res = await client.get('/api/account/key');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, valid);
    assert.equal(res.headers.get('etag'), etag1);

    // auth/me carries the envelope + etag.
    res = await client.get('/api/auth/me');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keyEnvelope, valid);
    assert.equal(res.json.keyEtag, etag1);

    // Conditional GET.
    res = await client.get('/api/account/key', { headers: { 'if-none-match': etag1 } });
    assert.equal(res.status, 304);

    // Replacing requires If-Match (428 missing, 412 stale, 200 match).
    const valid2 = makeKeyEnvelope(uid);
    res = await client.put('/api/account/key', valid2);
    assert.equal(res.status, 428);
    res = await client.put('/api/account/key', valid2, { headers: { 'if-match': '"stale"' } });
    assert.equal(res.status, 412);
    res = await client.put('/api/account/key', valid2, { headers: { 'if-match': etag1 } });
    assert.equal(res.status, 200);
    const etag2 = res.headers.get('etag');
    assert.notEqual(etag2, etag1);

    res = await client.get('/api/account/key');
    assert.deepEqual(res.json, valid2);
    res = await client.get('/api/account/key', { headers: { 'if-none-match': etag1 } });
    assert.equal(res.status, 200); // old etag no longer matches: 200, not 304

    // Extra fields are dropped: nothing raw is stored.
    const withExtra = { ...makeKeyEnvelope(uid), note: 'hello', password: 'secret-password-123' };
    res = await client.put('/api/account/key', withExtra, { headers: { 'if-match': etag2 } });
    assert.equal(res.status, 200);
    res = await client.get('/api/account/key');
    assert.equal(res.json.note, undefined);
    assert.equal(res.json.password, undefined);
    assert.equal(res.json.format, 'remmin-key-envelope');

    // Body cap (32 KiB for key envelopes).
    res = await client.put('/api/account/key', undefined, {
        rawBody: 'x'.repeat(40 * 1024),
        headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 413);
});

test('sync chunks and manifest round trip with ETags', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const { client, user } = await registerClient(ctx);
    const uid = user.id;

    const key = makeKeyEnvelope(uid);
    let res = await client.put('/api/account/key', key);
    assert.equal(res.status, 200);
    const keyId = key.keyId;

    const generation = crypto.randomUUID();
    const id0 = crypto.randomUUID();
    const id1 = crypto.randomUUID();
    const chunkSize = 1024;
    const chunk0 = makeChunk(0, 1024); // full chunk: 1024 plaintext + 16 tag
    const chunk1 = makeChunk(1, 100); // last chunk: 100 plaintext + 16 tag
    const plaintextSize = 1024 + 100;

    res = await client.get('/api/sync/manifest');
    assert.equal(res.status, 404);

    // Upload chunks.
    res = await client.put(`/api/sync/chunks/${generation}/${id0}`, chunk0);
    assert.equal(res.status, 200);
    res = await client.put(`/api/sync/chunks/${generation}/${id1}`, chunk1);
    assert.equal(res.status, 200);

    // GET chunk returns the stored ciphertext JSON (+ ETag, 304 support).
    res = await client.get(`/api/sync/chunks/${generation}/${id0}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, chunk0);
    const chunkEtag = res.headers.get('etag');
    assert.ok(chunkEtag);
    res = await client.get(`/api/sync/chunks/${generation}/${id0}`, { headers: { 'if-none-match': chunkEtag } });
    assert.equal(res.status, 304);

    // Path segments must be UUIDs (no traversal).
    res = await client.put(`/api/sync/chunks/not-a-uuid/${id0}`, chunk0);
    assert.equal(res.status, 400);
    res = await client.put(`/api/sync/chunks/${generation}/..%2F..%2Fevil`, chunk0);
    assert.equal(res.status, 400);
    res = await client.get(`/api/sync/chunks/${generation}/${crypto.randomUUID()}`);
    assert.equal(res.status, 404);

    // Manifest with an exact header string.
    const headerObj = {
        format: 'remmin-e2ee',
        version: 1,
        purpose: 'sync',
        accountId: uid,
        keyId,
        generation,
        chunkSize,
        chunkCount: 2,
        plaintextSize,
    };
    const headerString = JSON.stringify(headerObj);
    const manifest = makeManifest(headerString, [{ index: 0, id: id0 }, { index: 1, id: id1 }]);

    res = await client.put('/api/sync/manifest', manifest);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const etag1 = res.headers.get('etag');
    assert.ok(etag1);
    assert.equal(res.json.etag, etag1);

    res = await client.get('/api/sync/manifest');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('etag'), etag1);
    assert.equal(res.json.header, headerString); // exact header string preserved
    assert.deepEqual(res.json.chunks, manifest.chunks);

    // If-None-Match -> 304.
    res = await client.get('/api/sync/manifest', { headers: { 'if-none-match': etag1 } });
    assert.equal(res.status, 304);

    // Stale If-Match -> 412.
    res = await client.put('/api/sync/manifest', manifest, { headers: { 'if-match': '"stale"' } });
    assert.equal(res.status, 412);

    // Second generation, replaced with a matching If-Match.
    const generation2 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    res = await client.put(`/api/sync/chunks/${generation2}/${id2}`, makeChunk(0, 500));
    assert.equal(res.status, 200);
    const header2 = JSON.stringify({ ...headerObj, generation: generation2, chunkCount: 1, plaintextSize: 500 });
    const manifest2 = makeManifest(header2, [{ index: 0, id: id2 }]);
    res = await client.put('/api/sync/manifest', manifest2, { headers: { 'if-match': etag1 } });
    assert.equal(res.status, 200);
    const etag2 = res.headers.get('etag');
    assert.notEqual(etag2, etag1);

    // previous.json preserves the first manifest; current.json holds the new one.
    const manifestDir = path.join(ctx.dataDir, 'accounts', uid, 'sync', 'manifest');
    const previous = JSON.parse(fs.readFileSync(path.join(manifestDir, 'previous.json'), 'utf8'));
    assert.equal(previous.header, headerString);
    const current = JSON.parse(fs.readFileSync(path.join(manifestDir, 'current.json'), 'utf8'));
    assert.equal(current.header, header2);
    res = await client.get('/api/sync/manifest');
    assert.equal(res.json.header, header2);

    // Replacing an existing manifest requires a matching If-Match.
    res = await client.put('/api/sync/manifest', manifest2);
    assert.equal(res.status, 428);
    res = await client.put('/api/sync/manifest', manifest2, { headers: { 'if-match': etag2 } });
    assert.equal(res.status, 200);

    // A failed chunk upload must not alter the current manifest.
    const badChunk = { ...makeChunk(0, 10), iv: b64(16) };
    res = await client.put(`/api/sync/chunks/${generation2}/${crypto.randomUUID()}`, badChunk);
    assert.equal(res.status, 400);
    res = await client.get('/api/sync/manifest');
    assert.equal(res.headers.get('etag'), etag2);
    assert.equal(res.json.header, header2);

    // Old generations are not deleted in v1.
    res = await client.get(`/api/sync/chunks/${generation}/${id0}`);
    assert.equal(res.status, 200);
});

test('manifest validation rejects tampered input', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const { client, user } = await registerClient(ctx);
    const uid = user.id;

    const generation = crypto.randomUUID();
    const someId = crypto.randomUUID();
    const baseHeader = {
        format: 'remmin-e2ee',
        version: 1,
        purpose: 'sync',
        accountId: uid,
        keyId: crypto.randomUUID(),
        generation,
        chunkSize: 1024,
        chunkCount: 1,
        plaintextSize: 100,
    };

    // No key enrolled yet -> 409.
    let res = await client.put('/api/sync/manifest', makeManifest(baseHeader, [{ index: 0, id: someId }]));
    assert.equal(res.status, 409);

    // Enroll a key and upload one valid chunk to reference.
    const key = makeKeyEnvelope(uid);
    res = await client.put('/api/account/key', key);
    assert.equal(res.status, 200);
    const goodHeader = { ...baseHeader, keyId: key.keyId };
    res = await client.put(`/api/sync/chunks/${generation}/${someId}`, makeChunk(0, 100));
    assert.equal(res.status, 200);

    const validChunks = [{ index: 0, id: someId }];
    const expect400 = async (manifest, label) => {
        const r = await client.put('/api/sync/manifest', manifest);
        assert.equal(r.status, 400, `${label}: got ${r.status} ${JSON.stringify(r.json)}`);
    };

    await expect400({ ...makeManifest(goodHeader, validChunks), format: 'wrong' }, 'manifest format');
    await expect400({ ...makeManifest(goodHeader, validChunks), version: 2 }, 'manifest version');
    await expect400({ format: 'remmin-e2ee-manifest', version: 1, header: 42, chunks: validChunks }, 'header not a string');
    await expect400({ format: 'remmin-e2ee-manifest', version: 1, header: '{nope', chunks: validChunks }, 'header invalid JSON');
    await expect400(makeManifest({ ...goodHeader, version: 2 }, validChunks), 'header version');
    await expect400(makeManifest({ ...goodHeader, purpose: 'backup' }, validChunks), 'header purpose');
    await expect400(makeManifest({ ...goodHeader, accountId: crypto.randomUUID() }, validChunks), 'header accountId');
    await expect400(makeManifest({ ...goodHeader, keyId: crypto.randomUUID() }, validChunks), 'header keyId binding');
    await expect400(makeManifest({ ...goodHeader, generation: 'not-a-uuid' }, validChunks), 'header generation');
    await expect400(makeManifest({ ...goodHeader, chunkSize: 3 * 1024 * 1024 + 1 }, validChunks), 'chunkSize cap');
    await expect400(makeManifest({ ...goodHeader, chunkCount: 2 }, validChunks), 'chunkCount vs chunks length');
    await expect400(makeManifest({ ...goodHeader, plaintextSize: 5000 }, validChunks), 'plaintextSize > chunkCount*chunkSize');
    await expect400(makeManifest({ ...goodHeader, plaintextSize: 0 }, validChunks), 'plaintextSize too small');
    await expect400(makeManifest(goodHeader, [{ index: 1, id: someId }]), 'non-sequential index');
    await expect400(makeManifest(goodHeader, [{ index: 0, id: 'not-a-uuid' }]), 'chunk id not a UUID');
    await expect400(makeManifest(goodHeader, [{ index: 0, id: crypto.randomUUID() }]), 'chunk not uploaded');
    await expect400(
        makeManifest({ ...goodHeader, chunkCount: 2, plaintextSize: 1100 }, [{ index: 0, id: someId }, { index: 1, id: someId }]),
        'duplicate chunk id',
    );

    // Chunk record index must match the manifest entry.
    const weirdId = crypto.randomUUID();
    res = await client.put(`/api/sync/chunks/${generation}/${weirdId}`, makeChunk(7, 100));
    assert.equal(res.status, 200);
    await expect400(makeManifest(goodHeader, [{ index: 0, id: weirdId }]), 'chunk index mismatch');

    // Chunk larger than chunkSize allows (ciphertext 2016 > 1024 + 16).
    const bigId = crypto.randomUUID();
    res = await client.put(`/api/sync/chunks/${generation}/${bigId}`, makeChunk(0, 2000));
    assert.equal(res.status, 200);
    await expect400(makeManifest(goodHeader, [{ index: 0, id: bigId }]), 'chunk exceeds chunkSize');

    // A corrupted on-disk record is a client error, not an event-loop exception.
    const nullId = crypto.randomUUID();
    res = await client.put(`/api/sync/chunks/${generation}/${nullId}`, makeChunk(0, 100));
    assert.equal(res.status, 200);
    fs.writeFileSync(path.join(ctx.dataDir, 'accounts', uid, 'generations', generation, `${nullId}.json`), 'null\n');
    await expect400(makeManifest(goodHeader, [{ index: 0, id: nullId }]), 'null chunk record');

    // ...and the valid manifest is accepted.
    res = await client.put('/api/sync/manifest', makeManifest(goodHeader, validChunks));
    assert.equal(res.status, 200);
});

test('plaintext cap is configurable', async (t) => {
    const ctx = await startServer({ maxPlaintextBytes: 1500 });
    t.after(() => ctx.close());
    const { client, user } = await registerClient(ctx);
    const key = makeKeyEnvelope(user.id);
    let res = await client.put('/api/account/key', key);
    assert.equal(res.status, 200);
    const header = {
        format: 'remmin-e2ee',
        version: 1,
        purpose: 'sync',
        accountId: user.id,
        keyId: key.keyId,
        generation: crypto.randomUUID(),
        chunkSize: 1024,
        chunkCount: 2,
        plaintextSize: 2000, // over the 1500-byte cap, but within chunkCount*chunkSize
    };
    res = await client.put('/api/sync/manifest', makeManifest(header, []));
    assert.equal(res.status, 400);
    assert.match(res.json.error, /plaintextSize/);
});

test('body limits, malformed JSON and chunk record validation', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const client = new Client(ctx.base);

    // Malformed / non-object JSON.
    let res = await client.post('/api/auth/register', undefined, {
        rawBody: '{not json',
        headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 400);
    res = await client.post('/api/auth/register', undefined, {
        rawBody: '[1,2,3]',
        headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 400);
    // Auth body cap (64 KiB).
    res = await client.post('/api/auth/register', undefined, {
        rawBody: `"${'x'.repeat(70 * 1024)}"`,
        headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 413);

    const { client: authed } = await registerClient(ctx, 'caps@example.com');

    // Chunk body cap: ciphertext far above 3 MiB + tag -> 413.
    const hugeChunk = JSON.stringify({
        format: 'remmin-e2ee-chunk',
        version: 1,
        index: 0,
        iv: b64(12),
        ciphertext: b64(Math.floor(3.5 * 1024 * 1024)),
    });
    res = await authed.put(`/api/sync/chunks/${crypto.randomUUID()}/${crypto.randomUUID()}`, undefined, {
        rawBody: hugeChunk,
        headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 413);

    // Ciphertext just over the 3 MiB + tag cap but within the body cap -> 400.
    const overChunk = JSON.stringify({
        format: 'remmin-e2ee-chunk',
        version: 1,
        index: 0,
        iv: b64(12),
        ciphertext: b64(3 * 1024 * 1024 + 16 + 1024),
    });
    assert.ok(Buffer.byteLength(overChunk) < 4259864, 'sanity: under the default chunk body cap');
    res = await authed.put(`/api/sync/chunks/${crypto.randomUUID()}/${crypto.randomUUID()}`, undefined, {
        rawBody: overChunk,
        headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 400);

    // Chunk record shape validation.
    const generation = crypto.randomUUID();
    const id = crypto.randomUUID();
    res = await authed.put(`/api/sync/chunks/${generation}/${id}`, {
        format: 'remmin-e2ee-chunk', version: 1, index: 0, iv: b64(12), ciphertext: '!!!notbase64!!!',
    });
    assert.equal(res.status, 400);
    res = await authed.put(`/api/sync/chunks/${generation}/${id}`, {
        format: 'remmin-e2ee-chunk', version: 1, index: -1, iv: b64(12), ciphertext: b64(32),
    });
    assert.equal(res.status, 400);
    res = await authed.put(`/api/sync/chunks/${generation}/${id}`, {
        format: 'remmin-e2ee-chunk', version: 1, index: 0, iv: b64(11), ciphertext: b64(32),
    });
    assert.equal(res.status, 400);
});

test('cookie Secure/SameSite are configurable', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remmin-acct-cookie-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // SameSite=None without Secure is rejected at configuration time.
    assert.throws(
        () => createAccountServer({ dataDir: dir, allowOrigins: [ORIGIN], cookieSameSite: 'None', cookieSecure: false }),
        /Secure/,
    );

    const ctx = await startServer({ dataDir: dir, cookieSecure: true, cookieSameSite: 'Strict' });
    t.after(() => ctx.close());
    const client = new Client(ctx.base);
    const res = await client.post('/api/auth/register', { email: 'cookie@example.com', password: PASSWORD });
    assert.equal(res.status, 201);
    const setCookie = res.headers.get('set-cookie') || '';
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /HttpOnly/);
});

test('accounts persist across restarts; sessions do not', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remmin-acct-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const email = 'persist@example.com';

    const ctx1 = await startServer({ dataDir: dir });
    const client = new Client(ctx1.base);
    let res = await client.post('/api/auth/register', { email, password: PASSWORD });
    assert.equal(res.status, 201);
    const uid = res.json.user.id;
    const cookie = client.cookie;
    await ctx1.close();

    const ctx2 = await startServer({ dataDir: dir });
    t.after(() => ctx2.close());
    const c2 = new Client(ctx2.base);
    c2.cookie = cookie;
    // Old session cookie is worthless after a restart (sessions are memory-only).
    res = await c2.get('/api/auth/me');
    assert.equal(res.status, 401);
    // ...but the account itself persisted on disk.
    res = await c2.post('/api/auth/login', { email, password: PASSWORD });
    assert.equal(res.status, 200);
    assert.equal(res.json.user.id, uid);
});

test('data at rest: no raw password, files mode 0600, expected layout', async (t) => {
    const ctx = await startServer();
    t.after(() => ctx.close());
    const { client, user } = await registerClient(ctx, 'rest@example.com', PASSWORD);

    const key = makeKeyEnvelope(user.id);
    let res = await client.put('/api/account/key', key);
    assert.equal(res.status, 200);
    const generation = crypto.randomUUID();
    const id = crypto.randomUUID();
    res = await client.put(`/api/sync/chunks/${generation}/${id}`, makeChunk(0, 64));
    assert.equal(res.status, 200);
    const header = JSON.stringify({
        format: 'remmin-e2ee', version: 1, purpose: 'sync', accountId: user.id, keyId: key.keyId,
        generation, chunkSize: 1024, chunkCount: 1, plaintextSize: 64,
    });
    res = await client.put('/api/sync/manifest', makeManifest(header, [{ index: 0, id }]));
    assert.equal(res.status, 200);

    const files = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(p);
            else files.push(p);
        }
    };
    walk(ctx.dataDir);
    assert.ok(files.length >= 4, `expected at least 4 files, got ${files.length}`);
    for (const f of files) {
        const content = fs.readFileSync(f, 'utf8');
        assert.ok(!content.includes(PASSWORD), `${f} leaks the raw password`);
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(f).mode & 0o777, 0o600, `${f} should be mode 0600`);
        }
    }

    // account.json holds only the scrypt verifier (salt + hash + params).
    const account = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'accounts', user.id, 'account.json'), 'utf8'));
    assert.ok(account.scrypt.salt && account.scrypt.hash);
    assert.equal(account.scrypt.N, 16384);
    assert.equal(account.password, undefined);

    // Chunks live under accounts/<uid>/generations/<generation>/<id>.json.
    assert.ok(
        files.some((f) => f.endsWith(path.join('generations', generation, `${id}.json`))),
        'chunk file not under generations/<generation>/',
    );
});
