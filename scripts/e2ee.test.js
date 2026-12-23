'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto, randomBytes } = require('crypto');

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true, writable: true });
const E = require('../e2ee.js');

const PASSPHRASE = 'correct horse battery staple';
let accountId, created, unlocked;

before(async () => {
    accountId = E.randomId();
    created = await E.createKeyEnvelope(accountId, PASSPHRASE);
    unlocked = await E.unlockKeyEnvelope(created.envelope, PASSPHRASE, accountId);
});

const copy = (value) => JSON.parse(JSON.stringify(value));
const keyOptions = (purpose = 'export') => ({
    dek: unlocked.dek, accountId, keyId: created.envelope.keyId, purpose
});

async function rejectsWith(promise, code) {
    await assert.rejects(promise, (err) => {
        assert.equal(err.code, code, err.message);
        return true;
    });
}

test('key envelope unlocks with passphrase and recovery, and DEK is non-extractable', async () => {
    assert.equal(created.envelope.format, E.FORMAT_KEY);
    assert.equal(created.dek.extractable, false);
    assert.equal(unlocked.dek.extractable, false);
    const recovery = await E.unlockKeyEnvelope(created.envelope, created.recoveryKey, accountId);
    assert.equal(recovery.recovery, true);
    assert.equal(recovery.dek.extractable, false);
    await rejectsWith(E.unlockKeyEnvelope(created.envelope, 'wrong passphrase', accountId), 'E2EE_UNLOCK');
});

test('passphrase change re-wraps the same data key and preserves recovery', async () => {
    const changed = await E.changePassphrase(created.envelope, PASSPHRASE, 'a different long passphrase', accountId);
    assert.equal(changed.envelope.keyId, created.envelope.keyId);
    assert.equal(changed.dek.extractable, false);
    const withNew = await E.unlockKeyEnvelope(changed.envelope, 'a different long passphrase', accountId);
    assert.equal(withNew.recovery, false);
    await rejectsWith(E.unlockKeyEnvelope(changed.envelope, PASSPHRASE, accountId), 'E2EE_UNLOCK');
    const withRecovery = await E.unlockKeyEnvelope(changed.envelope, created.recoveryKey, accountId);
    assert.equal(withRecovery.recovery, true);

    const input = new Blob(['same plaintext after re-wrap']);
    const encrypted = await E.encryptBlob(input, { ...keyOptions(), dek: withNew.dek, collectChunks: true });
    const decrypted = await E.decryptChunks({ headerText: encrypted.headerText, chunks: encrypted.chunks, ...keyOptions(), dek: withNew.dek });
    assert.equal(await decrypted.text(), 'same plaintext after re-wrap');
});

test('multiple chunks and empty input round-trip', async () => {
    const bytes = randomBytes(150000);
    const input = new Blob([bytes]);
    const encrypted = await E.encryptBlob(input, { ...keyOptions(), chunkSize: 65536, collectChunks: true });
    assert.equal(encrypted.header.chunkCount, 3);
    assert.equal(encrypted.chunks.length, 3);
    const decrypted = await E.decryptChunks({ headerText: encrypted.headerText, chunks: encrypted.chunks, ...keyOptions() });
    assert.deepEqual(Buffer.from(await decrypted.arrayBuffer()), bytes);

    const empty = await E.encryptBlob(new Blob([]), { ...keyOptions(), collectChunks: true });
    assert.equal(empty.header.chunkCount, 0);
    const emptyOut = await E.decryptChunks({ headerText: empty.headerText, chunks: empty.chunks, ...keyOptions() });
    assert.equal(emptyOut.size, 0);
});

test('export envelope round-trips through its JSON representation', async () => {
    const input = new Blob([JSON.stringify({ notes: [{ id: 'n1', title: 'secret' }] })]);
    const encrypted = await E.encryptBlob(input, { ...keyOptions(), collectChunks: true });
    const wire = await E.makeExportBlob(encrypted).text();
    const parsed = E.parseExport(wire);
    const decrypted = await E.decryptChunks({
        headerText: parsed.headerText, chunks: parsed.chunks, ...keyOptions()
    });
    assert.deepEqual(JSON.parse(await decrypted.text()), { notes: [{ id: 'n1', title: 'secret' }] });
});

test('ciphertext, nonce, header, purpose and chunk index tampering fail closed', async () => {
    const input = new Blob([randomBytes(70000)]);
    const encrypted = await E.encryptBlob(input, { ...keyOptions(), chunkSize: 65536, collectChunks: true });
    const decrypt = (value) => E.decryptChunks({
        headerText: value.headerText, chunks: value.chunks, ...keyOptions()
    });

    const cipherTampered = copy(encrypted);
    const raw = E.base64ToBytes(cipherTampered.chunks[0].ciphertext);
    raw[0] ^= 1;
    cipherTampered.chunks[0].ciphertext = E.bytesToBase64(raw);
    await rejectsWith(decrypt(cipherTampered), 'E2EE_DECRYPT');

    const ivTampered = copy(encrypted);
    const iv = E.base64ToBytes(ivTampered.chunks[0].iv);
    iv[0] ^= 1;
    ivTampered.chunks[0].iv = E.bytesToBase64(iv);
    await rejectsWith(ivTampered ? decrypt(ivTampered) : Promise.reject(new Error('missing')), 'E2EE_DECRYPT');

    const indexTampered = copy(encrypted);
    indexTampered.chunks[1].index = 0;
    await rejectsWith(decrypt(indexTampered), 'E2EE_FORMAT');

    const headerTampered = copy(encrypted);
    const header = JSON.parse(headerTampered.headerText);
    header.plaintextSize -= 1;
    headerTampered.headerText = JSON.stringify(header);
    await rejectsWith(decrypt(headerTampered), 'E2EE_DECRYPT');

    await rejectsWith(E.decryptChunks({
        headerText: encrypted.headerText, chunks: encrypted.chunks,
        ...keyOptions('sync')
    }), 'E2EE_AAD');
});

test('unsafe KDF parameters and unknown envelope versions are rejected', () => {
    const low = copy(created.envelope);
    low.kdf.iterations = E.KDF_ITERATIONS - 1;
    assert.throws(() => E.validateKeyEnvelope(low, accountId), /key-derivation/);
    const high = copy(created.envelope);
    high.kdf.iterations = E.MAX_KDF_ITERATIONS + 1;
    assert.throws(() => E.validateKeyEnvelope(high, accountId), /key-derivation/);
    const version = copy(created.envelope);
    version.version = 99;
    assert.throws(() => E.validateKeyEnvelope(version, accountId), /envelope/);
});

test('same plaintext receives fresh nonces and ciphertext', async () => {
    const input = new Blob(['repeat me']);
    const first = await E.encryptBlob(input, { ...keyOptions(), collectChunks: true });
    const second = await E.encryptBlob(input, { ...keyOptions(), collectChunks: true });
    assert.notEqual(first.chunks[0].iv, second.chunks[0].iv);
    assert.notEqual(first.chunks[0].ciphertext, second.chunks[0].ciphertext);
});

test('missing Web Crypto fails closed', async () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
    try {
        assert.equal(E.isSupported(), false);
        await assert.rejects(E.encryptBlob(new Blob(['x']), keyOptions()), /Web Crypto/);
    } finally { Object.defineProperty(globalThis, 'crypto', saved); }
});
