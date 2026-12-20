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

    // Sample text per language, for the Try button (in the voice's own language)
    const SAMPLES = {
        en: 'Hi! This is how I sound when I read your notes to you.',
        nl: 'Hoi! Zo klink ik als ik je notities voorlees.',
        de: 'Hallo! So klinge ich, wenn ich dir deine Notizen vorlese.',
        fr: 'Bonjour ! Voici comment je sonne quand je lis vos notes.',
        es: '¡Hola! Así sueno cuando leo tus notas en voz alta.',
        it: 'Ciao! Così suono quando leggo le tue note ad alta voce.',
        pt: 'Olá! É assim que eu souno quando leio suas notas em voz alta.',
        ja: 'こんにちは！これは、メモを読み上げるときの声です。',
        zh: '你好！这是我为你朗读笔记时的声音。',
        pl: 'Cześć! Tak brzmię, gdy czytam twoje notatki na głos.',
        ru: 'Привет! Так я звучу, когда читаю твои заметки вслух.',
        uk: 'Привіт! Так я звучу, коли читаю твої нотатки вголос.',
        cs: 'Ahoj! Takhle zním, když ti čtu poznámky nahlas.',
        sk: 'Ahoj! Takto zniem, keď ti čítam poznámky nahlas.',
        ro: 'Salut! Așa sun când îți citesc notițele cu voce tare.',
        hu: 'Szia! Így szólok, amikor felolvasom a jegyzeteidet.',
        el: 'Γειά σου! Έτσι ακούγομαι όταν διαβάζω τις σημειώσεις σου.',
        tr: 'Merhaba! Notlarını sesli okuduğumda böyle duyuluyorum.',
        ar: 'مرحبا! هكذا أبدو عندما أقرأ ملاحظاتك بصوت عال.',
        fa: 'سلام! اینطوری صدا می‌دم وقتی یادداشت‌هات رو بلند می‌خونم.',
        hi: 'नमस्ते! जब मैं तुम्हारे नोट्स ज़ोर से पढ़ता हूँ तो ऐसी आवाज़ आती है।',
        ko: '안녕하세요! 메모를 소리 내어 읽을 때 제 목소리가 이렇습니다.'
    };

    // Extract the 2-letter language code from a Piper voice ID (e.g. "de_DE-thorsten-high" → "de")
    function langOfVoice(voiceId) {
        return String(voiceId || '').split('_')[0].slice(0, 2).toLowerCase() || 'en';
    }

    // Sample text in the voice's own language
    function sampleForVoice(voiceId) {
        const lang = langOfVoice(voiceId);
        return SAMPLES[lang] || SAMPLES.en;
    }

    // Pick the best downloaded voice for a language.
    // Prefers downloaded voices, then popular ones. Returns null if none available.
    async function voiceForLang(lang) {
        lang = String(lang || 'en').slice(0, 2).toLowerCase();
        const all = await voices();
        const storedList = await stored();
        const storedSet = new Set(storedList);
        // All voices for this language, downloaded first, then by quality
        const candidates = all
            .filter((v) => langOfVoice(v.key) === lang)
            .sort((a, b) => {
                const sa = storedSet.has(a.key) ? 0 : 1;
                const sb = storedSet.has(b.key) ? 0 : 1;
                if (sa !== sb) return sa - sb;
                // Prefer higher quality: high > medium > low > x_low
                const q = { high: 0, medium: 1, low: 2, x_low: 3 };
                const qa = q[(a.quality || 'medium').toLowerCase()] ?? 1;
                const qb = q[(b.quality || 'medium').toLowerCase()] ?? 1;
                return qa - qb;
            });
        if (!candidates.length) return null;
        // Prefer a downloaded voice; otherwise return the best available (will download on first use)
        const downloaded = candidates.find((v) => storedSet.has(v.key));
        return (downloaded || candidates[0]).key;
    }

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

    return { load, voices, voicesByLang, stored, download, remove, flush, speak,
        popularVoices, POPULAR, SAMPLES, langOfVoice, sampleForVoice, voiceForLang };
})();
