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
    // Filtered to voices this runtime can actually download (PATH_MAP) and
    // that are not blocked for quality (see BLOCKED).
    async function voices() {
        if (_voices) return _voices;
        const tts = await load();
        const all = await tts.voices();
        const downloadable = new Set(Object.keys(tts.PATH_MAP || {}));
        _voices = all.filter((v) => !BLOCKED.has(v.key) && (!downloadable.size || downloadable.has(v.key)));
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

    // Which voices are downloaded and ready to use (blocked voices hidden)
    async function stored() {
        const tts = await load();
        const list = await tts.stored();
        return list.filter((k) => !BLOCKED.has(k));
    }

    // Delete downloaded models of blocked voices from the browser cache.
    // Returns the list of removed voice keys.
    async function purgeBlocked() {
        const tts = await load();
        const raw = await tts.stored();
        const removed = [];
        for (const k of raw) {
            if (BLOCKED.has(k)) {
                await tts.remove(k);
                removed.push(k);
            }
        }
        return removed;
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

    // ---- Quality curation ----
    // Voices that are broken or sound clearly bad: never listed, offered for
    // download, or auto-selected. Sources: UTMOS naturalness benchmark MOS
    // (1-5) from the Loudness.ai/piper-voices-ranked dataset (Oct 2026),
    // listening tests by quick-tts.com, Home Assistant community reports.
    // Kept despite MOS < 3.0 on explicit request / listening tests (their
    // rating is shown in the picker so users can judge): nl_BE-rdh-medium
    // (2.8), fr_FR-tom-medium (2.8), uk_UA-ukrainian_tts-medium (2.6).
    const BLOCKED = new Set([
        // MOS < 3.0 (poor naturalness)
        'nl_NL-mls-medium',         // 2.2 — 52-speaker model, runtime forces speaker 0 (worst speaker)
        'nl_NL-mls_5809-low',       // 2.7
        'nl_NL-mls_7432-low',       // 2.6
        'de_DE-mls-medium',         // 2.5 — 236-speaker model, speaker 0
        'de_DE-ramona-low',         // 2.5
        'fr_FR-mls-medium',         // 2.7 — 125-speaker model, speaker 0
        'fr_FR-mls_1840-low',       // 2.8
        'es_ES-mls_10246-low',      // 1.7
        'pl_PL-mls_6892-low',       // 2.7
        'vi_VN-25hours_single-low', // 2.0
        'ne_NP-google-x_low',       // 2.4
        'kk_KZ-raya-x_low',         // 2.8
        'it_IT-riccardo-x_low',     // 2.8
        'pt_BR-edresson-low',       // 3.0 — also throws inference errors
        'uk_UA-lada-x_low',         // 2.7
        // Listening tests: dated corpus / prosody bugs / research model
        'en_US-arctic-medium',
        'en_US-l2arctic-medium',
        'en_US-norman-medium',
        'en_GB-southern_english_female-low',
        'en_GB-northern_english_male-medium',
        // x_low tier: 16 kHz output, telephony-grade — unsuitable for reading aloud
        'nl_BE-nathalie-x_low',
        'nl_BE-rdh-x_low',
        'de_DE-eva_k-x_low',
        'es_ES-carlfm-x_low',
        'ca_ES-upc_ona-x_low',
        'ca_ES-upc_pau-x_low',
        'zh_CN-huayan-x_low',
        'vi_VN-vivos-x_low',
        'kk_KZ-iseke-x_low',
        // Broken in this runtime: 8-speaker model whose speaker 0 is "amused"
        // (neutral is speaker 4, but predict() hardcodes speakerId = 0)
        'de_DE-thorsten_emotional-medium'
    ]);

    // MOS naturalness rating (1-5) per voice, from the same benchmark as
    // BLOCKED. Only commercially-licensed voices were benchmarked, so many
    // voices have no rating (shown as "not rated" in the picker).
    // Multi-speaker models are rated on speaker 0 — the only speaker this
    // runtime can play (predict() hardcodes speakerId = 0).
    const RATINGS = {
        "ca_ES-upc_ona-x_low": 3.22,
        "ca_ES-upc_pau-x_low": 3.39,
        "de_DE-eva_k-x_low": 3.33,
        "de_DE-karlsson-low": 3.65,
        "de_DE-kerstin-low": 3.41,
        "de_DE-mls-medium": 2.54,  // multi-speaker: speaker 0
        "de_DE-ramona-low": 2.48,
        "de_DE-thorsten-low": 3.2,
        "el_GR-rapunzelina-low": 3.06,
        "en_GB-alan-low": 4.09,
        "en_GB-cori-high": 4.15,
        "en_GB-cori-medium": 4.07,
        "en_GB-southern_english_female-low": 4.07,
        "en_US-amy-low": 4.37,
        "en_US-bryce-medium": 4.29,
        "en_US-danny-low": 4.22,
        "en_US-john-medium": 4.27,
        "en_US-kathleen-low": 4.18,
        "en_US-kristin-medium": 4.29,
        "en_US-libritts-high": 4.01,  // multi-speaker: speaker 0
        "en_US-ljspeech-high": 4.07,
        "en_US-ljspeech-medium": 4.17,
        "en_US-norman-medium": 4.03,
        "es_ES-carlfm-x_low": 3.12,
        "es_ES-mls_10246-low": 1.69,
        "es_ES-mls_9972-low": 3.28,
        "es_MX-claude-high": 3.49,
        "fa_IR-gyro-medium": 3.9,
        "fi_FI-harri-low": 3.4,
        "fr_FR-gilles-low": 3.36,
        "fr_FR-mls-medium": 2.74,  // multi-speaker: speaker 0
        "fr_FR-mls_1840-low": 2.81,
        "fr_FR-siwis-low": 3.06,
        "fr_FR-tom-medium": 2.84,
        "is_IS-bui-medium": 3.43,
        "is_IS-salka-medium": 3.61,
        "is_IS-steinn-medium": 3.79,
        "is_IS-ugla-medium": 3.56,
        "it_IT-riccardo-x_low": 2.76,
        "kk_KZ-iseke-x_low": 3.03,
        "kk_KZ-issai-high": 3.13,  // multi-speaker: speaker 0
        "kk_KZ-raya-x_low": 2.84,
        "ne_NP-google-x_low": 2.42,  // multi-speaker: speaker 0
        "nl_BE-nathalie-x_low": 3.54,
        "nl_BE-rdh-medium": 2.84,
        "nl_BE-rdh-x_low": 3.19,
        "nl_NL-mls-medium": 2.18,  // multi-speaker: speaker 0
        "nl_NL-mls_5809-low": 2.65,
        "nl_NL-mls_7432-low": 2.61,
        "pl_PL-mls_6892-low": 2.74,
        "pt_BR-edresson-low": 2.99,
        "sl_SI-artur-medium": 3.46,
        "sv_SE-nst-medium": 3.65,
        "uk_UA-lada-x_low": 2.66,
        "uk_UA-ukrainian_tts-medium": 2.58,  // multi-speaker: speaker 0
        "vi_VN-25hours_single-low": 2.0,
        "zh_CN-huayan-x_low": 3.7
    };

    // Popular voices per language (curated shortlist for the picker).
    // All IDs verified against PATH_MAP in vendor/piper/piper-tts-web.js.
    // Blocked voices (see BLOCKED) are filtered out at runtime.
    const POPULAR = {
        en: ['en_US-lessac-high', 'en_US-ryan-high', 'en_US-hfc_female-medium', 'en_GB-alan-medium', 'en_GB-cori-high', 'en_US-amy-medium'],
        nl: ['nl_BE-nathalie-medium', 'nl_BE-rdh-medium'],
        de: ['de_DE-thorsten-high', 'de_DE-thorsten-medium'],
        fr: ['fr_FR-siwis-medium', 'fr_FR-upmc-medium', 'fr_FR-tom-medium'],
        es: ['es_ES-sharvard-medium', 'es_ES-davefx-medium', 'es_MX-claude-high'],
        it: ['it_IT-paola-medium'],
        pt: ['pt_BR-faber-medium', 'pt_PT-tugão-medium'],
        zh: ['zh_CN-huayan-medium'],
        pl: ['pl_PL-gosia-medium', 'pl_PL-darkman-medium', 'pl_PL-mc_speech-medium'],
        ru: ['ru_RU-irina-medium', 'ru_RU-denis-medium', 'ru_RU-dmitri-medium'],
        uk: ['uk_UA-ukrainian_tts-medium'],
        cs: ['cs_CZ-jirka-medium'],
        sk: ['sk_SK-lili-medium'],
        ro: ['ro_RO-mihai-medium'],
        hu: ['hu_HU-anna-medium', 'hu_HU-berta-medium', 'hu_HU-imre-medium'],
        el: ['el_GR-rapunzelina-low'],
        tr: ['tr_TR-dfki-medium', 'tr_TR-fahrettin-medium', 'tr_TR-fettah-medium'],
        ar: ['ar_JO-kareem-medium'],
        fa: ['fa_IR-amir-medium', 'fa_IR-gyro-medium'],
        da: ['da_DK-talesyntese-medium'],
        sv: ['sv_SE-nst-medium'],
        fi: ['fi_FI-harri-medium'],
        no: ['no_NO-talesyntese-medium'],
        is: ['is_IS-bui-medium', 'is_IS-salka-medium'],
        ca: ['ca_ES-upc_ona-medium'],
        vi: ['vi_VN-vais1000-medium']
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
        da: 'Hej! Sådan lyder jeg, når jeg læser dine noter højt.',
        sv: 'Hej! Så här låter jag när jag läser dina anteckningar högt.',
        fi: 'Hei! Tältä kuulostan, kun luen muistipanosi ääneen.',
        no: 'Hei! Slik høres jeg ut når jeg leser notatene dine høyt.',
        is: 'Hæ! Svona hljóma ég þegar ég les glósurnar þínar upphátt.',
        ca: 'Hola! Així sonó quan llegeixo les teves notes en veu alta.',
        vi: 'Xin chào! Đây là giọng của tôi khi đọc ghi chú của bạn thành tiếng.'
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

    // Pick the best voice for a language. Downloaded (unblocked) voices win,
    // then the curated POPULAR shortlist, then quality tier. Blocked voices
    // are already filtered out of voices()/stored(). Returns null if none.
    async function voiceForLang(lang) {
        lang = String(lang || 'en').slice(0, 2).toLowerCase();
        const all = await voices();
        const storedSet = new Set(await stored());
        const popular = new Set(POPULAR[lang] || []);
        const candidates = all
            .filter((v) => langOfVoice(v.key) === lang)
            .sort((a, b) => {
                const sa = storedSet.has(a.key) ? 0 : 1;
                const sb = storedSet.has(b.key) ? 0 : 1;
                if (sa !== sb) return sa - sb;
                // Then prefer the curated shortlist
                const pa = popular.has(a.key) ? 0 : 1;
                const pb = popular.has(b.key) ? 0 : 1;
                if (pa !== pb) return pa - pb;
                // Then higher quality: high > medium > low > x_low
                const q = { high: 0, medium: 1, low: 2, x_low: 3 };
                const qa = q[(a.quality || 'medium').toLowerCase()] ?? 1;
                const qb = q[(b.quality || 'medium').toLowerCase()] ?? 1;
                return qa - qb;
            });
        return candidates.length ? candidates[0].key : null;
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

    // MOS rating (1-5) for a voice, or null when not benchmarked
    function ratingOf(voiceId) {
        const r = RATINGS[voiceId];
        return r == null ? null : r;
    }

    // Whether a voice is blocked for quality (see BLOCKED)
    function isBlocked(voiceId) {
        return BLOCKED.has(voiceId);
    }

    return { load, voices, voicesByLang, stored, download, remove, flush, speak,
        popularVoices, POPULAR, SAMPLES, langOfVoice, sampleForVoice, voiceForLang,
        purgeBlocked, ratingOf, isBlocked, RATINGS, BLOCKED };
})();
