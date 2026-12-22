/* Remmin: the languages.
 * The site is written in English (index.html and app.js). This file shows it in another language: it looks up every
 * text that appears on the page in lang/<code>.js (English → translation) and shows the translation instead.
 * What you write yourself (titles, notes, names, files…) is never translated: see RAW and SKIP below.
 *
 *   A new text on the site    write it in English in index.html / app.js, and add it to the files in lang/
 *                             (a text that is not there yet simply shows in English)
 *   {0}, {1}                  a part that differs, e.g. "{0} items selected". It is translated too when it is a known text
 *                             or a date; {0r} = leave it as it is (a title you typed), {0n} = only the number of "2nd", {0c} = only a number
 *   data-i18n-html            (in index.html / app.js) translate the whole piece of HTML in one go, for sentences with
 *                             <b> or <a> in them; the key is that HTML
 *   I18N.tr('Voice note')     the translation as a text, for what does not appear on the page by itself
 *
 * The language is kept on this device (local storage, remmin-lang). English needs no file and costs nothing. */
(function (root) {
    'use strict';
    const LANGS = { en: 'English', fr: 'Français', es: 'Español', zh: '简体中文', ja: '日本語', ko: '한국어', de: 'Deutsch', nl: 'Nederlands' };
    const LOCALE = { en: 'en-GB', fr: 'fr-FR', es: 'es-ES', zh: 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', de: 'de-DE', nl: 'nl-NL' };
    const KEY = 'remmin-lang';
    const dicts = {};      // code → { English: translation }, filled by lang/<code>.js
    let lang = 'en';
    let exact = null;      // Map: English → translation
    let patterns = [];     // texts with {0}: { re, parts, out, big }
    let cache = new Map();

    /* ---------------- text → text ---------------- */
    const LETTER = /\p{L}{2}|\p{Lu}/u;
    const hasWords = (s) => LETTER.test(s);
    const short = (s) => s.replace(/\s*[(（].*?[)）]/g, '').replace(/…/g, '').trim(); // (the small buttons show a label without its "(…)")
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    function compile(dict) {
        exact = new Map();
        patterns = [];
        cache = new Map();
        const shorts = new Map();
        Object.keys(dict).forEach((en) => {
            const to = dict[en];
            if (!to) return;
            if (!/\{\d[rnc]?\}/.test(en)) {
                exact.set(en, to);
                if (/[(…]/.test(en)) { const s = short(en); if (s && !dict[s]) shorts.set(s, short(to)); }
                return;
            }
            const marks = [];
            let re = '', last = 0, big = '', size = 0;
            en.replace(/\{(\d)([rnc]?)\}/g, (m, n, kind, at) => {
                const lit = en.slice(last, at);
                re += escRe(lit);
                if (lit.length > big.length) big = lit;
                size += lit.length;
                // between quotes: something you typed yourself
                const raw = kind === 'r' || /["“]$/.test(lit);
                re += kind === 'n' ? '(\\d+)(?:st|nd|rd|th)' : kind === 'c' ? '(\\d[\\d.,]*)' : raw ? '([^]+?)' : '([^·•\\n]+?)';
                marks.push({ n, raw });
                last = at + m.length;
                return m;
            });
            const tail = en.slice(last);
            re += escRe(tail);
            if (tail.length > big.length) big = tail;
            patterns.push({ re: new RegExp(`^${re}$`), marks, out: to, big, size: size + tail.length });
        });
        shorts.forEach((v, k) => { if (!exact.has(k)) exact.set(k, v); });
        patterns.sort((a, b) => b.size - a.size); // the most specific first
    }

    /* ---- dates: the app writes them as "Wed 16 Dec 2026 at 14:05" ---- */
    const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const DAY = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const ALT = (a, n) => `${a.join('|')}|${a.map((x) => x.slice(0, n)).join('|')}`;
    const DATE = new RegExp(`^(?:(${ALT(DAY, 3)}),? )?(\\d{1,2})(?: – (\\d{1,2}))? (${ALT(MON, 3)})(?: (\\d{4}))?(?:(?:,| at)? (\\d{1,2}:\\d\\d(?:–\\d{1,2}:\\d\\d)?))?$`);
    const MONTH_YEAR = new RegExp(`^(${ALT(MON, 3)})(?: (\\d{4}))?$`);
    const WEEKDAY = new RegExp(`^(?:${ALT(DAY, 3)})$`);
    const DAYS2 = /^(?:Mo|Tu|We|Th|Fr|Sa|Su)(?: (?:Mo|Tu|We|Th|Fr|Sa|Su))*$/;
    const fmts = {};
    const fmt = (o) => { const k = lang + JSON.stringify(o); return (fmts[k] = fmts[k] || new Intl.DateTimeFormat(LOCALE[lang], o)); };
    const idx = (a, v) => a.findIndex((x) => x === v || x.slice(0, 3) === v || x.slice(0, 2) === v);
    const weekday = (i, style) => fmt({ weekday: style }).format(new Date(2024, 0, 1 + i)).replace(/\.$/, ''); // (1 January 2024 is a Monday)
    const capital = (s) => s.charAt(0).toLocaleUpperCase(LOCALE[lang]) + s.slice(1);
    function dateText(s, top) {
        const up = top ? capital : (x) => x;
        if (WEEKDAY.test(s)) return up(weekday(idx(DAY, s), s.length > 3 ? 'long' : 'short'));
        if (DAYS2.test(s)) return s.split(' ').map((d) => weekday(idx(DAY, d), 'short')).join(' ');
        let m = MONTH_YEAR.exec(s);
        if (m) {
            const style = m[1].length > 3 || m[1] === 'May' ? 'long' : 'short';
            return up(fmt({ month: style, ...(m[2] ? { year: 'numeric' } : {}) }).format(new Date(+(m[2] || 2024), idx(MON, m[1]), 1)));
        }
        m = DATE.exec(s);
        if (!m) return null;
        const month = idx(MON, m[4]), day = +m[2];
        let year = +(m[5] || 2024);
        // the day of the week without a year: a year in which it is right
        if (m[1] && !m[5]) while ((new Date(year, month, day).getDay() + 6) % 7 !== idx(DAY, m[1]) && year < 2060) year++;
        const f = fmt({
            ...(m[1] ? { weekday: m[1].length > 3 ? 'long' : 'short' } : {}), day: 'numeric',
            month: m[4].length > 3 ? 'long' : 'short', ...(m[5] ? { year: 'numeric' } : {})
        });
        const d = new Date(year, month, day);
        const text = m[3] && f.formatRange ? f.formatRange(d, new Date(year, month, +m[3])) : f.format(d);
        return up(text) + (m[6] ? ` ${m[6]}` : '');
    }

    const SEPARATORS = [/(\n)/, /( · )/, /( • )/, /( → )/, /( – )/];
    // the translation of s, or null when nothing in it is known. top: s is a whole text (not a part of one)
    function find(s, depth, top) {
        if (!hasWords(s)) return null;
        const hit = exact.get(s);
        if (hit !== undefined) return hit;
        const date = dateText(s, top);
        if (date !== null) return date;
        if (depth > 7) return null;
        const icon = /^[^\p{L}\p{N}"“(\[]*/u.exec(s)[0];
        // small: only the patterns with few letters of their own ("{0} of {1}"), or only the others
        const pattern = (small) => {
            for (const p of patterns) {
                if ((p.size < 8) !== small || (p.big && !s.includes(p.big))) continue;
                const r = fill(p, s) ?? (icon && fill(p, s.slice(icon.length), icon));
                if (r) return r;
            }
            return null;
        };
        const fill = (p, str, pre = '') => {
            const m = p.re.exec(str);
            if (!m) return null;
            // a part with half of a "(…)" in it: not what this text is about
            if (p.marks.some((k, i) => !k.raw && (m[i + 1].split('(').length !== m[i + 1].split(')').length))) return null;
            const vals = {};
            p.marks.forEach((k, i) => { const v = m[i + 1]; vals[k.n] = k.raw ? v : (find(v, depth + 1, false) ?? v); });
            return pre + p.out.replace(/\{(\d)[rnc]?\}/g, (x, n) => (vals[n] === undefined ? x : vals[n]));
        };
        const big = pattern(false);
        if (big !== null) return big;
        const a = /^([^\p{L}\p{N}]*)([^]*?)([^\p{L}\p{N}]*)$/u.exec(s);
        const bare = [[icon, s.slice(icon.length), ''], [a[1], a[2] + a[3], ''], [a[1], a[2], a[3]], ['', a[1] + a[2], a[3]]].filter((x) => x[1] && x[1] !== s);
        for (const [pre, core, post] of bare) if (exact.has(core)) return pre + exact.get(core) + post;
        // the translation of pieces of s (the odd ones are what is between them)
        const join = (parts) => {
            let any = false;
            const out = parts.map((p, i) => {
                if (i % 2 || !p) return p;
                const t = find(p, depth + 1, top && !i);
                if (t !== null) any = true;
                return t === null ? p : t;
            });
            return any ? out.join('') : null;
        };
        const sentences = (end) => {
            const parts = s.split(end);
            const r = parts.length < 2 ? null : join(parts);
            return r !== null && (lang === 'zh' || lang === 'ja') ? r.replace(/([。！？：）])\s+/g, '$1') : r;
        };
        const loose = ([pre, core, post]) => { const c = find(core, depth + 1, top); return c === null ? null : pre + c + post; };
        // "📋 Paste" → the word without the icon; "a · b"; a message of several sentences; "• x", "(x)"…
        if (icon && icon !== s) { const r = loose(bare[0]); if (r !== null) return r; }
        for (const sep of SEPARATORS) {
            if (!sep.test(s)) continue;
            const r = join(s.split(sep));
            if (r !== null) return r;
        }
        let r = sentences(/((?<=[.!?…])\s+|(?<=\))\s+(?=\p{Lu}))/u);
        if (r !== null) return r;
        for (const b of bare) { r = loose(b); if (r !== null) return r; }
        const tail = /^([^]*\S)( )(\([^()]+\))$/.exec(s); // "… (passed)"
        if (tail) { r = join([tail[1], tail[2], tail[3]]); if (r !== null) return r; }
        r = sentences(/((?<=:)\s+)/);
        if (r !== null) return r;
        const little = pattern(true);
        if (little !== null) return little;
        const list = s.split(/(, )/);
        if (list.length > 1) {
            const all = list.map((p, i) => (i % 2 || !hasWords(p) ? p : find(p, depth + 1, false)));
            if (all.every((p) => p !== null)) return all.join('');
        }
        return null;
    }
    // a text as it is on the page (the spaces around it stay)
    function tr(text) {
        if (lang === 'en' || !exact || typeof text !== 'string' || !text) return text;
        const known = cache.get(text);
        if (known !== undefined) return known;
        const m = /^(\s*)([^]*?)(\s*)$/.exec(text);
        const core = m[2].replace(/[ \t\r]*\n[ \t\r\n]*(?=\S)/g, (w) => (/\n[ \t\r]*\n/.test(w) || !/^\n?[ \t]{2,}/.test(w.replace(/^[ \t\r]*/, '')) ? '\n' : ' ')).replace(/[ \t]+/g, ' ');
        const t = core ? find(core, 0, true) : null;
        const out = t === null ? text : m[1] + t + m[3];
        if (cache.size > 6000) cache.clear();
        cache.set(text, out);
        return out;
    }

    root.I18N = {
        LANGS, tr, dicts,
        get lang() { return lang; },
        add(code, dict) { dicts[code] = dict; },
        // (for the tests, and used below)
        use(code) { lang = code; if (code === 'en') { exact = null; patterns = []; cache = new Map(); } else compile(dicts[code] || {}); }
    };
    if (typeof document === 'undefined') return;

    /* ---------------- the page ---------------- */
    const ATTRS = ['title', 'placeholder', 'aria-label', 'data-placeholder', 'data-name', 'alt', 'label'];
    // not looked at at all: what you write or open
    const SKIP = 'script, style, textarea, iframe, svg, canvas, code, kbd, .mini-textview, .clock-digital';
    // your own titles and names: only the words below are translated in them
    const RAW = '[translate="no"], .note-item-title, .folder-name, .trash-title, .picker-title, .picker-group, .drive-fname, .drive-name, .drive-crumb, .win-tab-name, ' +
        '.calendar-chip, .ct-title, .pj-card-text, .pj-chip, .pj-avatar, .pj-side-name, .pj-option-name, .pj-box-title, .pj-col-name, .pj-field-name, .pj-field-select, .pj-tag-ghost, ' +
        '.voice-name, .pic-title, .ve-title, .cb-bar, .cb-caption, .cb-frame-title, .cb-text, .mtg-words, .dictate-title, .dictate-heard, .dictate-reply-text, .dictate-agenda, ' +
        '.so-title, .alarm-lib-name, .med-audio-name, .private-lock-title, .plan-note-title, #noteFolder';
    const RAW_WORDS = new Set(['Untitled', 'Untitled note', 'No folder', 'Folder', 'Voice note', 'Frame']);
    const WINDOW_NAMES = new Set(['Text', 'Collage', 'Draw', 'Draw & Design', 'Project', 'Transcribe', 'Workspace']); // a window that kept its standard name
    const NOT_RAW = '.hidden-mark, .drive-dim, .dim, .picker-meta, .ct-time, button:not(.drive-crumb):not(.dictate-agenda)';
    const seen = new WeakMap();   // text node → { en, out }
    const seenAttr = new WeakMap(); // element → { attribute: { en, out } }
    const seenHtml = new WeakMap(); // element → { en, out }

    const zoneOf = (el) => {
        if (!el || el.closest(SKIP)) return 'skip';
        const edit = el.closest('[contenteditable]');
        if (edit && edit.getAttribute('contenteditable') !== 'false') return 'edit';
        const raw = el.closest(RAW);
        if (!raw) return '';
        const not = el.closest(NOT_RAW);
        return not && raw.contains(not) ? '' : 'raw';
    };
    function words(text, el, raw) {
        if (!raw) return tr(text);
        const bare = text.replace(/^[^\p{L}]+/u, '').trim();
        return RAW_WORDS.has(bare) || (bare === 'Workspace' && el.closest('.drive-crumb[data-folder=""]')) || (WINDOW_NAMES.has(bare) && el.matches('.win-tab-name, .drive-fname') && !el.closest('.is-file')) ? tr(text) : text;
    }
    function doText(node, raw) {
        const now = node.data, rec = seen.get(node);
        const en = rec && rec.out === now ? rec.en : now;
        const out = hasWords(en) ? words(en, node.parentElement, raw) : en;
        if (out === en) { if (rec) seen.delete(node); } else seen.set(node, { en, out });
        if (out !== now) node.data = out;
    }
    function doAttr(el, name) {
        const now = el.getAttribute(name);
        if (now === null) return;
        const all = seenAttr.get(el) || {};
        const rec = all[name];
        const en = rec && rec.out === now ? rec.en : now;
        const out = hasWords(en) ? tr(en) : en;
        if (out === en) delete all[name]; else all[name] = { en, out };
        if (!rec || out === en || rec.out !== out) seenAttr.set(el, all);
        if (out !== now) el.setAttribute(name, out);
    }
    const flat = (html) => html.replace(/\s+/g, ' ').trim();
    function doHtml(el) {
        const now = el.innerHTML, rec = seenHtml.get(el);
        const en = rec && rec.now === now ? rec.en : now;
        const to = lang === 'en' ? null : exact.get(flat(en));
        if (!to) { if (rec) { seenHtml.delete(el); if (now !== en) el.innerHTML = en; } return; }
        el.innerHTML = to;
        seenHtml.set(el, { en, now: el.innerHTML });
    }
    function walk(node, zone) {
        if (node.nodeType === 3) { if (zone !== 'edit') doText(node, zone === 'raw'); return; }
        if (node.nodeType !== 1) return;
        if (node.matches(SKIP)) { if (node.tagName === 'TEXTAREA') ATTRS.forEach((a) => doAttr(node, a)); return; }
        const ce = node.getAttribute('contenteditable');
        if (zone !== 'edit' || ce === 'false') { if (node.hasAttributes()) ATTRS.forEach((a) => { if (node.hasAttribute(a) && !(zone === 'edit' && a === 'data-name') && !node.hasAttribute('data-voice')) doAttr(node, a); }); }
        if (node.hasAttribute('data-i18n-html')) { doHtml(node); return; }
        let z = zone;
        if (ce !== null) z = ce === 'false' ? '' : 'edit';
        if (z !== 'edit') { if (node.matches(NOT_RAW)) z = ''; else if (node.matches(RAW)) z = 'raw'; }
        for (let c = node.firstChild; c;) { const next = c.nextSibling; walk(c, z); c = next; }
    }
    // translate this element right now (before its size is measured); normally the observer does it just before the page is drawn
    const now = (el) => { if (lang !== 'en' && el && el.isConnected) { const z = zoneOf(el.parentElement); if (z !== 'skip') walk(el, z); } };

    const observer = new MutationObserver((list) => {
        for (const m of list) {
            if (m.type === 'childList') m.addedNodes.forEach((n) => {
                if (!n.isConnected || !n.parentElement) return;
                const z = zoneOf(n.parentElement), whole = n.parentElement.closest('[data-i18n-html]');
                if (z !== 'skip' && !whole) walk(n, z);
            });
            else if (m.type === 'characterData') {
                const p = m.target.parentElement;
                if (!p || !p.isConnected) continue;
                const z = zoneOf(p);
                if (z !== 'skip' && z !== 'edit') doText(m.target, z === 'raw');
            } else if (!m.target.hasAttribute('data-voice') && !(m.target.matches(SKIP) && m.target.tagName !== 'TEXTAREA')) doAttr(m.target, m.attributeName);
        }
    });
    // texts that are in style.css
    const CSS_TEXTS = { '--t-video': '▶ Video · click to select, again (or right-click) for options', '--t-play': 'Click to select, then play', '--t-new': 'new' };

    function apply() {
        const html = document.documentElement;
        html.lang = { zh: 'zh-Hans' }[lang] || lang;
        Object.entries(CSS_TEXTS).forEach(([k, v]) => { if (lang === 'en') html.style.removeProperty(k); else html.style.setProperty(k, JSON.stringify(tr(v))); });
        observer.disconnect();
        if (document.body) walk(document.body, '');
        if (lang !== 'en') observer.observe(document.body || html, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    }
    const loads = {};
    const load = (code) => (code === 'en' || dicts[code] ? Promise.resolve() : (loads[code] = loads[code] || new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = `lang/${code}.js`;
        s.onload = () => (dicts[code] ? resolve() : reject(new Error('empty')));
        s.onerror = () => { delete loads[code]; s.remove(); reject(new Error('lang')); };
        document.head.appendChild(s);
    })));
    // show the site in this language (and keep it); an error: the file could not be loaded
    async function set(code) {
        if (!LANGS[code]) code = 'en';
        await load(code);
        root.I18N.use(code);
        try { if (code === 'en') localStorage.removeItem(KEY); else localStorage.setItem(KEY, code); } catch (_) { /* only now */ }
        apply();
        document.dispatchEvent(new CustomEvent('remmin-lang', { detail: code }));
    }
    Object.assign(root.I18N, { set, now });

    document.addEventListener('DOMContentLoaded', () => { if (lang !== 'en') apply(); }); // (a [data-i18n-html] that wasn't complete yet)

    let saved = 'en';
    try { saved = localStorage.getItem(KEY) || 'en'; } catch (_) { /* English */ }
    if (LANGS[saved] && saved !== 'en') {
        // keep the page hidden until the translations are there (at most 2 s), so it doesn't flash in English first
        const html = document.documentElement;
        html.classList.add('lang-wait');
        const show = () => html.classList.remove('lang-wait');
        setTimeout(show, 2000);
        set(saved).catch(() => {}).then(show);
    }
})(typeof window === 'undefined' ? globalThis : window);
