/* Builds vendor/eld/eld-titles.js: the ELD language detector (eld 2.1.1, Apache-2.0, Nito T.M.)
 * as a classic script with only the n-grams of the Latin-script website languages, for choosing
 * the voice of a short text such as a note title. Scores are per language and independent, so a
 * subset gives exactly the same scores as the full 'large' database for these languages.
 *
 *   mkdir eld-tmp && cd eld-tmp && npm i --ignore-scripts eld@2.1.1
 *   node scripts/build-eld-titles.mjs <path to eld-tmp/node_modules/eld>
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const LANGS = ['en', 'nl', 'de', 'fr', 'es'];
const eldDir = process.argv[2];
if (!eldDir) { console.error('usage: node scripts/build-eld-titles.mjs <path to node_modules/eld>'); process.exit(1); }
const pkg = JSON.parse(fs.readFileSync(path.join(eldDir, 'package.json'), 'utf8'));
const { ngramsData } = await import(pathToFileURL(path.join(eldDir, 'src/ngrams/large.js')).href);
const { dictionary } = await import(pathToFileURL(path.join(eldDir, 'src/dictionary.js')).href);

const idOf = {};
Object.entries(ngramsData.languages).forEach(([id, code]) => { idOf[code] = Number(id); });
const ngrams = {};
for (const [gram, byLang] of Object.entries(ngramsData.ngrams)) {
    const row = [];
    LANGS.forEach((code, i) => { const v = byLang[idOf[code]]; if (v !== undefined) row.push(i, v); });
    if (row.length) ngrams[gram] = row; // [langIndex, score, langIndex, score, ...]
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'vendor/eld/eld-titles.js');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.copyFileSync(path.join(eldDir, 'LICENSE'), path.join(path.dirname(out), 'LICENSE'));
fs.writeFileSync(out, `/* eld ${pkg.version} (Efficient Language Detector) — Apache-2.0, Copyright 2023 Nito T.M. — https://github.com/nitotm/efficient-language-detector-js
   Vendored as a classic script with only the 'large' n-grams of: ${LANGS.join(', ')}. Exposes window.eldTitles.
   Built by scripts/build-eld-titles.mjs; the detection steps below follow eld's src/languageDetector.js and
   src/LanguageResult.js (text cleaning off, no subset filter). */
(function () {
'use strict';
var LANGS = ${JSON.stringify(LANGS)};
var DICT = ${JSON.stringify(dictionary)};
var NGRAMS = ${JSON.stringify(ngrams)};
var SEPARATORS;
try { SEPARATORS = new RegExp('[^\\\\p{L}]+(?<![\\\\x27\\\\x60\\\\u2019])', 'gu'); } catch (e) { SEPARATORS = /[^\\p{L}]+/gu; }
// the words of the text as eld's byte strings (one character per UTF-8 byte, via DICT)
function words(str) {
    str = str.replace(SEPARATORS, ' ').trim().toLowerCase();
    var encoded = '', list = [], count = 0;
    for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        if (c < 0x80) {
            if (c === 32) { if (encoded !== '') { list.push(encoded); encoded = ''; } if (count > 350) break; }
            else encoded += str[i];
            count++;
        } else if (c < 0x800) {
            encoded += DICT[0xc0 | (c >> 6)] + DICT[0x80 | (c & 0x3f)]; count += 2;
        } else if (c < 0xd800 || c >= 0xe000) {
            encoded += DICT[0xe0 | (c >> 12)] + DICT[0x80 | ((c >> 6) & 0x3f)] + DICT[0x80 | (c & 0x3f)]; count += 3;
        } else {
            i++;
            c = 0x10000 + (((c & 0x3ff) << 10) | (str.charCodeAt(i) & 0x3ff));
            encoded += DICT[0xf0 | (c >> 18)] + DICT[0x80 | ((c >> 12) & 0x3f)] + DICT[0x80 | ((c >> 6) & 0x3f)] + DICT[0x80 | (c & 0x3f)]; count += 4;
        }
        if (count > 380) break;
    }
    if (encoded !== '') list.push(encoded);
    return list;
}
// scores from 0 to 1 per language ({ nl: 0.75, en: 0.36 }); languages without any match are left out
function scores(text) {
    var grams = {}, n = 0, k, j;
    words(String(text || '')).forEach(function (w) {
        var len = Math.min(w.length, 70);
        for (j = 0; j + 4 < len; j += 3) grams[(j === 0 ? ' ' : '') + w.substring(j, j + 4)] = true;
        grams[(j === 0 ? ' ' : '') + w.substring(len !== 3 ? len - 4 : 0) + ' '] = true;
    });
    var raw = LANGS.map(function () { return 0; });
    for (k in grams) {
        n++;
        var row = NGRAMS[k];
        if (row) for (j = 0; j < row.length; j += 2) raw[row[j]] += row[j + 1] + 53;
    }
    var out = {};
    if (!n) return out;
    raw.forEach(function (v, i) { if (v > 0) { var s = v / n; out[LANGS[i]] = s / (s + 25); } });
    return out;
}
window.eldTitles = { languages: LANGS.slice(), scores: scores };
})();
`);
console.log('wrote', out, (fs.statSync(out).size / 1024).toFixed(0) + ' KB', Object.keys(ngrams).length, 'n-grams');
