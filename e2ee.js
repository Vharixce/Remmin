/* Remmin end-to-end encryption primitives.
 * Classic script for the browser; also exports CommonJS for the Node tests.
 * No key, passphrase or plaintext is persisted by this file.
 */
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.RemminE2EE = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
    'use strict';

    const FORMAT_KEY = 'remmin-key-envelope';
    const FORMAT_DATA = 'remmin-e2ee';
    const FORMAT_MANIFEST = 'remmin-e2ee-manifest';
    const FORMAT_CHUNK = 'remmin-e2ee-chunk';
    const FORMAT_EXPORT = 'remmin-e2ee-export';
    const VERSION = 1;
    const CHUNK_SIZE = 3 * 1048576;
    const MAX_CHUNK_SIZE = CHUNK_SIZE;
    const MIN_CHUNK_SIZE = 65536;
    const MAX_PLAINTEXT_BYTES = 400 * 1048576;
    const KDF_ITERATIONS = 600000;
    const MAX_KDF_ITERATIONS = 2000000;
    const RECOVERY_PREFIX = 'REMMIN-RECOVERY-';
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let workerWarning = false;

    const cryptoOf = () => root.crypto || (typeof crypto !== 'undefined' ? crypto : null);
    const subtleOf = () => {
        const c = cryptoOf();
        if (!c || !c.subtle) throw new Error('End-to-end encryption requires Web Crypto in a secure context (HTTPS or localhost).');
        return c.subtle;
    };
    const randomBytes = (length) => {
        const c = cryptoOf();
        if (!c || !c.getRandomValues) throw new Error('A secure random number generator is required.');
        return c.getRandomValues(new Uint8Array(length));
    };
    const randomId = () => {
        const c = cryptoOf();
        if (c && c.randomUUID) return c.randomUUID();
        const b = randomBytes(16);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    };
    const isId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    const fail = (message, code) => { const e = new Error(message); if (code) e.code = code; return e; };
    const zero = (value) => { if (value && value.fill) value.fill(0); };

    function bytesToBase64(value) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 32768) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
        }
        return root.btoa(binary);
    }
    function base64ToBytes(text, maxLength = MAX_PLAINTEXT_BYTES * 2) {
        if (typeof text !== 'string' || !text.length || text.length > Math.ceil(maxLength / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4) {
            throw fail('Invalid base64 value.', 'E2EE_FORMAT');
        }
        let binary;
        try { binary = root.atob(text); } catch (_) { throw fail('Invalid base64 value.', 'E2EE_FORMAT'); }
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        if (out.length > maxLength) throw fail('Encrypted value is too large.', 'E2EE_FORMAT');
        return out;
    }
    const bytesToBase64Url = (bytes) => bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    function base64UrlToBytes(text) {
        if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw fail('Invalid recovery key.', 'E2EE_FORMAT');
        const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4);
        return base64ToBytes(padded, 64);
    }

    function validatePassphrase(passphrase) {
        if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 256) {
            throw fail('Use an encryption passphrase of 12 to 256 characters.', 'E2EE_PASSPHRASE');
        }
    }
    function validateKdf(kdf) {
        if (!kdf || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256' || !Number.isInteger(kdf.iterations) ||
            kdf.iterations < KDF_ITERATIONS || kdf.iterations > MAX_KDF_ITERATIONS) {
            throw fail('Unsupported or unsafe key-derivation parameters.', 'E2EE_KDF');
        }
        const salt = base64ToBytes(kdf.salt, 64);
        if (salt.length < 16 || salt.length > 64) throw fail('Invalid key-derivation salt.', 'E2EE_KDF');
        return salt;
    }
    function validateWrap(wrap) {
        if (!wrap || typeof wrap !== 'object') throw fail('Invalid wrapped key.', 'E2EE_FORMAT');
        const iv = base64ToBytes(wrap.iv, 12);
        const ciphertext = base64ToBytes(wrap.ciphertext, 48);
        if (iv.length !== 12 || ciphertext.length !== 48) throw fail('Invalid wrapped key dimensions.', 'E2EE_FORMAT');
        return { iv, ciphertext };
    }
    function validateKeyEnvelope(envelope, accountId) {
        if (!envelope || envelope.format !== FORMAT_KEY || envelope.version !== VERSION || !isId(envelope.keyId) ||
            !isId(envelope.accountId) || (accountId && envelope.accountId !== accountId)) {
            throw fail('Invalid or unsupported account key envelope.', 'E2EE_FORMAT');
        }
        const salt = validateKdf(envelope.kdf);
        const wrap = validateWrap(envelope.wrap);
        const recovery = validateWrap(envelope.recovery);
        return { envelope, salt, wrap, recovery };
    }

    function deriveMain(passphrase, salt, iterations) {
        const subtle = subtleOf();
        return subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveBits'])
            .then((base) => subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256))
            .then((bits) => new Uint8Array(bits));
    }
    function deriveWorker(passphrase, salt, iterations) {
        return new Promise((resolve, reject) => {
            let worker;
            try {
                const url = new URL('e2ee-worker.js', root.location.href).href;
                worker = new root.Worker(url);
            } catch (err) { reject(err); return; }
            const timer = setTimeout(() => { worker.terminate(); reject(fail('Key derivation took too long.', 'E2EE_KDF')); }, 120000);
            const id = randomId();
            worker.onmessage = (event) => {
                if (!event.data || event.data.id !== id) return;
                clearTimeout(timer);
                worker.terminate();
                if (event.data.error) reject(fail('Key derivation failed.', 'E2EE_KDF'));
                else resolve(new Uint8Array(event.data.bits));
            };
            worker.onerror = () => {
                clearTimeout(timer);
                worker.terminate();
                reject(fail('The key-derivation worker could not be loaded.', 'E2EE_KDF'));
            };
            worker.postMessage({ id, passphrase, salt, iterations });
        });
    }
    async function deriveBits(passphrase, salt, iterations) {
        validatePassphrase(passphrase);
        if (!Number.isInteger(iterations) || iterations < KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
            throw fail('Unsupported or unsafe key-derivation parameters.', 'E2EE_KDF');
        }
        if (salt.length < 16 || salt.length > 64) throw fail('Invalid key-derivation salt.', 'E2EE_KDF');
        if (root.Worker && root.location && /^https?:$/.test(root.location.protocol)) {
            return deriveWorker(passphrase, salt, iterations);
        }
        if (!workerWarning && typeof console !== 'undefined') {
            workerWarning = true;
            console.warn('Remmin E2EE: no Web Worker is available; using the same PBKDF2 parameters on the main thread.');
        }
        return deriveMain(passphrase, salt, iterations);
    }
    async function importKek(bytes) {
        const key = await subtleOf().importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        zero(bytes);
        return key;
    }
    const wrapAad = (accountId, keyId, purpose) => encoder.encode(`Remmin key wrap v1\n${accountId}\n${keyId}\n${purpose}`);
    const chunkAad = (headerText, index) => encoder.encode(`${headerText}\n${index}`);

    async function encryptRawKey(raw, key, accountId, keyId, purpose) {
        const iv = randomBytes(12);
        const encrypted = await subtleOf().encrypt({
            name: 'AES-GCM', iv, additionalData: wrapAad(accountId, keyId, purpose), tagLength: 128
        }, key, raw);
        const out = { iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(encrypted)) };
        zero(iv);
        zero(new Uint8Array(encrypted));
        return out;
    }
    async function decryptRawKey(wrap, key, accountId, keyId, purpose) {
        const valid = validateWrap(wrap);
        try {
            const raw = await subtleOf().decrypt({
                name: 'AES-GCM', iv: valid.iv, additionalData: wrapAad(accountId, keyId, purpose), tagLength: 128
            }, key, valid.ciphertext);
            if (raw.byteLength !== 32) throw new Error('bad key length');
            return new Uint8Array(raw);
        } catch (_) {
            throw fail('Unable to unlock the account key. Check the encryption passphrase or recovery key.', 'E2EE_UNLOCK');
        } finally { zero(valid.iv); zero(valid.ciphertext); }
    }
    async function importDek(raw) {
        const key = await subtleOf().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        zero(raw);
        return key;
    }

    async function createKeyEnvelope(accountId, passphrase) {
        if (!isId(accountId)) throw fail('Invalid account id.', 'E2EE_FORMAT');
        validatePassphrase(passphrase);
        const subtle = subtleOf();
        const keyId = randomId();
        const salt = randomBytes(16);
        const raw = randomBytes(32);
        let kekBytes, recoveryRaw;
        try {
            kekBytes = await deriveBits(passphrase, salt, KDF_ITERATIONS);
            const kek = await importKek(kekBytes);
            const wrap = await encryptRawKey(raw, kek, accountId, keyId, 'passphrase');
            recoveryRaw = randomBytes(32);
            const recoverySecret = RECOVERY_PREFIX + bytesToBase64Url(recoveryRaw);
            const recoveryKey = await subtle.importKey('raw', recoveryRaw, { name: 'AES-GCM' }, false, ['encrypt']);
            const recovery = await encryptRawKey(raw, recoveryKey, accountId, keyId, 'recovery');
            const dek = await importDek(raw);
            return {
                envelope: {
                    format: FORMAT_KEY, version: VERSION, accountId, keyId,
                    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS, salt: bytesToBase64(salt) },
                    wrap, recovery
                },
                dek,
                recoveryKey: recoverySecret
            };
        } finally {
            zero(raw); zero(salt); zero(kekBytes); zero(recoveryRaw);
        }
    }

    async function unwrapRaw(envelope, secret, accountId) {
        const valid = validateKeyEnvelope(envelope, accountId);
        if (typeof secret !== 'string' || !secret) throw fail('Enter the encryption passphrase or recovery key.', 'E2EE_UNLOCK');
        if (secret.startsWith(RECOVERY_PREFIX)) {
            const recoveryRaw = base64UrlToBytes(secret.slice(RECOVERY_PREFIX.length));
            if (recoveryRaw.length !== 32) throw fail('Invalid recovery key.', 'E2EE_UNLOCK');
            try {
                const key = await subtleOf().importKey('raw', recoveryRaw, { name: 'AES-GCM' }, false, ['decrypt']);
                const raw = await decryptRawKey(envelope.recovery, key, envelope.accountId, envelope.keyId, 'recovery');
                return { raw, recovery: true };
            } finally { zero(recoveryRaw); }
        }
        validatePassphrase(secret);
        let kekBytes;
        try {
            kekBytes = await deriveBits(secret, valid.salt, envelope.kdf.iterations);
            const kek = await importKek(kekBytes);
            const raw = await decryptRawKey(envelope.wrap, kek, envelope.accountId, envelope.keyId, 'passphrase');
            return { raw, recovery: false };
        } finally { zero(kekBytes); zero(valid.salt); }
    }
    async function unlockKeyEnvelope(envelope, secret, accountId) {
        const unwrapped = await unwrapRaw(envelope, secret, accountId);
        try { return { dek: await importDek(unwrapped.raw), recovery: unwrapped.recovery }; }
        finally { zero(unwrapped.raw); }
    }

    async function changePassphrase(envelope, oldSecret, newPassphrase, accountId) {
        validatePassphrase(newPassphrase);
        const unwrapped = await unwrapRaw(envelope, oldSecret, accountId);
        let kekBytes;
        const salt = randomBytes(16);
        try {
            kekBytes = await deriveBits(newPassphrase, salt, KDF_ITERATIONS);
            const kek = await importKek(kekBytes);
            const wrap = await encryptRawKey(unwrapped.raw, kek, envelope.accountId, envelope.keyId, 'passphrase');
            const dek = await importDek(unwrapped.raw);
            return {
                envelope: {
                    format: FORMAT_KEY, version: VERSION, accountId: envelope.accountId, keyId: envelope.keyId,
                    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS, salt: bytesToBase64(salt) },
                    wrap, recovery: envelope.recovery
                },
                dek
            };
        } finally { zero(unwrapped.raw); zero(kekBytes); zero(salt); }
    }

    function parseHeader(headerText, expected = {}) {
        if (typeof headerText !== 'string' || !headerText.length || headerText.length > 16384) {
            throw fail('Invalid encrypted-data header.', 'E2EE_FORMAT');
        }
        let h;
        try { h = JSON.parse(headerText); } catch (_) { throw fail('Invalid encrypted-data header.', 'E2EE_FORMAT'); }
        if (!h || h.format !== FORMAT_DATA || h.version !== VERSION || !['sync', 'export'].includes(h.purpose) ||
            !isId(h.accountId) || !isId(h.keyId) || !isId(h.generation) ||
            !Number.isInteger(h.chunkSize) || h.chunkSize < MIN_CHUNK_SIZE || h.chunkSize > MAX_CHUNK_SIZE ||
            !Number.isInteger(h.chunkCount) || h.chunkCount < 0 || h.chunkCount > Math.ceil(MAX_PLAINTEXT_BYTES / MIN_CHUNK_SIZE) ||
            !Number.isInteger(h.plaintextSize) || h.plaintextSize < 0 || h.plaintextSize > MAX_PLAINTEXT_BYTES ||
            h.chunkCount !== Math.ceil(h.plaintextSize / h.chunkSize)) {
            throw fail('Invalid or unsupported encrypted-data header.', 'E2EE_FORMAT');
        }
        for (const key of ['accountId', 'keyId', 'purpose', 'generation']) {
            if (expected[key] !== undefined && h[key] !== expected[key]) throw fail('Encrypted data belongs to a different account, key or purpose.', 'E2EE_AAD');
        }
        return h;
    }

    async function encryptBlob(blob, options) {
        subtleOf();
        if (!blob || !Number.isFinite(blob.size) || typeof blob.slice !== 'function') throw fail('A Blob is required.', 'E2EE_FORMAT');
        const {
            dek, accountId, keyId, purpose = 'sync', generation = null, chunkSize = CHUNK_SIZE,
            onChunk = null, collectChunks = false, onProgress = null
        } = options || {};
        const actualGeneration = generation || randomId();
        if (!dek || !isId(accountId) || !isId(keyId) || !['sync', 'export'].includes(purpose) || !isId(actualGeneration) ||
            !Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE ||
            blob.size < 0 || blob.size > MAX_PLAINTEXT_BYTES) {
            throw fail('Invalid encryption parameters or input size.', 'E2EE_FORMAT');
        }
        const header = {
            format: FORMAT_DATA, version: VERSION, purpose, accountId, keyId, generation: actualGeneration,
            chunkSize, chunkCount: Math.ceil(blob.size / chunkSize), plaintextSize: blob.size
        };
        const headerText = JSON.stringify(header);
        parseHeader(headerText, { accountId, keyId, purpose, generation: actualGeneration });
        const chunks = [];
        for (let index = 0; index < header.chunkCount; index++) {
            const start = index * chunkSize;
            const plain = await blob.slice(start, Math.min(start + chunkSize, blob.size)).arrayBuffer();
            const iv = randomBytes(12);
            let encrypted;
            try {
                encrypted = await subtleOf().encrypt({
                    name: 'AES-GCM', iv, additionalData: chunkAad(headerText, index), tagLength: 128
                }, dek, plain);
                const record = { index, iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(encrypted)) };
                if (collectChunks) chunks.push(record);
                if (onChunk) await onChunk(record, { header, headerText, generation: actualGeneration });
                if (onProgress) onProgress(index + 1, header.chunkCount);
            } finally {
                zero(new Uint8Array(plain)); zero(iv); if (encrypted) zero(new Uint8Array(encrypted));
            }
        }
        return { header, headerText, generation: actualGeneration, chunks: collectChunks ? chunks : undefined };
    }

    function chunkExpectedLength(header, index) {
        const start = index * header.chunkSize;
        return Math.min(header.chunkSize, header.plaintextSize - start);
    }
    async function decryptChunks(options) {
        subtleOf();
        const { headerText, chunks = null, getChunk = null, dek, accountId, keyId, purpose, onProgress = null } = options || {};
        const header = parseHeader(headerText, { accountId, keyId, purpose });
        if (!dek || (!Array.isArray(chunks) && typeof getChunk !== 'function')) throw fail('Invalid decryption parameters.', 'E2EE_FORMAT');
        if (Array.isArray(chunks) && chunks.length !== header.chunkCount) throw fail('Encrypted chunk count does not match the header.', 'E2EE_FORMAT');
        const parts = [];
        let total = 0;
        for (let index = 0; index < header.chunkCount; index++) {
            const record = Array.isArray(chunks) ? chunks[index] : await getChunk(index, header);
            if (!record || record.format && record.format !== FORMAT_CHUNK || record.version && record.version !== VERSION || record.index !== index) {
                throw fail('Invalid encrypted chunk.', 'E2EE_FORMAT');
            }
            const iv = base64ToBytes(record.iv, 12);
            const ciphertext = base64ToBytes(record.ciphertext, header.chunkSize + 16);
            const expected = chunkExpectedLength(header, index);
            if (iv.length !== 12 || ciphertext.length !== expected + 16) throw fail('Encrypted chunk has an invalid length.', 'E2EE_FORMAT');
            let plain;
            try {
                plain = await subtleOf().decrypt({
                    name: 'AES-GCM', iv, additionalData: chunkAad(headerText, index), tagLength: 128
                }, dek, ciphertext);
            } catch (_) {
                throw fail('Unable to decrypt Remmin data: the key is wrong or the ciphertext was changed.', 'E2EE_DECRYPT');
            } finally { zero(iv); zero(ciphertext); }
            if (plain.byteLength !== expected) throw fail('Decrypted chunk has an invalid length.', 'E2EE_FORMAT');
            total += plain.byteLength;
            parts.push(new Blob([plain]));
            if (onProgress) onProgress(index + 1, header.chunkCount);
        }
        if (total !== header.plaintextSize) throw fail('Decrypted data has an invalid length.', 'E2EE_FORMAT');
        return new Blob(parts, { type: 'application/json' });
    }

    function makeExportBlob(result) {
        if (!result || !Array.isArray(result.chunks)) throw fail('Missing encrypted export chunks.', 'E2EE_FORMAT');
        const parts = ['{"format":', JSON.stringify(FORMAT_EXPORT), ',"version":1,"header":', JSON.stringify(result.headerText), ',"chunks":['];
        result.chunks.forEach((chunk, i) => {
            parts.push(`${i ? ',' : ''}{"index":${chunk.index},"iv":${JSON.stringify(chunk.iv)},"ciphertext":${JSON.stringify(chunk.ciphertext)}}`);
        });
        parts.push(']}');
        return new Blob(parts, { type: 'application/json' });
    }
    function parseExport(text) {
        let value;
        try { value = JSON.parse(text); } catch (_) { throw fail('This is not a Remmin encrypted export.', 'E2EE_FORMAT'); }
        if (!value || value.format !== FORMAT_EXPORT || value.version !== VERSION || typeof value.header !== 'string' || !Array.isArray(value.chunks)) {
            throw fail('Invalid or unsupported Remmin encrypted export.', 'E2EE_FORMAT');
        }
        const header = parseHeader(value.header, { purpose: 'export' });
        if (value.chunks.length !== header.chunkCount) throw fail('Encrypted export chunk count does not match.', 'E2EE_FORMAT');
        return { header, headerText: value.header, chunks: value.chunks };
    }

    return {
        FORMAT_KEY, FORMAT_DATA, FORMAT_MANIFEST, FORMAT_CHUNK, FORMAT_EXPORT, VERSION,
        CHUNK_SIZE, MAX_PLAINTEXT_BYTES, KDF_ITERATIONS, MAX_KDF_ITERATIONS, RECOVERY_PREFIX,
        randomId, randomBytes, bytesToBase64, base64ToBytes, bytesToBase64Url, base64UrlToBytes,
        validateKeyEnvelope, createKeyEnvelope, unlockKeyEnvelope, changePassphrase,
        parseHeader, encryptBlob, decryptChunks, makeExportBlob, parseExport,
        isSupported: () => !!(cryptoOf() && cryptoOf().subtle && cryptoOf().getRandomValues)
    };
});
