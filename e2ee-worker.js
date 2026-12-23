/* PBKDF2 work stays off the UI thread when Remmin is served over HTTP(S). */
'use strict';

self.onmessage = async (event) => {
    const { id, passphrase, salt, iterations } = event.data || {};
    try {
        if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 256 ||
            !Number.isInteger(iterations) || iterations < 600000 || iterations > 2000000 ||
            !(salt instanceof ArrayBuffer) && !ArrayBuffer.isView(salt)) {
            throw new Error('Invalid key-derivation input');
        }
        const saltBytes = salt instanceof ArrayBuffer ? new Uint8Array(salt) : new Uint8Array(salt.buffer, salt.byteOffset, salt.byteLength);
        if (saltBytes.length < 16 || saltBytes.length > 64) throw new Error('Invalid salt');
        const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations }, base, 256);
        self.postMessage({ id, bits }, [bits]);
    } catch (_) {
        self.postMessage({ id, error: 'Key derivation failed' });
    }
};
