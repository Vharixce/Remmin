(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.RemminImportStream = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const CHUNK_BYTES = 4 * 1048576;
    // A normal Remmin media file is at most 95 MiB, or about 127 MiB as base64.
    // Keep one value bounded while still leaving room for JSON and older exports.
    const MAX_VALUE_CHARS = 192 * 1048576;
    const E2EE_EXPORT = 'remmin-e2ee-export';
    const SCALAR_FIELDS = new Set(['app', 'version', 'exportedAt', 'updatedAt', 'deleted', 'privatePass', 'settings', 'trashGone']);

    const fail = (message, code = 'IMPORT_FORMAT') => {
        const err = new Error(message);
        err.code = code;
        return err;
    };
    const isSpace = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';

    function makeReader(file, options) {
        if (!file || !Number.isFinite(file.size) || typeof file.slice !== 'function') throw fail('A File is required.', 'IMPORT_READ');
        const chunkBytes = Math.max(1, Math.floor(options.chunkBytes || CHUNK_BYTES));
        const maxValueChars = options.maxValueChars || MAX_VALUE_CHARS;
        const decoder = new TextDecoder('utf-8');
        const progress = typeof options.onProgress === 'function' ? options.onProgress : null;
        let offset = 0, buffer = '', pos = 0, eof = false;

        async function fill() {
            if (eof) return false;
            if (offset >= file.size) {
                buffer = decoder.decode();
                pos = 0;
                eof = true;
                return buffer.length > 0;
            }
            const end = Math.min(file.size, offset + chunkBytes);
            let bytes;
            try { bytes = await file.slice(offset, end).arrayBuffer(); }
            catch (_) { throw fail('The file could not be read.', 'IMPORT_READ'); }
            offset = end;
            // Stream the decoder so a UTF-8 character may cross a chunk boundary.
            buffer = decoder.decode(bytes, { stream: end < file.size });
            pos = 0;
            if (progress) { try { progress(offset, file.size); } catch (_) {} }
            return true;
        }

        async function ensure() {
            while (pos >= buffer.length && !eof) {
                const before = offset;
                await fill();
                if (offset === before && pos >= buffer.length && !eof) throw fail('The file could not be read.', 'IMPORT_READ');
            }
            return pos < buffer.length;
        }

        // Return the next non-whitespace character without consuming it.
        async function peek() {
            for (;;) {
                if (!await ensure()) return '';
                const c = buffer[pos];
                if (!isSpace(c)) return c;
                pos++;
            }
        }

        async function expect(wanted) {
            const c = await peek();
            if (!c) throw fail(`Expected ${wanted}, but the file ended.`);
            if (c !== wanted) throw fail(`Expected ${wanted}, found ${c}.`);
            pos++;
        }

        // Read one complete JSON value. Large unknown values can be skipped without
        // collecting their text; captured values are bounded by maxValueChars.
        async function readValue(capture = true) {
            await peek();
            if (!await ensure()) throw fail('Unexpected end of JSON input.');
            const parts = [];
            let start = pos, total = 0;
            const flush = () => {
                if (pos <= start) return;
                if (capture) {
                    const part = buffer.slice(start, pos);
                    parts.push(part);
                    total += part.length;
                    if (total > maxValueChars) throw fail('A single note or media value is too large to import safely. Reduce that note or media file and export again.', 'IMPORT_VALUE_TOO_LARGE');
                }
                start = pos;
            };
            const more = async () => {
                flush();
                const ok = await ensure();
                start = pos;
                return ok;
            };
            const finish = () => {
                flush();
                return capture ? parts.join('') : null;
            };

            let c = buffer[pos++];
            if (c === '"') {
                let escaped = false;
                for (;;) {
                    if (pos >= buffer.length && !await more()) throw fail('Unterminated JSON string.');
                    c = buffer[pos++];
                    if (escaped) escaped = false;
                    else if (c === '\\') escaped = true;
                    else if (c === '"') return finish();
                }
            }
            if (c === '{' || c === '[') {
                const stack = [c];
                let inString = false, escaped = false;
                for (;;) {
                    if (pos >= buffer.length && !await more()) throw fail('Unterminated JSON object or array.');
                    c = buffer[pos++];
                    if (inString) {
                        if (escaped) escaped = false;
                        else if (c === '\\') escaped = true;
                        else if (c === '"') inString = false;
                        continue;
                    }
                    if (c === '"') { inString = true; continue; }
                    if (c === '{' || c === '[') { stack.push(c); continue; }
                    if (c === '}' || c === ']') {
                        const open = stack.pop();
                        if ((open === '{' && c !== '}') || (open === '[' && c !== ']') || !open) throw fail('Mismatched JSON brackets.');
                        if (!stack.length) return finish();
                    }
                }
            }
            // Numbers, true, false and null end at whitespace or a structural delimiter.
            for (;;) {
                if (pos >= buffer.length) {
                    if (!await more()) return finish();
                    continue;
                }
                c = buffer[pos];
                if (isSpace(c) || c === ',' || c === ']' || c === '}') return finish();
                pos++;
            }
        }

        async function end() {
            if (await peek()) throw fail('Unexpected data after the JSON value.');
        }

        return { peek, expect, readValue, end, get offset() { return offset; } };
    }

    /* Read the Remmin backup envelope without materializing the complete file.
     * Callbacks may transform each note/trash item and store each media value;
     * only the transformed values and media metadata are retained here. */
    async function readRemminSnapshot(file, options = {}) {
        const reader = makeReader(file, options);
        const retain = !options.validateOnly;
        const onNote = retain ? options.onNote || ((value) => value) : ((value) => value);
        const onFolder = retain ? options.onFolder || ((value) => value) : ((value) => value);
        const onTrash = retain ? options.onTrash || ((value) => value) : ((value) => value);
        const onMedia = retain ? options.onMedia || (() => null) : (() => null);
        const data = { notes: [], folders: [], trash: [], mediaKnown: Object.create(null) };
        const seenFields = new Set();

        async function readArray(onItem, allowNonArray = false, collect = null) {
            if (allowNonArray && await reader.peek() !== '[') {
                const value = JSON.parse(await reader.readValue(true));
                if (allowNonArray === 'falsy' && value) throw fail('Expected a JSON array for folders.');
                return;
            }
            await reader.expect('[');
            if (await reader.peek() !== ']') {
                for (;;) {
                    const value = JSON.parse(await reader.readValue(true));
                    const transformed = await onItem(value);
                    if (retain && collect) collect.push(transformed);
                    const next = await reader.peek();
                    if (next === ']') break;
                    if (next !== ',') throw fail('Expected a comma in a JSON array.');
                    await reader.expect(',');
                }
            }
            await reader.expect(']');
        }

        async function readMedia() {
            if (await reader.peek() !== '{') {
                await reader.readValue(false);
                return;
            }
            const ids = new Set();
            await reader.expect('{');
            if (await reader.peek() !== '}') {
                for (;;) {
                    const id = JSON.parse(await reader.readValue(true));
                    if (typeof id !== 'string') throw fail('A media key is not a string.');
                    if (ids.has(id)) throw fail(`Duplicate media id ${id}.`, 'IMPORT_DUPLICATE');
                    ids.add(id);
                    await reader.expect(':');
                    const value = JSON.parse(await reader.readValue(true));
                    const meta = await onMedia(id, value);
                    if (retain && meta) data.mediaKnown[id] = meta;
                    const next = await reader.peek();
                    if (next === '}') break;
                    if (next !== ',') throw fail('Expected a comma in the media object.');
                    await reader.expect(',');
                }
            }
            await reader.expect('}');
        }

        const first = await reader.peek();
        if (first === '[') {
            // Legacy backups were a bare array of notes.
            await readArray(onNote, false, data.notes);
            await reader.end();
            return data.notes;
        }
        if (first !== '{') throw fail('A Remmin backup must contain a JSON object or note array.');

        await reader.expect('{');
        if (await reader.peek() !== '}') {
            for (;;) {
                const key = JSON.parse(await reader.readValue(true));
                if (typeof key !== 'string') throw fail('A backup field name is not a string.');
                if (seenFields.has(key)) throw fail(`Duplicate backup field ${key}.`, 'IMPORT_DUPLICATE');
                seenFields.add(key);
                await reader.expect(':');
                switch (key) {
                    case 'notes':
                        await readArray(onNote, false, data.notes);
                        break;
                    case 'folders':
                        await readArray(onFolder, 'falsy', data.folders);
                        break;
                    case 'trash':
                        await readArray(onTrash, true, data.trash);
                        break;
                    case 'media':
                        await readMedia();
                        break;
                    case 'mediaKnown': {
                        const known = JSON.parse(await reader.readValue(true));
                        if (retain && known && typeof known === 'object' && !Array.isArray(known)) data.mediaKnown = Object.assign(Object.create(null), known, data.mediaKnown);
                        break;
                    }
                    case 'format': {
                        const format = JSON.parse(await reader.readValue(true));
                        if (format === E2EE_EXPORT) throw fail('Encrypted backups over 64 MiB are not supported by the streaming importer yet. Use a smaller encrypted export; the E2EE format itself allows up to 400 MiB of plaintext.', 'E2EE_LARGE');
                        if (retain) data.format = format;
                        break;
                    }
                    case 'header':
                    case 'chunks':
                        // These belong to the encrypted envelope, which is rejected
                        // above when its format field is encountered.
                        await reader.readValue(false);
                        break;
                    default:
                        if (SCALAR_FIELDS.has(key)) {
                            const value = JSON.parse(await reader.readValue(true));
                            if (retain) data[key] = value;
                        } else await reader.readValue(false);
                        break;
                }
                const next = await reader.peek();
                if (next === '}') break;
                if (next !== ',') throw fail('Expected a comma in the backup object.');
                await reader.expect(',');
            }
        }
        await reader.expect('}');
        await reader.end();
        if (!seenFields.has('notes')) throw fail('The backup does not contain a notes array.', 'IMPORT_NO_NOTES');
        return data;
    }

    return { readRemminSnapshot, CHUNK_BYTES, MAX_VALUE_CHARS };
});
