#!/usr/bin/env node
/*
 * Remmin Account Server — own-account E2EE backend for Remmin (backend only).
 *
 * Per account it stores: the scrypt password verifier, the wrapped key envelope
 * (never raw keys or passphrases) and end-to-end encrypted sync ciphertext
 * (manifest + chunks). The server never sees plaintext notes or raw key material.
 *
 * No packages needed: Node.js 18+ built-ins only, CommonJS.
 *
 *   node scripts/remmin-account-server.js
 *
 * Settings (environment variables; options passed to createAccountServer win):
 *   PORT                 port to listen on (default 8788).
 *   DATA_DIR             account data folder (default ./data-accounts). Use a
 *                        persistent disk/volume in production and keep it out of
 *                        git. Tests must pass a temp dir (os.tmpdir()).
 *   ALLOW_ORIGIN         comma-separated exact web origins allowed to call /api
 *                        (default: local development origins, see DEFAULT_ORIGINS).
 *                        Credentialed CORS always reflects the exact origin, never '*'.
 *                        file:// pages send "Origin: null" — allowlist 'null' only
 *                        explicitly for local development, never on a public server.
 *   COOKIE_SECURE        "1"/"true" adds Secure to the session cookie (default off
 *                        for local http development; set it behind HTTPS).
 *   COOKIE_SAMESITE      Lax (default), Strict or None (None requires COOKIE_SECURE=1).
 *   SESSION_TTL_MS       session lifetime in ms (default 7 days).
 *   MAX_MB               max plaintext size of one sync manifest (default 400).
 *   RATE_LIMIT_MAX       auth attempts per IP per window (default 30).
 *   RATE_LIMIT_WINDOW_MS auth rate-limit window in ms (default 900000 = 15 min).
 *   REQUEST_TIMEOUT_MS   complete request timeout in ms (default 300000 = 5 min).
 *   TRUST_PROXY          "1" to trust X-Forwarded-For for rate limiting (default off).
 *
 * TLS: this server speaks plain HTTP on purpose. In production, terminate TLS at
 * a reverse proxy (Caddy, nginx, Railway/Render/Fly.io, ...) that forwards to this
 * port — TLS termination is the reverse proxy's responsibility. There, set
 * COOKIE_SECURE=1, ALLOW_ORIGIN to the exact site origin, and TRUST_PROXY=1 if
 * the proxy sets X-Forwarded-For.
 *
 * API (every /api mutation requires the header "X-Remmin-Client: remmin-web" and
 * an allowlisted Origin; sessions use HttpOnly cookies, fresh at login and optionally rotated per request):
 *   GET  /health
 *   POST /api/auth/register     {email, password, accountId?, keyEnvelope?} -> 201 {user, keyEnvelope, keyEtag}
 *                        Current clients send accountId + keyEnvelope together, so registration
 *                        cannot leave an account half-configured. Legacy {email, password} registration
 *                        remains supported for the separate PUT /api/account/key setup flow.
 *   POST /api/auth/login        {email, password} -> 200 {user, keyEnvelope, keyEtag}
 *   POST /api/auth/logout                             -> 200 {ok:true} (revokes session)
 *   GET  /api/auth/me                                 -> 200 {user, keyEnvelope, keyEtag}
 *   GET  /api/account/key                             -> key envelope + ETag (404 if none)
 *   PUT  /api/account/key       <key envelope JSON>   -> {ok, keyEtag} + ETag
 *                        (If-Match required when replacing an existing key: 428/412)
 *   GET  /api/sync/manifest                           -> manifest + ETag (304 on If-None-Match)
 *   PUT  /api/sync/manifest     <manifest JSON>       -> {ok, etag} + ETag (412 on stale If-Match)
 *   PUT  /api/sync/chunks/:generation/:id <chunk JSON> -> {ok} + ETag
 *   GET  /api/sync/chunks/:generation/:id              -> chunk JSON + ETag
 *
 * Storage layout (files written atomically, mode 0600 where supported):
 *   <DATA_DIR>/accounts/<uid>/account.json
 *   <DATA_DIR>/accounts/<uid>/key.json
 *   <DATA_DIR>/accounts/<uid>/sync/manifest/current.json  (+ previous.json)
 *   <DATA_DIR>/accounts/<uid>/generations/<generation>/<id>.json
 * v1 never deletes old generations or chunks automatically.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE_NAME = 'remmin_session';
const CLIENT_HEADER = 'x-remmin-client';
const CLIENT_VALUE = 'remmin-web';

const DEFAULT_PORT = 8788;
// Local development defaults only. Production must set ALLOW_ORIGIN explicitly.
const DEFAULT_ORIGINS = [
    'http://localhost:8788', 'http://127.0.0.1:8788',
    'http://localhost:8080', 'http://127.0.0.1:8080',
    'http://localhost:8000', 'http://127.0.0.1:8000',
    'http://localhost:3000', 'http://127.0.0.1:3000',
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;

const MAX_CHUNK_PLAINTEXT = 3 * 1024 * 1024; // 3 MiB of plaintext per chunk
const GCM_TAG_BYTES = 16;
const MAX_CHUNK_CIPHERTEXT = MAX_CHUNK_PLAINTEXT + GCM_TAG_BYTES;
// base64 of the largest allowed ciphertext plus reasonable JSON/body overhead
const DEFAULT_CHUNK_BODY_LIMIT = Math.ceil(MAX_CHUNK_CIPHERTEXT / 3) * 4 + 64 * 1024;
const DEFAULT_MAX_PLAINTEXT_BYTES = 400 * 1024 * 1024; // same scale as remmin-sync-server MAX_MB
const DEFAULT_MAX_CHUNKS = 65536;
const DEFAULT_LIMITS = {
    auth: 64 * 1024,          // register/login bodies
    key: 32 * 1024,           // the key envelope is small
    manifest: 8 * 1024 * 1024, // up to DEFAULT_MAX_CHUNKS chunk entries
    chunk: DEFAULT_CHUNK_BODY_LIMIT,
};
const HEADER_STRING_LIMIT = 16384; // same limit the Remmin e2ee.js client applies to headerText
const KEY_ITERATIONS_MIN = 600000;
const KEY_ITERATIONS_MAX = 2000000;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

const sha256hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
const etagOf = (buf) => `"${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32)}"`;
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);

// Strict canonical base64: returns the decoded Buffer or null when invalid.
function decodeBase64(value, minBytes, maxBytes) {
    if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    const buf = Buffer.from(value, 'base64');
    if (buf.toString('base64') !== value) return null; // canonical encoding only
    if (buf.length < minBytes || buf.length > maxBytes) return null;
    return buf;
}

function readFileOrNull(file) {
    try { return fs.readFileSync(file); } catch { return null; }
}

// Atomic write: temp file in the same directory + rename, mode 0600 where supported.
function atomicWriteFile(file, data, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(
        path.dirname(file),
        `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
        fs.writeFileSync(tmp, data, { mode });
        try { fs.chmodSync(tmp, mode); } catch { /* not supported on this platform */ }
        fs.renameSync(tmp, file);
    } finally {
        try { fs.unlinkSync(tmp); } catch { /* already renamed */ }
    }
}

function setSecurityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, obj, headers = {}) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        ...headers,
    });
    res.end(body);
}

// Reads the whole request body, rejecting with status 413 when over the limit.
// The stream is always fully drained so keep-alive stays usable.
function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size <= limit) chunks.push(chunk);
        });
        req.on('end', () => {
            if (size > limit) reject(Object.assign(new Error('body too large'), { status: 413 }));
            else resolve(Buffer.concat(chunks));
        });
        req.on('error', reject);
    });
}

function normalizeEmail(value) {
    if (typeof value !== 'string') return null;
    const email = value.trim().toLowerCase();
    if (email.length === 0 || email.length > 254 || !EMAIL_RE.test(email)) return null;
    return email;
}

function normalizeSameSite(value) {
    const mapped = { lax: 'Lax', strict: 'Strict', none: 'None' }[String(value).trim().toLowerCase()];
    if (!mapped) throw new Error('cookieSameSite/COOKIE_SAMESITE must be Lax, Strict or None');
    return mapped;
}

function scryptHash(password, salt, params) {
    return crypto.scryptSync(String(password), salt, params.keylen, {
        N: params.N,
        r: params.r,
        p: params.p,
        maxmem: Math.max(32 * 1024 * 1024, 128 * params.N * params.r * 2 + 1024 * 1024),
    });
}

function readCookie(req, name) {
    const header = req.headers.cookie;
    if (!header) return null;
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return null;
}

// Sliding-window rate limiter (per key, e.g. per client IP).
class SlidingWindowLimiter {
    constructor({ windowMs, max }) {
        this.windowMs = windowMs;
        this.max = max;
        this.hits = new Map();
    }

    check(key) {
        const now = Date.now();
        const recent = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
        if (recent.length >= this.max) {
            this.hits.set(key, recent);
            return { allowed: false, retryAfterMs: this.windowMs - (now - recent[0]) };
        }
        recent.push(now);
        this.hits.set(key, recent);
        return { allowed: true };
    }

    sweep() {
        const now = Date.now();
        for (const [key, arr] of this.hits) {
            const recent = arr.filter((t) => now - t < this.windowMs);
            if (recent.length) this.hits.set(key, recent);
            else this.hits.delete(key);
        }
    }
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

function createAccountServer(options = {}) {
    const env = process.env;
    const num = (value, fallback) => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };

    const config = {
        dataDir: path.resolve(options.dataDir || env.DATA_DIR || path.join(process.cwd(), 'data-accounts')),
        port: num(options.port ?? env.PORT, DEFAULT_PORT),
        allowOrigins: new Set(
            (options.allowOrigins || (env.ALLOW_ORIGIN ? String(env.ALLOW_ORIGIN).split(',') : DEFAULT_ORIGINS))
                .map((o) => String(o).trim())
                .filter(Boolean),
        ),
        cookieSecure: options.cookieSecure ?? /^(1|true|yes)$/i.test(env.COOKIE_SECURE || ''),
        cookieSameSite: normalizeSameSite(options.cookieSameSite || env.COOKIE_SAMESITE || 'Lax'),
        sessionTtlMs: num(options.sessionTtlMs ?? env.SESSION_TTL_MS, 7 * 24 * 60 * 60 * 1000),
        sessionRotation: options.sessionRotation === true,
        trustProxy: options.trustProxy ?? /^(1|true|yes)$/i.test(env.TRUST_PROXY || ''),
        maxPlaintextBytes: options.maxPlaintextBytes ?? num(env.MAX_MB, 400) * 1024 * 1024,
        maxChunks: options.maxChunks ?? DEFAULT_MAX_CHUNKS,
        limits: { ...DEFAULT_LIMITS, ...(options.limits || {}) },
        scrypt: { N: 16384, r: 8, p: 1, keylen: 64, ...(options.scrypt || {}) },
        rateLimit: {
            windowMs: num((options.rateLimit && options.rateLimit.windowMs) ?? env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
            max: num((options.rateLimit && options.rateLimit.max) ?? env.RATE_LIMIT_MAX, 30),
        },
        requestTimeoutMs: num(options.requestTimeoutMs ?? env.REQUEST_TIMEOUT_MS, 300000),
        headersTimeoutMs: options.headersTimeoutMs ?? 10000,
    };

    // ---- config validation (before any filesystem writes) ----
    if (config.allowOrigins.size === 0) throw new Error('allowOrigins/ALLOW_ORIGIN must list at least one exact origin');
    if (config.cookieSameSite === 'None' && !config.cookieSecure) {
        throw new Error('SameSite=None requires cookieSecure (COOKIE_SECURE=1)');
    }
    const sp = config.scrypt;
    if (!Number.isInteger(sp.N) || sp.N < 2 || (sp.N & (sp.N - 1)) !== 0) throw new Error('scrypt.N must be a power of two >= 2');
    if (!Number.isInteger(sp.r) || sp.r < 1 || !Number.isInteger(sp.p) || sp.p < 1) throw new Error('scrypt.r and scrypt.p must be integers >= 1');
    if (!Number.isInteger(sp.keylen) || sp.keylen < 16 || sp.keylen > 128) throw new Error('scrypt.keylen must be an integer in 16..128');
    if (!Number.isInteger(config.maxChunks) || config.maxChunks < 1) throw new Error('maxChunks must be a positive integer');

    // ---- state (sessions are memory-only; only SHA-256 token hashes are kept) ----
    const sessions = new Map(); // sha256(token) -> {uid, createdAt, expiresAt}
    const accounts = new Map(); // uid -> account record
    const emailIndex = new Map(); // normalized email -> uid
    const authLimiter = new SlidingWindowLimiter(config.rateLimit);

    // ---- storage paths (all ids are UUID-validated before use: no traversal) ----
    const accountsDir = path.join(config.dataDir, 'accounts');
    const accountFile = (uid) => path.join(accountsDir, uid, 'account.json');
    const keyFile = (uid) => path.join(accountsDir, uid, 'key.json');
    const manifestCurrentFile = (uid) => path.join(accountsDir, uid, 'sync', 'manifest', 'current.json');
    const manifestPreviousFile = (uid) => path.join(accountsDir, uid, 'sync', 'manifest', 'previous.json');
    const chunkFile = (uid, generation, id) => path.join(accountsDir, uid, 'generations', generation, `${id}.json`);

    // ---- load existing accounts from disk (sessions deliberately do not persist) ----
    fs.mkdirSync(accountsDir, { recursive: true });
    for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isUuid(entry.name)) continue;
        const buf = readFileOrNull(path.join(accountsDir, entry.name, 'account.json'));
        if (!buf) continue;
        try {
            const record = JSON.parse(buf.toString('utf8'));
            if (!record || record.id !== entry.name || typeof record.email !== 'string' || !record.scrypt) continue;
            accounts.set(record.id, record);
            emailIndex.set(record.email, record.id);
        } catch {
            console.error(`remmin-account-server: skipping unreadable account ${entry.name}`);
        }
    }

    // Dummy verifier so unknown emails cost the same scrypt work as wrong passwords.
    const dummySalt = crypto.randomBytes(16);
    const dummyHash = scryptHash(crypto.randomBytes(32).toString('hex'), dummySalt, config.scrypt);

    // ---- sessions ----
    function createSession(uid) {
        const token = crypto.randomBytes(32).toString('base64url'); // 256-bit opaque token
        const now = Date.now();
        // Only the SHA-256 hash of the token is kept in memory, never the token itself.
        sessions.set(sha256hex(token), { uid, createdAt: now, expiresAt: now + config.sessionTtlMs });
        return token;
    }

    function cookieString(value, maxAgeMs) {
        const parts = [
            `${COOKIE_NAME}=${value}`,
            'Path=/',
            'HttpOnly',
            `SameSite=${config.cookieSameSite}`,
            `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`,
        ];
        if (config.cookieSecure) parts.push('Secure');
        return parts.join('; ');
    }

    function setSessionCookie(res, token) {
        res.setHeader('Set-Cookie', cookieString(token, config.sessionTtlMs));
    }

    function clearSessionCookie(res) {
        res.setHeader('Set-Cookie', cookieString('', 0));
    }

    // Returns the authenticated account record or null. With rotation enabled the
    // presented token is revoked and a fresh cookie is set on the response.
    function authenticate(req, res) {
        const token = readCookie(req, COOKIE_NAME);
        if (!token) return null;
        const hash = sha256hex(token);
        const session = sessions.get(hash);
        if (!session) return null;
        if (session.expiresAt <= Date.now()) {
            sessions.delete(hash);
            return null;
        }
        const user = accounts.get(session.uid);
        if (!user) {
            sessions.delete(hash);
            return null;
        }
        if (config.sessionRotation) {
            sessions.delete(hash);
            setSessionCookie(res, createSession(session.uid));
        }
        return user;
    }

    function clientIp(req) {
        if (config.trustProxy) {
            const forwarded = req.headers['x-forwarded-for'];
            if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
        }
        return req.socket.remoteAddress || 'unknown';
    }

    // ---- payloads ----
    function readKeyEnvelope(uid) {
        const buf = readFileOrNull(keyFile(uid));
        if (!buf) return null;
        try {
            return { buf, json: JSON.parse(buf.toString('utf8')), etag: etagOf(buf) };
        } catch {
            return null;
        }
    }

    function authPayload(record) {
        const key = readKeyEnvelope(record.id);
        return {
            user: { id: record.id, email: record.email, createdAt: record.createdAt }, // sanitized: no scrypt material
            keyEnvelope: key ? key.json : null,
            keyEtag: key ? key.etag : null,
        };
    }

    // ---- body parsing ----
    async function readJsonBody(req, limit, res) {
        let buf;
        try {
            buf = await readBody(req, limit);
        } catch (err) {
            if (err && err.status === 413) sendJson(res, 413, { error: 'request body too large' });
            else sendJson(res, 400, { error: 'could not read request body' });
            return undefined;
        }
        if (buf.length === 0) {
            sendJson(res, 400, { error: 'request body is empty' });
            return undefined;
        }
        let value;
        try {
            value = JSON.parse(buf.toString('utf8'));
        } catch {
            sendJson(res, 400, { error: 'request body must be valid JSON' });
            return undefined;
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            sendJson(res, 400, { error: 'request body must be a JSON object' });
            return undefined;
        }
        return value;
    }

    function checkAuthRateLimit(req, res) {
        const result = authLimiter.check(clientIp(req));
        if (result.allowed) return true;
        sendJson(res, 429, { error: 'too many authentication attempts, please try again later' }, {
            'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
        });
        return false;
    }

    // ---- validation: key envelope (shape/caps only; raw keys are never stored) ----
    function validateKeyWrap(wrap, name) {
        if (!wrap || typeof wrap !== 'object' || Array.isArray(wrap)) return { error: `${name} must be an object` };
        if (!decodeBase64(wrap.iv, 12, 12)) return { error: `${name}.iv must be base64 of exactly 12 bytes` };
        if (!decodeBase64(wrap.ciphertext, 48, 48)) {
            return { error: `${name}.ciphertext must be base64 of exactly 48 bytes (32-byte key + 16-byte GCM tag)` };
        }
        return { value: { iv: wrap.iv, ciphertext: wrap.ciphertext } };
    }

    function validateKeyEnvelope(body, accountId) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'keyEnvelope must be an object' };
        if (body.format !== 'remmin-key-envelope' || body.version !== 1) {
            return { error: 'format must be "remmin-key-envelope" version 1' };
        }
        if (body.accountId !== accountId) return { error: 'accountId must equal the authenticated account id' };
        if (!isUuid(body.keyId)) return { error: 'keyId must be a UUID' };
        const kdf = body.kdf;
        if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf)) return { error: 'kdf must be an object' };
        if (kdf.name !== 'PBKDF2') return { error: 'kdf.name must be "PBKDF2"' };
        if (kdf.hash !== 'SHA-256') return { error: 'kdf.hash must be "SHA-256"' };
        if (!Number.isInteger(kdf.iterations) || kdf.iterations < KEY_ITERATIONS_MIN || kdf.iterations > KEY_ITERATIONS_MAX) {
            return { error: `kdf.iterations must be an integer between ${KEY_ITERATIONS_MIN} and ${KEY_ITERATIONS_MAX}` };
        }
        if (!decodeBase64(kdf.salt, 16, 64)) return { error: 'kdf.salt must be base64 of 16..64 bytes' };
        const wrap = validateKeyWrap(body.wrap, 'wrap');
        if (wrap.error) return wrap;
        const recovery = validateKeyWrap(body.recovery, 'recovery');
        if (recovery.error) return recovery;
        // Only the validated shape is stored: extra fields are dropped so no raw
        // key material or passphrases can be smuggled into the stored envelope.
        return {
            value: {
                format: 'remmin-key-envelope',
                version: 1,
                accountId: body.accountId,
                keyId: body.keyId,
                kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: kdf.iterations, salt: kdf.salt },
                wrap: wrap.value,
                recovery: recovery.value,
            },
        };
    }

    // ---- validation: chunk record (ciphertext only) ----
    function validateChunkRecord(body) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'chunk must be an object' };
        if (body.format !== 'remmin-e2ee-chunk' || body.version !== 1) {
            return { error: 'format must be "remmin-e2ee-chunk" version 1' };
        }
        if (!Number.isInteger(body.index) || body.index < 0 || body.index >= config.maxChunks) {
            return { error: `index must be an integer between 0 and ${config.maxChunks - 1}` };
        }
        if (!decodeBase64(body.iv, 12, 12)) return { error: 'iv must be base64 of exactly 12 bytes' };
        const ciphertext = decodeBase64(body.ciphertext, GCM_TAG_BYTES, MAX_CHUNK_CIPHERTEXT);
        if (!ciphertext) {
            return { error: `ciphertext must be base64 of ${GCM_TAG_BYTES}..${MAX_CHUNK_CIPHERTEXT} bytes (max 3 MiB plaintext + GCM tag)` };
        }
        return {
            value: {
                format: 'remmin-e2ee-chunk',
                version: 1,
                index: body.index,
                iv: body.iv,
                ciphertext: body.ciphertext,
            },
            ciphertextBytes: ciphertext.length,
        };
    }

    // ---- validation: sync manifest ----
    function validateManifest(body, user) {
        if (body.format !== 'remmin-e2ee-manifest' || body.version !== 1) {
            return { error: 'format must be "remmin-e2ee-manifest" version 1' };
        }
        if (typeof body.header !== 'string' || body.header.length === 0 || body.header.length > HEADER_STRING_LIMIT) {
            return { error: `header must be a JSON string of at most ${HEADER_STRING_LIMIT} characters` };
        }
        let header;
        try {
            header = JSON.parse(body.header);
        } catch {
            return { error: 'header must contain valid JSON' };
        }
        if (!header || typeof header !== 'object' || Array.isArray(header)) return { error: 'header must contain a JSON object' };
        if (header.format !== 'remmin-e2ee' || header.version !== 1) return { error: 'header.format must be "remmin-e2ee" version 1' };
        if (header.purpose !== 'sync') return { error: 'header.purpose must be "sync"' };
        if (header.accountId !== user.id) return { error: 'header.accountId must equal the authenticated account id' };
        const key = readKeyEnvelope(user.id);
        if (!key) return { status: 409, error: 'store a key envelope (PUT /api/account/key) before syncing' };
        if (header.keyId !== key.json.keyId) return { error: 'header.keyId does not match the account key envelope' };
        if (!isUuid(header.generation)) return { error: 'header.generation must be a UUID' };
        if (!Number.isInteger(header.chunkSize) || header.chunkSize < 1 || header.chunkSize > MAX_CHUNK_PLAINTEXT) {
            return { error: `header.chunkSize must be an integer between 1 and ${MAX_CHUNK_PLAINTEXT}` };
        }
        if (!Number.isInteger(header.chunkCount) || header.chunkCount < 0 || header.chunkCount > config.maxChunks) {
            return { error: `header.chunkCount must be an integer between 0 and ${config.maxChunks}` };
        }
        if (!Number.isInteger(header.plaintextSize) || header.plaintextSize < 0 || header.plaintextSize > config.maxPlaintextBytes) {
            return { error: `header.plaintextSize must be an integer between 0 and ${config.maxPlaintextBytes}` };
        }
        if (header.plaintextSize > header.chunkCount * header.chunkSize) {
            return { error: 'header.plaintextSize exceeds chunkCount * chunkSize' };
        }
        if (header.chunkCount > 0 && header.plaintextSize <= (header.chunkCount - 1) * header.chunkSize) {
            return { error: 'header.plaintextSize is too small for chunkCount/chunkSize (all chunks but the last must be full)' };
        }
        if (!Array.isArray(body.chunks) || body.chunks.length !== header.chunkCount) {
            return { error: 'chunks must be an array with exactly chunkCount entries' };
        }
        const seen = new Set();
        const chunks = [];
        for (let i = 0; i < body.chunks.length; i++) {
            const entry = body.chunks[i];
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: `chunks[${i}] must be an object` };
            if (entry.index !== i) return { error: `chunks[${i}].index must be ${i} (indexes must be sequential from 0)` };
            if (!isUuid(entry.id)) return { error: `chunks[${i}].id must be a UUID` };
            if (seen.has(entry.id)) return { error: `chunks[${i}].id is duplicated` };
            seen.add(entry.id);
            const buf = readFileOrNull(chunkFile(user.id, header.generation, entry.id));
            if (!buf) return { error: `chunk ${entry.id} has not been uploaded for generation ${header.generation}` };
            let record;
            try {
                record = JSON.parse(buf.toString('utf8'));
            } catch {
                return { error: `chunk ${entry.id} is not valid JSON` };
            }
            const checked = validateChunkRecord(record);
            if (checked.error) return { error: `chunk ${entry.id}: ${checked.error}` };
            if (checked.value.index !== entry.index) {
                return { error: `chunk ${entry.id} has index ${checked.value.index}, expected ${entry.index}` };
            }
            if (checked.ciphertextBytes > header.chunkSize + GCM_TAG_BYTES) return { error: `chunk ${entry.id} is larger than chunkSize allows` };
            chunks.push({ index: entry.index, id: entry.id });
        }
        // The header string is stored exactly as sent; only the validated shape is kept.
        return { value: { format: 'remmin-e2ee-manifest', version: 1, header: body.header, chunks } };
    }

    // ---- auth handlers ----
    async function handleRegister(req, res) {
        if (!checkAuthRateLimit(req, res)) return;
        const body = await readJsonBody(req, config.limits.auth, res);
        if (body === undefined) return;
        const email = normalizeEmail(body.email);
        if (!email) return sendJson(res, 400, { error: 'a valid email address is required' });
        if (typeof body.password !== 'string' || body.password.length < MIN_PASSWORD_LENGTH) {
            return sendJson(res, 400, { error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` });
        }
        if (body.password.length > MAX_PASSWORD_LENGTH) return sendJson(res, 400, { error: 'password is too long' });
        if (emailIndex.has(email)) return sendJson(res, 409, { error: 'an account with this email already exists' });

        const atomicKey = body.keyEnvelope !== undefined || body.accountId !== undefined;
        const uid = atomicKey ? body.accountId : crypto.randomUUID();
        if (atomicKey && (typeof uid !== 'string' || !isUuid(uid) || body.keyEnvelope === undefined)) {
            return sendJson(res, 400, { error: 'accountId and keyEnvelope must be supplied together' });
        }
        if (accounts.has(uid)) return sendJson(res, 409, { error: 'an account with this id already exists' });
        let keyData = null;
        if (atomicKey) {
            const checked = validateKeyEnvelope(body.keyEnvelope, uid);
            if (checked.error) return sendJson(res, 400, { error: checked.error });
            keyData = Buffer.from(`${JSON.stringify(checked.value)}\n`, 'utf8');
        }

        const salt = crypto.randomBytes(16);
        const hash = scryptHash(body.password, salt, config.scrypt);
        const record = {
            version: 1,
            id: uid,
            email,
            createdAt: new Date().toISOString(),
            scrypt: {
                N: config.scrypt.N,
                r: config.scrypt.r,
                p: config.scrypt.p,
                keylen: config.scrypt.keylen,
                salt: salt.toString('base64'),
                hash: hash.toString('base64'),
            },
        };
        // Write the wrapped key first. If the account write fails, remove the orphan;
        // no session or in-memory account is published until both files exist.
        if (keyData) atomicWriteFile(keyFile(uid), keyData);
        try {
            atomicWriteFile(accountFile(uid), Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'));
        } catch (err) {
            if (keyData) fs.rmSync(keyFile(uid), { force: true });
            throw err;
        }
        accounts.set(uid, record);
        emailIndex.set(email, uid);
        setSessionCookie(res, createSession(uid));
        sendJson(res, 201, authPayload(record));
    }

    async function handleLogin(req, res) {
        if (!checkAuthRateLimit(req, res)) return;
        const body = await readJsonBody(req, config.limits.auth, res);
        if (body === undefined) return;
        const email = normalizeEmail(body.email);
        const password = typeof body.password === 'string' ? body.password : '';
        const uid = email ? emailIndex.get(email) : undefined;
        const record = uid ? accounts.get(uid) : undefined;
        if (!record) {
            // Dummy verify: unknown emails take the same time as a wrong password,
            // so response timing does not reveal which emails have accounts.
            const computed = scryptHash(password, dummySalt, config.scrypt);
            crypto.timingSafeEqual(computed, dummyHash);
            return sendJson(res, 401, { error: 'invalid email or password' });
        }
        const sc = record.scrypt;
        const expected = Buffer.from(sc.hash, 'base64');
        const computed = scryptHash(password, Buffer.from(sc.salt, 'base64'), sc);
        const ok = expected.length === computed.length && crypto.timingSafeEqual(expected, computed);
        if (!ok) return sendJson(res, 401, { error: 'invalid email or password' });
        setSessionCookie(res, createSession(record.id));
        sendJson(res, 200, authPayload(record));
    }

    function handleLogout(req, res) {
        const token = readCookie(req, COOKIE_NAME);
        const hash = token ? sha256hex(token) : '';
        if (!hash || !sessions.has(hash)) return sendJson(res, 401, { error: 'authentication required' });
        sessions.delete(hash); // revocation: the presented token is useless from now on
        clearSessionCookie(res);
        sendJson(res, 200, { ok: true });
    }

    // ---- key envelope handlers ----
    function handleGetKey(req, res, user) {
        const key = readKeyEnvelope(user.id);
        if (!key) return sendJson(res, 404, { error: 'no key envelope stored yet' });
        if (req.headers['if-none-match'] === key.etag) {
            res.writeHead(304, { ETag: key.etag });
            return res.end();
        }
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': key.buf.length,
            ETag: key.etag,
        });
        res.end(key.buf);
    }

    async function handlePutKey(req, res, user) {
        const body = await readJsonBody(req, config.limits.key, res);
        if (body === undefined) return;
        const checked = validateKeyEnvelope(body, user.id);
        if (checked.error) return sendJson(res, 400, { error: checked.error });
        const file = keyFile(user.id);
        const existing = readFileOrNull(file);
        const ifMatch = req.headers['if-match'];
        if (existing && !ifMatch) {
            return sendJson(res, 428, { error: 'If-Match is required when replacing an existing key envelope' }, { ETag: etagOf(existing) });
        }
        if (ifMatch && (!existing || ifMatch !== etagOf(existing))) {
            return sendJson(res, 412, { error: 'key envelope was changed elsewhere; reload and retry' }, existing ? { ETag: etagOf(existing) } : {});
        }
        const data = Buffer.from(`${JSON.stringify(checked.value)}\n`, 'utf8');
        atomicWriteFile(file, data);
        const etag = etagOf(data);
        sendJson(res, 200, { ok: true, keyEtag: etag }, { ETag: etag });
    }

    // ---- sync manifest handlers ----
    function handleGetManifest(req, res, user) {
        const buf = readFileOrNull(manifestCurrentFile(user.id));
        if (!buf) return sendJson(res, 404, { error: 'no manifest stored yet' });
        const etag = etagOf(buf);
        if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag });
            return res.end();
        }
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': buf.length,
            ETag: etag,
        });
        res.end(buf);
    }

    async function handlePutManifest(req, res, user) {
        const body = await readJsonBody(req, config.limits.manifest, res);
        if (body === undefined) return;
        const checked = validateManifest(body, user);
        if (checked.error) return sendJson(res, checked.status || 400, { error: checked.error });
        const currentFile = manifestCurrentFile(user.id);
        const existing = readFileOrNull(currentFile);
        const ifMatch = req.headers['if-match'];
        // Conditional writes prevent a stale device from silently clobbering a
        // newer manifest. New clients use If-None-Match: * for the first write.
        const ifNoneMatch = req.headers['if-none-match'];
        if (existing && !ifMatch) {
            return sendJson(res, 428, { error: 'If-Match is required when replacing a manifest' }, { ETag: etagOf(existing) });
        }
        if (ifMatch && (!existing || ifMatch !== etagOf(existing))) {
            return sendJson(res, 412, { error: 'manifest was changed elsewhere; reload and retry' }, existing ? { ETag: etagOf(existing) } : {});
        }
        if (!existing && ifNoneMatch && ifNoneMatch !== '*') {
            return sendJson(res, 412, { error: 'manifest already exists or the precondition is invalid' });
        }
        const data = Buffer.from(`${JSON.stringify(checked.value)}\n`, 'utf8');
        if (existing) atomicWriteFile(manifestPreviousFile(user.id), existing); // preserve previous.json
        atomicWriteFile(currentFile, data);
        const etag = etagOf(data);
        sendJson(res, 200, { ok: true, etag }, { ETag: etag });
    }

    // ---- sync chunk handlers ----
    async function handlePutChunk(req, res, user, generation, id) {
        const body = await readJsonBody(req, config.limits.chunk, res);
        if (body === undefined) return;
        const checked = validateChunkRecord(body);
        if (checked.error) return sendJson(res, 400, { error: checked.error });
        const data = Buffer.from(`${JSON.stringify(checked.value)}\n`, 'utf8');
        // Stored under accounts/<uid>/generations/<generation>/<id>.json.
        // Uploading a chunk never touches the current manifest, and v1 never
        // deletes old generations automatically.
        atomicWriteFile(chunkFile(user.id, generation, id), data);
        const etag = etagOf(data);
        sendJson(res, 200, { ok: true, generation, id }, { ETag: etag });
    }

    function handleGetChunk(req, res, user, generation, id) {
        const buf = readFileOrNull(chunkFile(user.id, generation, id));
        if (!buf) return sendJson(res, 404, { error: 'chunk not found' });
        const etag = etagOf(buf);
        if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag });
            return res.end();
        }
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': buf.length,
            ETag: etag,
        });
        res.end(buf);
    }

    // ---- router ----
    async function handle(req, res) {
        setSecurityHeaders(res);
        let pathname;
        try {
            pathname = new URL(req.url, 'http://localhost').pathname;
        } catch {
            return sendJson(res, 400, { error: 'bad request URL' });
        }

        if (pathname === '/health') {
            if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' }, { Allow: 'GET' });
            return sendJson(res, 200, { ok: true });
        }
        if (!pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });

        // CORS: exact allowlisted origins only, credentialed, never '*'.
        const origin = req.headers.origin;
        if (origin && config.allowOrigins.has(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Credentials', 'true');
            res.setHeader('Access-Control-Expose-Headers', 'ETag');
            res.setHeader('Vary', 'Origin');
        }
        if (req.method === 'OPTIONS') {
            if (!origin || !config.allowOrigins.has(origin)) return sendJson(res, 403, { error: 'origin not allowed' });
            res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Remmin-Client, If-Match, If-None-Match');
            res.setHeader('Access-Control-Max-Age', '86400');
            res.writeHead(204);
            return res.end();
        }
        if (origin && !config.allowOrigins.has(origin)) return sendJson(res, 403, { error: 'origin not allowed' });

        // Mutations additionally require the custom client header (CSRF-style guard).
        const isMutation = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE';
        if (isMutation && req.headers[CLIENT_HEADER] !== CLIENT_VALUE) {
            return sendJson(res, 403, { error: `missing or invalid ${CLIENT_HEADER} header` });
        }

        let segments;
        try {
            segments = pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
        } catch {
            return sendJson(res, 400, { error: 'bad request path' });
        }

        // /api/auth/<action>
        if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'auth') {
            const action = segments[2];
            const methods = { register: ['POST'], login: ['POST'], logout: ['POST'], me: ['GET'] }[action];
            if (!methods) return sendJson(res, 404, { error: 'not found' });
            if (!methods.includes(req.method)) return sendJson(res, 405, { error: 'method not allowed' }, { Allow: methods.join(', ') });
            if (action === 'register') return handleRegister(req, res);
            if (action === 'login') return handleLogin(req, res);
            if (action === 'logout') return handleLogout(req, res); // own session check, no rotation
            const user = authenticate(req, res);
            if (!user) return sendJson(res, 401, { error: 'authentication required' });
            return sendJson(res, 200, authPayload(user)); // me
        }

        // Everything below requires a session.
        const user = authenticate(req, res);
        if (!user) return sendJson(res, 401, { error: 'authentication required' });

        if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'account' && segments[2] === 'key') {
            if (req.method === 'GET') return handleGetKey(req, res, user);
            if (req.method === 'PUT') return handlePutKey(req, res, user);
            return sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET, PUT' });
        }
        if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'sync' && segments[2] === 'manifest') {
            if (req.method === 'GET') return handleGetManifest(req, res, user);
            if (req.method === 'PUT') return handlePutManifest(req, res, user);
            return sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET, PUT' });
        }
        if (segments.length === 5 && segments[0] === 'api' && segments[1] === 'sync' && segments[2] === 'chunks') {
            const generation = segments[3];
            const id = segments[4];
            // UUID-only path segments: no path traversal is possible.
            if (!isUuid(generation) || !isUuid(id)) return sendJson(res, 400, { error: 'generation and id must be UUIDs' });
            if (req.method === 'PUT') return handlePutChunk(req, res, user, generation, id);
            if (req.method === 'GET') return handleGetChunk(req, res, user, generation, id);
            return sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET, PUT' });
        }
        return sendJson(res, 404, { error: 'not found' });
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch((err) => {
            console.error('remmin-account-server request error:', err);
            if (!res.headersSent) {
                try { sendJson(res, 500, { error: 'internal server error' }); } catch { /* socket gone */ }
            } else {
                try { res.end(); } catch { /* socket gone */ }
            }
        });
    });
    if ('requestTimeout' in server) server.requestTimeout = config.requestTimeoutMs;
    if ('headersTimeout' in server) server.headersTimeout = config.headersTimeoutMs;
    server.keepAliveTimeout = Math.min(5000, Math.floor(config.headersTimeoutMs / 2));

    // Exposed for tests and introspection.
    server.config = config;
    server.sessions = sessions;
    server.accounts = accounts;

    const sweeper = setInterval(() => authLimiter.sweep(), config.rateLimit.windowMs);
    if (typeof sweeper.unref === 'function') sweeper.unref();
    server.on('close', () => clearInterval(sweeper));

    return server;
}

// Listen only when run directly (tests import createAccountServer instead).
if (require.main === module) {
    let server;
    try {
        server = createAccountServer();
    } catch (err) {
        console.error(`remmin-account-server: ${err.message}`);
        process.exit(1);
    }
    const { config } = server;
    server.listen(config.port, () => {
        console.log(`Remmin account server on http://localhost:${config.port}`);
        console.log(`  data dir:        ${config.dataDir}`);
        console.log(`  allowed origins: ${[...config.allowOrigins].join(', ')}`);
        console.log('  TLS: terminate HTTPS at the reverse proxy in front of this server (see header comment).');
    });
}

module.exports = { createAccountServer };
