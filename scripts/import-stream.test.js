const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readRemminSnapshot } = require('../import-stream.js');

const fixture = JSON.stringify({
    app: 'Remmin',
    version: 1,
    notes: [{ id: 'n1', title: 'héllo 😀', html: 'brackets ] } and escapes \\ " \u263a' }],
    folders: [{ id: 'f1', name: 'Folder' }],
    trash: [{ note: { id: 'n2', title: 'Trash' }, deletedAt: '2026-01-01T00:00:00.000Z' }],
    media: { abcd: 'data:application/json;base64,eyJoZWxsbyI6IndvcmxkIn0=' },
    deleted: { notes: {}, folders: {} },
    settings: { at: '2026-01-01T00:00:00.000Z' }
});

test('streams JSON and UTF-8 across every small chunk boundary', async () => {
    for (const chunkBytes of [1, 2, 3, 7, 16, 1024]) {
        const media = [];
        const result = await readRemminSnapshot(new Blob([fixture]), {
            chunkBytes,
            onMedia: (id, value) => {
                media.push([id, value]);
                return { mime: 'application/json', length: value.length };
            }
        });
        assert.equal(result.notes[0].title, 'héllo 😀', `chunk size ${chunkBytes}`);
        assert.equal(result.notes[0].html.includes('brackets ] }'), true);
        assert.equal(result.folders[0].id, 'f1');
        assert.equal(result.trash[0].note.id, 'n2');
        assert.equal(result.mediaKnown.abcd.length, media[0][1].length);
        assert.equal(media.length, 1);
    }
});

test('accepts legacy note arrays and null optional fields', async () => {
    const legacy = await readRemminSnapshot(new Blob(['[{"id":"n1"},{"id":"n2"}]']), { chunkBytes: 2 });
    assert.equal(legacy.length, 2);
    const result = await readRemminSnapshot(new Blob(['{"notes":[],"folders":null,"trash":null,"media":null}']), { chunkBytes: 3 });
    assert.deepEqual(result.notes, []);
    assert.deepEqual(result.folders, []);
    assert.deepEqual(result.trash, []);
});

test('preserves folder validation and null-prototype media metadata', async () => {
    await assert.rejects(readRemminSnapshot(new Blob(['{"notes":[],"folders":{}}']), { chunkBytes: 2 }), (err) => err.code === 'IMPORT_FORMAT');
    const result = await readRemminSnapshot(new Blob(['{"notes":[],"mediaKnown":{"old":{"mime":"text/plain","length":1}},"media":{"abcd":"data:text/plain;base64,QQ=="}}']), {
        chunkBytes: 2,
        onMedia: (id, value) => ({ mime: 'text/plain', length: value.length })
    });
    assert.equal(Object.getPrototypeOf(result.mediaKnown), null);
    assert.equal(result.mediaKnown.old.length, 1);
    assert.equal(result.mediaKnown.abcd.mime, 'text/plain');
});

test('validateOnly retains nothing and never invokes app callbacks', async () => {
    let calls = 0;
    const callback = () => { calls++; };
    const result = await readRemminSnapshot(new Blob([fixture]), {
        validateOnly: true,
        chunkBytes: 3,
        onNote: callback,
        onFolder: callback,
        onTrash: callback,
        onMedia: callback
    });
    assert.equal(calls, 0);
    assert.equal(result.notes.length, 0);
    assert.equal(result.folders.length, 0);
    assert.equal(result.trash.length, 0);
    assert.equal(Object.keys(result.mediaKnown).length, 0);
});

test('rejects missing notes and duplicate fields or media ids', async () => {
    await assert.rejects(readRemminSnapshot(new Blob(['{"folders":[]}']), { chunkBytes: 2 }), (err) => err.code === 'IMPORT_NO_NOTES');
    await assert.rejects(readRemminSnapshot(new Blob(['{"notes":[],"notes":[]}']), { chunkBytes: 2 }), (err) => err.code === 'IMPORT_DUPLICATE');
    await assert.rejects(readRemminSnapshot(new Blob(['{"notes":[],"media":{"abcd":"x","abcd":"y"}}']), { chunkBytes: 2 }), (err) => err.code === 'IMPORT_DUPLICATE');
});

test('rejects oversized captured values and encrypted large exports explicitly', async () => {
    await assert.rejects(readRemminSnapshot(new Blob(['{"notes":[{"id":"n1","title":"abcdefgh"}]}']), { chunkBytes: 2, maxValueChars: 16 }), (err) => err.code === 'IMPORT_VALUE_TOO_LARGE');
    await assert.rejects(readRemminSnapshot(new Blob(['{"format":"remmin-e2ee-export","chunks":[]}']), { chunkBytes: 2 }), (err) => err.code === 'E2EE_LARGE');
});

test('truncated JSON fails cleanly at every prefix', async () => {
    for (let i = 0; i < fixture.length; i++) {
        await assert.rejects(readRemminSnapshot(new Blob([fixture.slice(0, i)]), { chunkBytes: 3 }), (err) => {
            assert.ok(err instanceof Error);
            assert.ok(err instanceof SyntaxError || (err.code && err.code.startsWith('IMPORT_')));
            return true;
        });
    }
});

test('skips a large unknown value without retaining it', async () => {
    const prefix = '{"notes":[],"ignored":"';
    const suffix = '"}';
    const middleLength = 8 * 1048576;
    const middleStart = prefix.length, suffixStart = middleStart + middleLength;
    const size = suffixStart + suffix.length;
    const file = {
        size,
        slice(start, end) {
            const parts = [];
            if (start < prefix.length) parts.push(prefix.slice(start, Math.min(end, prefix.length)));
            const a = Math.max(start, middleStart), b = Math.min(end, suffixStart);
            if (b > a) parts.push('A'.repeat(b - a));
            if (end > suffixStart) parts.push(suffix.slice(Math.max(start, suffixStart) - suffixStart, end - suffixStart));
            return new Blob([parts.join('')]);
        }
    };
    let reads = 0, last = 0;
    const result = await readRemminSnapshot(file, {
        chunkBytes: 4 * 1048576,
        onProgress: (read) => { reads++; last = read; }
    });
    assert.equal(result.notes.length, 0);
    assert.equal(last, size);
    assert.ok(reads >= 3);
});
