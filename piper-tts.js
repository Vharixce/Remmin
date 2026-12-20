/* Piper TTS wrapper for Remmin
 * Local neural text-to-speech using Piper (via @mintplex-labs/piper-tts-web).
 * Runtime files are vendored in /vendor/piper/; voice models are downloaded
 * from HuggingFace on first use and cached in the browser's OPFS.
 * Requires WebAssembly SIMD support. */

const PiperTTS = (() => {
    let _tts = null;       // the imported piper-tts-web module
    let _loading = null;   // pending import promise
    let _voices = null;    // cached voice list

    // Load the Piper library (once)
    async function load() {
        if (_tts) return _tts;
        if (_loading) return _loading;
        _loading = import('./vendor/piper/piper-tts-web.js').then((m) => { _tts = m; return m; });
        return _loading;
    }

    // All available voices: [{ key, name, language, quality, ... }]
    async function voices() {
        if (_voices) return _voices;
        const tts = await load();
        _voices = await tts.voices();
        return _voices;
    }

    // Voices grouped by language, for the picker
    async function voicesByLang() {
        const all = await voices();
        const byLang = {};
        all.forEach((v) => {
            const lang = (v.language || v.key || '').split('_')[0] || 'en';
            (byLang[lang] = byLang[lang] || []).push(v);
        });
        return byLang;
    }

    // Which voices are downloaded and ready to use
    async function stored() {
        const tts = await load();
        return tts.stored();
    }

    // Download a voice model (with progress callback)
    async function download(voiceId, onProgress) {
        const tts = await load();
        return tts.download(voiceId, onProgress);
    }

    // Remove a downloaded voice
    async function remove(voiceId) {
        const tts = await load();
        return tts.remove(voiceId);
    }

    // Remove all downloaded voices
    async function flush() {
        const tts = await load();
        return tts.flush();
    }

    // Speak text with a Piper voice → returns a Blob (WAV audio)
    async function speak(text, voiceId, onProgress) {
        const tts = await load();
        return tts.predict({ text, voiceId }, onProgress);
    }

    // Popular voices per language (curated shortlist for the picker)
    const POPULAR = {
        en: ['en_US-hfc_female-medium', 'en_US-ryan-high', 'en_GB-alan-medium', 'en_US-amy-medium'],
        nl: ['nl_NL-mls-medium', 'nl_NL-mls-low'],
        de: ['de_DE-thorsten-high', 'de_DE-eva_k-x_low', 'de_DE-kerstin-low'],
        fr: ['fr_FR-siwis-medium', 'fr_FR-upmc-medium'],
        es: ['es_ES-sharvard-medium', 'es_ES-davefx-medium'],
        it: ['it_IT-riccardo-x_low', 'it_IT-paola-medium'],
        pt: ['pt_BR-faber-medium', 'pt_BR-edresson-low'],
        ja: ['ja_JP-test-medium'],
        zh: ['zh_CN-huayan-medium']
    };

    // Get popular voices that exist in the full list
    async function popularVoices() {
        const all = await voices();
        const allKeys = new Set(all.map((v) => v.key));
        const result = [];
        Object.entries(POPULAR).forEach(([lang, keys]) => {
            keys.forEach((k) => { if (allKeys.has(k)) result.push(k); });
        });
        // If none of the popular ones exist, return the first few
        if (!result.length) result.push(...all.slice(0, 8).map((v) => v.key));
        return result;
    }

    return { load, voices, voicesByLang, stored, download, remove, flush, speak, popularVoices, POPULAR };
})();
