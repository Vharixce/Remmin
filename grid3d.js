/* Remmin's offline 3D Grid. The app supplies note storage and UI callbacks through create(). */
(function (root) {
    'use strict';

    const LIMIT = { x: 100, y: 100, z: 50 };
    const TRIANGLE_H = Math.sqrt(3) / 2; // altitude of an equilateral base whose sides are 1
    const TRIANGLE_Z = 1; // vertical prism height, matching the base side length
    const CHUNK = 12;
    const MAX_LIGHTS = 16;
    // A full 100 x 100 x 50 triangular world contains 1,209,500 edge-inclusive cells.
    const MAX_CELLS = 1250000;
    const MAX_FILL_CELLS = 100000;
    const COLOR_RE = /^#[0-9a-f]{6}$/i;
    const DEFAULT_SETTINGS = {
        graphics: 'shaded',
        projection: 'perspective',
        shape: 'cubic',
        characterSize: 1.8,
        moveMode: 'walk',
        emit: false
    };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const finite = (v, fallback) => Number.isFinite(Number(v)) ? Number(v) : fallback;
    const copyValue = (v) => Array.isArray(v) ? v.slice() : v;
    const keyText = (shape, a, b, z) => `${shape}:${a},${b},${z}`;

    function parseKey(key) {
        const m = /^([cht]):(-?\d+),(-?\d+),(-?\d+)$/.exec(String(key || ''));
        if (!m) return null;
        return { shape: m[1], a: Number(m[2]), b: Number(m[3]), z: Number(m[4]) };
    }

    function hexCenter(q, r, z) {
        return [50 + 1.5 * q, 50 + Math.sqrt(3) * (r + q / 2), z + 0.5];
    }

    function triangleBase(a, b) {
        const i = Math.floor(a / 2), half = a - 2 * i;
        const point = (x, y) => [50 + x + y / 2, 50 + TRIANGLE_H * y];
        return half === 0
            ? [point(i, b), point(i + 1, b), point(i, b + 1)]
            : [point(i + 1, b), point(i + 1, b + 1), point(i, b + 1)];
    }

    function triangleCenter(a, b, z) {
        const base = triangleBase(a, b);
        return [
            (base[0][0] + base[1][0] + base[2][0]) / 3,
            (base[0][1] + base[1][1] + base[2][1]) / 3,
            (z + 0.5) * TRIANGLE_Z
        ];
    }

    function cellPolygon(cell) {
        if (cell.shape === 't') return triangleBase(cell.a, cell.b);
        const base = [];
        for (let i = 0; i < 6; i++) {
            const angle = i * Math.PI / 3;
            base.push([cell.center[0] + Math.cos(angle), cell.center[1] + Math.sin(angle)]);
        }
        return base;
    }

    function pointInPolygon(base, x, y) {
        for (let i = 0; i < base.length; i++) {
            const a = base[i], b = base[(i + 1) % base.length];
            const cross = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
            if (cross < -1e-9) return false;
        }
        return true;
    }

    function circleIntersectsPolygon(cell, base, x, y, radius) {
        const b = cell.bounds;
        if (x + radius < b.min[0] || x - radius > b.max[0] || y + radius < b.min[1] || y - radius > b.max[1]) return false;
        if (pointInPolygon(base, x, y)) return true;
        const radius2 = radius * radius;
        for (let i = 0; i < base.length; i++) {
            const a = base[i], c = base[(i + 1) % base.length];
            const dx = c[0] - a[0], dy = c[1] - a[1];
            const length2 = dx * dx + dy * dy;
            const t = length2 ? clamp(((x - a[0]) * dx + (y - a[1]) * dy) / length2, 0, 1) : 0;
            const px = a[0] + t * dx, py = a[1] + t * dy;
            if ((x - px) * (x - px) + (y - py) * (y - py) <= radius2 + 1e-9) return true;
        }
        return false;
    }

    function worldHeight(shape) { return shape === 'triangles' ? LIMIT.z * TRIANGLE_Z : LIMIT.z; }

    function validKey(key) {
        const p = parseKey(key);
        if (!p || !Number.isInteger(p.a) || !Number.isInteger(p.b) || !Number.isInteger(p.z) || p.z < 0 || p.z >= LIMIT.z) return false;
        if (p.shape === 'c') return p.a >= 0 && p.a < LIMIT.x && p.b >= 0 && p.b < LIMIT.y;
        if (Math.abs(p.a) > 256 || Math.abs(p.b) > 256) return false;
        const c = p.shape === 't' ? triangleCenter(p.a, p.b, p.z) : hexCenter(p.a, p.b, p.z);
        // Edge cells may overhang the rectangular world by one cell.
        return c[0] >= -1 && c[0] <= LIMIT.x + 1 && c[1] >= -1 && c[1] <= LIMIT.y + 1;
    }

    function normalizeKey(key) {
        let text = String(key || '');
        if (!/^[cht]:/.test(text)) text = `c:${text}`;
        const p = parseKey(text);
        if (!p || !validKey(text)) return null;
        return keyText(p.shape, p.a, p.b, p.z);
    }

    function normalizeValue(value) {
        let color = '#f5f5f5', emit = false;
        if (typeof value === 'string') {
            color = value;
            if (color.endsWith('!')) { emit = true; color = color.slice(0, -1); }
        } else if (Array.isArray(value)) {
            color = value[0];
            emit = !!value[1];
        } else if (value && typeof value === 'object') {
            color = value.c || value.color;
            emit = !!(value.e || value.emit);
        }
        if (typeof color !== 'string' || !COLOR_RE.test(color)) color = '#f5f5f5';
        color = color.toLowerCase();
        return emit ? [color, 1] : color;
    }

    function surfaceNormalData(size = 64) {
        const height = new Float32Array(size * size);
        const hash = (x, y) => {
            let h = Math.imul(x + 101, 374761393) ^ Math.imul(y + 173, 668265263);
            h = Math.imul(h ^ (h >>> 13), 1274126177);
            return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
        };
        const smooth = (t) => t * t * (3 - 2 * t);
        const noise = (x, y, period) => {
            const xi = Math.floor(x), yi = Math.floor(y);
            const tx = smooth(x - xi), ty = smooth(y - yi);
            const x0 = ((xi % period) + period) % period, y0 = ((yi % period) + period) % period;
            const x1 = (x0 + 1) % period, y1 = (y0 + 1) % period;
            const a = hash(x0, y0), b = hash(x1, y0), c = hash(x0, y1), d = hash(x1, y1);
            const top = a + (b - a) * tx, bottom = c + (d - c) * tx;
            return top + (bottom - top) * ty;
        };
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
            const u = x / size, v = y / size;
            height[y * size + x] = 0.55 * noise(u * 8, v * 8, 8)
                + 0.30 * noise(u * 16, v * 16, 16) + 0.15 * noise(u * 32, v * 32, 32);
        }
        const data = new Uint8Array(size * size * 4);
        const at = (x, y) => height[((y + size) % size) * size + ((x + size) % size)];
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
            const nx = -(at(x + 1, y) - at(x - 1, y)) * 2.4;
            const ny = -(at(x, y + 1) - at(x, y - 1)) * 2.4;
            const length = Math.hypot(nx, ny, 1), atData = (y * size + x) * 4;
            data[atData] = Math.round((nx / length * 0.5 + 0.5) * 255);
            data[atData + 1] = Math.round((ny / length * 0.5 + 0.5) * 255);
            data[atData + 2] = Math.round((1 / length * 0.5 + 0.5) * 255);
            data[atData + 3] = 255;
        }
        return data;
    }

    function valueParts(value) {
        const normalized = normalizeValue(value);
        return Array.isArray(normalized) ? { color: normalized[0], emit: true } : { color: normalized, emit: false };
    }

    function normalizeWorld(raw) {
        const out = { version: 1, cells: {}, settings: { ...DEFAULT_SETTINGS }, player: null };
        if (!raw || typeof raw !== 'object') return out;
        const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
        if (['wireframe', 'lit', 'shaded'].includes(settings.graphics)) out.settings.graphics = settings.graphics;
        if (settings.projection === 'axonometric') out.settings.projection = 'orthographic';
        else if (['perspective', 'orthographic'].includes(settings.projection)) out.settings.projection = settings.projection;
        if (['cubic', 'hex', 'triangles'].includes(settings.shape)) out.settings.shape = settings.shape;
        const characterSize = Number(settings.characterSize);
        if (characterSize === 3.8) out.settings.characterSize = 3.6;
        else if ([1.8, 2.7, 3.6].includes(characterSize)) out.settings.characterSize = characterSize;
        if (['walk', 'flight'].includes(settings.moveMode)) out.settings.moveMode = settings.moveMode;
        out.settings.emit = !!settings.emit;
        if (raw.cells && typeof raw.cells === 'object' && !Array.isArray(raw.cells)) {
            let count = 0;
            Object.keys(raw.cells).forEach((key) => {
                if (count >= MAX_CELLS) return;
                const k = normalizeKey(key);
                if (!k) return;
                out.cells[k] = normalizeValue(raw.cells[key]);
                count++;
            });
            if (count >= MAX_CELLS && Object.keys(raw.cells).length > MAX_CELLS) {
                console.warn(`3D Grid: only the first ${MAX_CELLS} cells could be loaded`);
            }
        }
        if (raw.player && typeof raw.player === 'object') {
            out.player = {
                x: clamp(finite(raw.player.x, 50), 0, LIMIT.x),
                y: clamp(finite(raw.player.y, 50), 0, LIMIT.y),
                z: clamp(finite(raw.player.z, 0), 0, worldHeight(out.settings.shape) + 10),
                yaw: finite(raw.player.yaw, 0),
                pitch: clamp(finite(raw.player.pitch, 0), -1.45, 1.45),
                orthoHeight: clamp(finite(raw.player.orthoHeight, 24), 6, 180)
            };
        }
        return out;
    }

    function hexCoordsAt(x, y) {
        const px = x - 50, py = y - 50;
        const q = (2 / 3) * px;
        const r = (-1 / 3) * px + (Math.sqrt(3) / 3) * py;
        const cubeX = q, cubeZ = r, cubeY = -cubeX - cubeZ;
        let rx = Math.round(cubeX), ry = Math.round(cubeY), rz = Math.round(cubeZ);
        const dx = Math.abs(rx - cubeX), dy = Math.abs(ry - cubeY), dz = Math.abs(rz - cubeZ);
        if (dx > dy && dx > dz) rx = -ry - rz;
        else if (dy > dz) ry = -rx - rz;
        else rz = -rx - ry;
        return { q: rx, r: rz };
    }

    function cellKeyAtWorldShape(x, y, z, shape) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
        if (shape === 'triangles') {
            const layer = Math.floor(z / TRIANGLE_Z);
            if (layer < 0 || layer >= LIMIT.z) return null;
            const j = (y - 50) / TRIANGLE_H;
            const i = (x - 50) - j / 2;
            const i0 = Math.floor(i), j0 = Math.floor(j);
            const half = ((i - i0) + (j - j0) < 1) ? 0 : 1;
            const key = keyText('t', 2 * i0 + half, j0, layer);
            return validKey(key) ? key : null;
        }
        const layer = Math.floor(z);
        if (layer < 0 || layer >= LIMIT.z) return null;
        if (shape === 'cubic') {
            const key = keyText('c', Math.floor(x), Math.floor(y), layer);
            return validKey(key) ? key : null;
        }
        const h = hexCoordsAt(x, y);
        const key = keyText('h', h.q, h.r, layer);
        return validKey(key) ? key : null;
    }

    function forEachCellKey(shape, z, fn) {
        if (!Number.isInteger(z) || z < 0 || z >= LIMIT.z) return 0;
        let count = 0;
        const emit = (key) => { count++; fn(key); };
        if (shape === 'cubic') {
            for (let x = 0; x < LIMIT.x; x++) for (let y = 0; y < LIMIT.y; y++) emit(keyText('c', x, y, z));
        } else if (shape === 'hex') {
            const extent = 51 / Math.sqrt(3);
            for (let q = -34; q <= 34; q++) {
                const minR = Math.ceil(-extent - q / 2), maxR = Math.floor(extent - q / 2);
                for (let r = minR; r <= maxR; r++) {
                    const key = keyText('h', q, r, z);
                    if (validKey(key)) emit(key);
                }
            }
        } else if (shape === 'triangles') {
            for (let i = -90; i <= 90; i++) for (let j = -80; j <= 80; j++) for (let half = 0; half < 2; half++) {
                const key = keyText('t', 2 * i + half, j, z);
                if (validKey(key)) emit(key);
            }
        }
        return count;
    }

    const CUBE_FACES = [
        { n: [1, 0, 0], d: [1, 0, 0], v: [[0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5], [0.5, -0.5, 0.5]] },
        { n: [-1, 0, 0], d: [-1, 0, 0], v: [[-0.5, -0.5, -0.5], [-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5]] },
        { n: [0, 1, 0], d: [0, 1, 0], v: [[-0.5, 0.5, -0.5], [-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5]] },
        { n: [0, -1, 0], d: [0, -1, 0], v: [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]] },
        { n: [0, 0, 1], d: [0, 0, 1], v: [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]] },
        { n: [0, 0, -1], d: [0, 0, -1], v: [[-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5], [0.5, -0.5, -0.5]] }
    ];

    function buildFaces(cell) {
        const center = cell.center, z = cell.z;
        if (cell.shape === 'c') {
            return CUBE_FACES.map((f) => ({
                normal: f.n.slice(),
                vertices: f.v.map((v) => [v[0] + center[0], v[1] + center[1], v[2] + center[2]]),
                neighbor: keyText('c', cell.a + f.d[0], cell.b + f.d[1], z + f.d[2])
            }));
        }
        if (cell.shape === 't') {
            const base = triangleBase(cell.a, cell.b);
            const bottom = base.map((v) => [v[0], v[1], z * TRIANGLE_Z]);
            const top = base.map((v) => [v[0], v[1], (z + 1) * TRIANGLE_Z]);
            const faces = [
                { normal: [0, 0, -1], vertices: bottom.slice().reverse(), neighbor: keyText('t', cell.a, cell.b, z - 1) },
                { normal: [0, 0, 1], vertices: top, neighbor: keyText('t', cell.a, cell.b, z + 1) }
            ];
            for (let i = 0; i < 3; i++) {
                const j = (i + 1) % 3;
                const dx = base[j][0] - base[i][0], dy = base[j][1] - base[i][1];
                const length = Math.hypot(dx, dy) || 1;
                const normal = [dy / length, -dx / length, 0];
                const adjacentX = base[i][0] + base[j][0] - center[0];
                const adjacentY = base[i][1] + base[j][1] - center[1];
                faces.push({
                    normal,
                    vertices: [bottom[i], bottom[j], top[j], top[i]],
                    neighbor: cellKeyAtWorldShape(adjacentX, adjacentY, center[2], 'triangles')
                });
            }
            return faces;
        }
        const base = cellPolygon(cell);
        const bottom = base.map((v) => [v[0], v[1], z]);
        const top = base.map((v) => [v[0], v[1], z + 1]);
        const faces = [
            { normal: [0, 0, -1], vertices: bottom.slice().reverse(), neighbor: keyText('h', cell.a, cell.b, z - 1) },
            { normal: [0, 0, 1], vertices: top, neighbor: keyText('h', cell.a, cell.b, z + 1) }
        ];
        for (let i = 0; i < 6; i++) {
            const j = (i + 1) % 6;
            const angle = (i + 0.5) * Math.PI / 3;
            const normal = [Math.cos(angle), Math.sin(angle), 0];
            const adjacent = hexCoordsAt(center[0] + normal[0] * Math.sqrt(3), center[1] + normal[1] * Math.sqrt(3));
            faces.push({
                normal,
                vertices: [bottom[i], bottom[j], top[j], top[i]],
                neighbor: keyText('h', adjacent.q, adjacent.r, z)
            });
        }
        return faces;
    }

    function makeCell(key) {
        const p = parseKey(key);
        if (!p || !validKey(key)) return null;
        const center = p.shape === 'c' ? [p.a + 0.5, p.b + 0.5, p.z + 0.5]
            : p.shape === 't' ? triangleCenter(p.a, p.b, p.z) : hexCenter(p.a, p.b, p.z);
        let bounds;
        if (p.shape === 'c') {
            bounds = { min: [center[0] - 0.5, center[1] - 0.5, p.z], max: [center[0] + 0.5, center[1] + 0.5, p.z + 1] };
        } else if (p.shape === 't') {
            const base = triangleBase(p.a, p.b);
            const xs = base.map((v) => v[0]), ys = base.map((v) => v[1]);
            bounds = {
                min: [Math.min(...xs), Math.min(...ys), p.z * TRIANGLE_Z],
                max: [Math.max(...xs), Math.max(...ys), (p.z + 1) * TRIANGLE_Z]
            };
        } else {
            bounds = {
                min: [center[0] - 1, center[1] - Math.sqrt(3) / 2, p.z],
                max: [center[0] + 1, center[1] + Math.sqrt(3) / 2, p.z + 1]
            };
        }
        const cell = {
            key, shape: p.shape, a: p.a, b: p.b, z: p.z, center, bounds,
            color: '#f5f5f5', emit: false
        };
        // Faces are temporary mesh-building data, not retained for every voxel in a large world.
        Object.defineProperty(cell, 'faces', { get: () => buildFaces(cell) });
        return cell;
    }

    function aboveKey(key) {
        const p = parseKey(key);
        return p ? keyText(p.shape, p.a, p.b, p.z + 1) : null;
    }

    function create(api) {
        const canvas = api.canvas || document.getElementById('grid3dCanvas');
        const container = api.container || document.getElementById('grid3dContainer');
        const status = document.getElementById('grid3dStatus');
        const $ = (id) => document.getElementById(id);
        const setStatus = (text) => { if (status) status.textContent = text; };
        const inactive = {
            activate() { setStatus('The 3D renderer could not be loaded. The 2D Grid is still available.'); },
            deactivate() {}, flush() {}, resize() {}, wake() {}, undo() {}, redo() {}, resetHistory() {}, syncColor() {},
            downloadPNG() { if (api.toast) api.toast('The 3D renderer is not available'); }
        };
        if (!canvas || !container || !root.THREE) return inactive;
        const THREE = root.THREE;
        let renderer;
        try {
            // PNG export renders immediately before toBlob(); do not retain the drawing buffer between frames.
            renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: false });
        } catch (err) {
            console.warn('3D Grid: WebGL is unavailable', err);
            return inactive;
        }
        renderer.outputEncoding = THREE.LinearEncoding;
        renderer.setPixelRatio(Math.min(1.5, Math.max(1, root.devicePixelRatio || 1)));
        renderer.shadowMap.enabled = false;

        const scene = new THREE.Scene();
        scene.background = new THREE.Color('#050505');
        scene.fog = new THREE.Fog('#050505', 130, 360);
        const voxelGroup = new THREE.Group();
        const gridGroup = new THREE.Group();
        scene.add(voxelGroup, gridGroup);
        const ambient = new THREE.AmbientLight(0xffffff, 0.24);
        scene.add(ambient);
        const sun = new THREE.DirectionalLight(0xffffff, 0.48);
        sun.position.set(-35, -45, 90);
        sun.target.position.set(50, 50, 0);
        scene.add(sun, sun.target);
        const lightPool = [];
        for (let i = 0; i < MAX_LIGHTS; i++) {
            const light = new THREE.PointLight(0xffffff, 0, 28, 2);
            light.castShadow = false;
            scene.add(light);
            lightPool.push(light);
        }

        const perspective = new THREE.PerspectiveCamera(62, 1, 0.05, 700);
        const orthographic = new THREE.OrthographicCamera(-50, 50, 50, -50, 0.05, 700);
        perspective.up.set(0, 0, 1);
        orthographic.up.set(0, 0, 1);
        let camera = perspective;
        let active = false, note = null, world = normalizeWorld(null), cameraMode = 'orbit';
        let cellMap = new Map(), chunkCells = new Map(), chunkMeshes = new Map(), pickMeshes = [];
        let emitterCells = new Map(), history = [], redoStack = [], needsRender = true, lightsDirty = true;
        let raf = 0, lastFrame = 0, lastStatus = 0, lastLightPosition = new THREE.Vector3(Infinity, Infinity, Infinity);
        let normalMaterial, emitterMaterial, surfaceNormalMap, hoverBox, hoverKey = null, gridLines;
        let press = null, drag = null, lastPointer = null, lastHit = null;
        let saveDeferred = false, renderBlocked = false, desktopLock = false, paused = false, pausedDrag = null, pausedChordUsed = false;
        const keys = Object.create(null);
        const orbit = { target: new THREE.Vector3(50, 50, 15), yaw: Math.PI / 4, pitch: 0.65, distance: 145 };
        const player = { x: 50, y: 50, z: 0, yaw: 0, pitch: 0, velocityZ: 0, onGround: true, crouch: false };
        let playerDirty = false, playerOrthoHeight = 24;
        const raycaster = new THREE.Raycaster();
        const pointerNdc = new THREE.Vector2();
        const tmpVector = new THREE.Vector3();
        const tmpVector2 = new THREE.Vector3();
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
        let worldBox = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(LIMIT.x, LIMIT.y, worldHeight(world.settings.shape)));

        function shapeCode() {
            return world.settings.shape === 'hex' ? 'h' : world.settings.shape === 'triangles' ? 't' : 'c';
        }
        function activeCell(key) { const cell = cellMap.get(key); return cell && cell.shape === shapeCode() ? cell : null; }
        function chunkKey(cell) {
            return [Math.floor(cell.center[0] / CHUNK), Math.floor(cell.center[1] / CHUNK), Math.floor(cell.center[2] / CHUNK)].join(',');
        }
        function colorObject(color) { return new THREE.Color(color); }
        function canUse() {
            return active && note && !(api.getNote && api.getNote() !== note) && !(api.isLocked && api.isLocked(note)) && !(api.canUse && !api.canUse());
        }
        function canRender() {
            return canUse() && !(api.canRender && !api.canRender());
        }
        function changed(defer) {
            if (!note || (api.isLocked && api.isLocked(note))) return;
            if (defer && press) { saveDeferred = true; return; }
            saveDeferred = false;
            if (api.changed) api.changed(note);
        }
        function cancelFrame() {
            if (raf) cancelAnimationFrame(raf);
            raf = 0;
            lastFrame = 0;
        }
        function requestFrame() {
            if (!active || raf || document.hidden) return;
            raf = requestAnimationFrame(frame);
        }
        function markRender() {
            if (!raf) lastFrame = 0;
            needsRender = true;
            requestFrame();
        }
        function wake() { markRender(); }

        function surfaceTexture() {
            if (surfaceNormalMap) return surfaceNormalMap;
            const size = 64;
            const texture = new THREE.DataTexture(surfaceNormalData(size), size, size, THREE.RGBAFormat);
            texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
            texture.repeat.set(2, 2);
            texture.magFilter = THREE.LinearFilter;
            texture.minFilter = THREE.LinearMipmapLinearFilter;
            texture.generateMipmaps = true;
            if (renderer.capabilities && renderer.capabilities.getMaxAnisotropy) {
                texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
            }
            texture.needsUpdate = true;
            surfaceNormalMap = texture;
            return texture;
        }
        function makeMaterials() {
            const common = { vertexColors: true, side: THREE.DoubleSide };
            if (world.settings.graphics === 'wireframe') {
                normalMaterial = new THREE.MeshLambertMaterial({ ...common, wireframe: true });
                emitterMaterial = new THREE.MeshBasicMaterial({ ...common, wireframe: true });
            } else {
                const detail = { normalMap: surfaceTexture(), normalScale: new THREE.Vector2(0.28, 0.28) };
                normalMaterial = world.settings.graphics === 'lit'
                    ? new THREE.MeshStandardMaterial({ ...common, roughness: 0.88, metalness: 0, flatShading: true, ...detail })
                    : new THREE.MeshStandardMaterial({ ...common, roughness: 0.42, metalness: 0.08, flatShading: false, ...detail });
                emitterMaterial = new THREE.MeshBasicMaterial(common);
            }
        }
        function applyMaterials() {
            chunkMeshes.forEach((pair) => Object.values(pair).forEach((mesh) => {
                if (mesh) mesh.material = mesh.userData.emitter ? emitterMaterial : normalMaterial;
            }));
            markRender();
        }
        function disposeMesh(mesh) {
            if (!mesh) return;
            voxelGroup.remove(mesh);
            if (mesh.geometry) mesh.geometry.dispose();
        }
        function clearMeshes() {
            chunkMeshes.forEach((pair) => Object.values(pair).forEach(disposeMesh));
            chunkMeshes.clear();
            pickMeshes = [];
        }
        function addGeometry(pair, emitter, positions, normals, colors, uvs, indices, faceInfo) {
            if (!positions.length) return null;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
            geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
            geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
            geometry.setIndex(indices);
            geometry.computeBoundingSphere();
            geometry.userData.faceInfo = faceInfo;
            const mesh = new THREE.Mesh(geometry, emitter ? emitterMaterial : normalMaterial);
            mesh.userData.emitter = emitter;
            mesh.userData.voxel = true;
            mesh.frustumCulled = true;
            voxelGroup.add(mesh);
            pickMeshes.push(mesh);
            pair[emitter ? 'emitter' : 'normal'] = mesh;
            return mesh;
        }
        function appendFace(target, cell, face, color) {
            const base = target.positions.length / 3;
            const ax = Math.abs(face.normal[0]), ay = Math.abs(face.normal[1]), az = Math.abs(face.normal[2]);
            face.vertices.forEach((v) => {
                target.positions.push(v[0], v[1], v[2]);
                target.normals.push(face.normal[0], face.normal[1], face.normal[2]);
                target.colors.push(color.r, color.g, color.b);
                if (az >= ax && az >= ay) target.uvs.push(v[0], v[1]);
                else if (ax >= ay) target.uvs.push(v[2], v[1]);
                else target.uvs.push(v[0], v[2]);
            });
            for (let i = 1; i < face.vertices.length - 1; i++) {
                target.indices.push(base, base + i, base + i + 1);
                target.faceInfo.push({ cell: cell.key, neighbor: face.neighbor, normal: face.normal });
            }
        }
        function newFaceTarget() { return { positions: [], normals: [], colors: [], uvs: [], indices: [], faceInfo: [] }; }
        function rebuildChunk(key) {
            const old = chunkMeshes.get(key);
            if (old) Object.values(old).forEach(disposeMesh);
            chunkMeshes.delete(key);
            pickMeshes = pickMeshes.filter((mesh) => !old || !Object.values(old).includes(mesh));
            const cells = chunkCells.get(key) || [];
            if (!cells.length) return;
            const pair = {}, normal = newFaceTarget(), emitter = newFaceTarget();
            cells.forEach((cell) => {
                const target = cell.emit ? emitter : normal;
                const color = colorObject(cell.color);
                cell.faces.forEach((face) => {
                    if (!cellMap.has(face.neighbor)) appendFace(target, cell, face, color);
                });
            });
            addGeometry(pair, false, normal.positions, normal.normals, normal.colors, normal.uvs, normal.indices, normal.faceInfo);
            addGeometry(pair, true, emitter.positions, emitter.normals, emitter.colors, emitter.uvs, emitter.indices, emitter.faceInfo);
            if (Object.keys(pair).length) chunkMeshes.set(key, pair);
        }
        function rebuildAllMeshes() {
            clearMeshes();
            chunkCells.forEach((_, key) => rebuildChunk(key));
            lightsDirty = true;
            markRender();
        }
        function rebuildAround(key, oldCell) {
            const dirty = new Set();
            const add = (cell) => { if (cell) dirty.add(chunkKey(cell)); };
            add(oldCell);
            const cell = cellMap.get(key) || oldCell;
            add(cell);
            if (cell) cell.faces.forEach((face) => add(makeCell(face.neighbor)));
            dirty.forEach(rebuildChunk);
            lightsDirty = true;
            markRender();
        }
        function rebuildSpatial() {
            chunkCells = new Map();
            cellMap.forEach((cell) => {
                const key = chunkKey(cell);
                if (!chunkCells.has(key)) chunkCells.set(key, []);
                chunkCells.get(key).push(cell);
            });
        }
        function addSpatial(cell) {
            const key = chunkKey(cell);
            if (!chunkCells.has(key)) chunkCells.set(key, []);
            chunkCells.get(key).push(cell);
        }
        function removeSpatial(cell) {
            const key = chunkKey(cell), list = chunkCells.get(key);
            if (!list) return;
            const at = list.indexOf(cell);
            if (at >= 0) list.splice(at, 1);
            if (!list.length) chunkCells.delete(key);
        }
        function loadWorld() {
            const height = worldHeight(world.settings.shape);
            worldBox = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(LIMIT.x, LIMIT.y, height));
            clearMeshes();
            cellMap = new Map();
            emitterCells = new Map();
            const wanted = shapeCode();
            Object.keys(world.cells).forEach((key) => {
                const cell = makeCell(key);
                if (!cell || cell.shape !== wanted) return;
                const value = valueParts(world.cells[key]);
                cell.color = value.color;
                cell.emit = value.emit;
                cellMap.set(key, cell);
                if (cell.emit) emitterCells.set(key, cell);
            });
            rebuildSpatial();
            rebuildAllMeshes();
            rebuildGridLines();
            resetPlayer();
            resetOrbit();
            syncControls();
        }
        function setCell(key, value) {
            const cell = makeCell(key);
            if (!cell || cell.shape !== shapeCode()) return null;
            const old = cellMap.get(key) || null;
            if (old) removeSpatial(old);
            const parts = valueParts(value);
            cell.color = parts.color;
            cell.emit = parts.emit;
            cellMap.set(key, cell);
            addSpatial(cell);
            world.cells[key] = normalizeValue(value);
            if (cell.emit) emitterCells.set(key, cell); else emitterCells.delete(key);
            return old;
        }
        function removeCell(key) {
            const old = cellMap.get(key);
            if (!old) return null;
            removeSpatial(old);
            cellMap.delete(key);
            emitterCells.delete(key);
            delete world.cells[key];
            return old;
        }

        function disposeGridLines() {
            if (!gridLines) return;
            gridGroup.remove(gridLines);
            gridLines.geometry.dispose();
            gridLines.material.dispose();
            gridLines = null;
        }
        function rebuildGridLines() {
            disposeGridLines();
            const positions = [];
            const add = (a, b) => positions.push(a[0], a[1], a[2], b[0], b[1], b[2]);
            if (world.settings.shape === 'cubic') {
                for (let i = 0; i <= LIMIT.x; i++) add([i, 0, 0.015], [i, LIMIT.y, 0.015]);
                for (let i = 0; i <= LIMIT.y; i++) add([0, i, 0.015], [LIMIT.x, i, 0.015]);
            } else {
                const seen = new Set();
                const triangles = world.settings.shape === 'triangles';
                for (let q = -90; q <= 90; q++) for (let r = -80; r <= 80; r++) {
                    for (let half = 0; half <= (triangles ? 1 : 0); half++) {
                        const cell = makeCell(triangles ? keyText('t', 2 * q + half, r, 0) : keyText('h', q, r, 0));
                        if (!cell || cell.center[0] < 0 || cell.center[0] > LIMIT.x || cell.center[1] < 0 || cell.center[1] > LIMIT.y) continue;
                        const top = cell.faces[1].vertices;
                        for (let i = 0; i < top.length; i++) {
                            const a = top[i], b = top[(i + 1) % top.length];
                            const ka = a.map((v) => v.toFixed(3)).join(','), kb = b.map((v) => v.toFixed(3)).join(',');
                            const edge = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
                            if (seen.has(edge)) continue;
                            seen.add(edge);
                            add([a[0], a[1], 0.015], [b[0], b[1], 0.015]);
                        }
                    }
                }
            }
            const b = worldBox;
            const corners = [
                [b.min.x, b.min.y, b.min.z], [b.max.x, b.min.y, b.min.z], [b.max.x, b.max.y, b.min.z], [b.min.x, b.max.y, b.min.z],
                [b.min.x, b.min.y, b.max.z], [b.max.x, b.min.y, b.max.z], [b.max.x, b.max.y, b.max.z], [b.min.x, b.max.y, b.max.z]
            ];
            [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]].forEach(([a, z]) => add(corners[a], corners[z]));
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            gridLines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x8192aa, transparent: true, opacity: 0.28 }));
            gridGroup.add(gridLines);
            markRender();
        }

        function resetOrbit() {
            orbit.target.set(50, 50, 15);
            orbit.yaw = Math.PI / 4;
            orbit.pitch = 0.65;
            orbit.distance = 145;
            markRender();
        }
        function resetPlayer() {
            const saved = world.player;
            playerOrthoHeight = saved ? clamp(finite(saved.orthoHeight, 24), 6, 180) : 24;
            player.x = saved ? saved.x : 50;
            player.y = saved ? saved.y : 50;
            player.z = saved ? saved.z : 0;
            player.yaw = saved ? saved.yaw : 0;
            player.pitch = saved ? saved.pitch : 0;
            player.velocityZ = 0;
            player.onGround = true;
            player.crouch = false;
            playerDirty = resolvePlayerPosition();
        }
        function applyProjection() {
            camera = world.settings.projection === 'orthographic' ? orthographic : perspective;
            camera.up.set(0, 0, 1);
            resize();
            markRender();
        }
        function frustumHeight() {
            return cameraMode === 'orbit' ? Math.max(20, orbit.distance * 0.62) : playerOrthoHeight;
        }
        function updateOrthoFrustum() {
            const h = frustumHeight(), w = h * (perspective.aspect || 1);
            orthographic.left = -w / 2; orthographic.right = w / 2;
            orthographic.top = h / 2; orthographic.bottom = -h / 2;
            orthographic.updateProjectionMatrix();
        }
        function resize() {
            if (!container) return;
            const width = Math.max(1, container.clientWidth), height = Math.max(1, container.clientHeight);
            renderer.setSize(width, height, false);
            const aspect = width / Math.max(1, height);
            perspective.aspect = aspect;
            perspective.updateProjectionMatrix();
            orthographic.aspect = aspect;
            updateOrthoFrustum();
            markRender();
        }
        function eyePosition() {
            const size = world.settings.characterSize;
            const eye = size * (player.crouch ? 0.58 : 0.84);
            return new THREE.Vector3(player.x, player.y, player.z + eye);
        }
        function updateCamera() {
            if (cameraMode === 'orbit') {
                const cp = Math.cos(orbit.pitch);
                camera.position.set(
                    orbit.target.x + orbit.distance * cp * Math.cos(orbit.yaw),
                    orbit.target.y + orbit.distance * cp * Math.sin(orbit.yaw),
                    orbit.target.z + orbit.distance * Math.sin(orbit.pitch)
                );
                camera.up.set(0, 0, 1);
                camera.lookAt(orbit.target);
            } else {
                const eye = eyePosition();
                const cp = Math.cos(player.pitch);
                const direction = new THREE.Vector3(Math.cos(player.yaw) * cp, Math.sin(player.yaw) * cp, Math.sin(player.pitch));
                camera.position.copy(eye);
                camera.up.set(0, 0, 1);
                camera.lookAt(eye.clone().add(direction));
            }
            camera.updateMatrixWorld();
            if (camera === orthographic) updateOrthoFrustum();
        }

        function updateLights() {
            if (!lightsDirty && camera.position.distanceToSquared(lastLightPosition) < 9) return;
            lastLightPosition.copy(camera.position);
            lightsDirty = false;
            const emitters = [...emitterCells.values()];
            emitters.sort((a, b) => {
                const da = camera.position.distanceToSquared(tmpVector.set(a.center[0], a.center[1], a.center[2]));
                const db = camera.position.distanceToSquared(tmpVector2.set(b.center[0], b.center[1], b.center[2]));
                return da - db;
            });
            lightPool.forEach((light, i) => {
                const cell = emitters[i];
                if (!cell) { light.intensity = 0; return; }
                light.position.set(cell.center[0], cell.center[1], cell.center[2]);
                light.color.set(cell.color);
                light.intensity = 2.1;
                light.distance = 28;
                light.decay = 2;
            });
            markRender();
        }

        function makeHoverGeometry(cell) {
            const positions = [], seen = new Set();
            const vertexKey = (v) => v.map((n) => n.toFixed(5)).join(',');
            cell.faces.forEach((face) => {
                for (let i = 0; i < face.vertices.length; i++) {
                    const a = face.vertices[i], b = face.vertices[(i + 1) % face.vertices.length];
                    const ka = vertexKey(a), kb = vertexKey(b);
                    const edge = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
                    if (seen.has(edge)) continue;
                    seen.add(edge);
                    positions.push(
                        a[0] - cell.center[0], a[1] - cell.center[1], a[2] - cell.center[2],
                        b[0] - cell.center[0], b[1] - cell.center[1], b[2] - cell.center[2]
                    );
                }
            });
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            return geometry;
        }
        function setHover(cell, targetKey) {
            const shown = cell || (targetKey && makeCell(targetKey));
            if (!shown) {
                if (hoverBox && hoverBox.visible) { hoverBox.visible = false; markRender(); }
                return;
            }
            if (!hoverBox) {
                hoverBox = new THREE.LineSegments(
                    new THREE.BufferGeometry(),
                    new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })
                );
                scene.add(hoverBox);
            }
            if (hoverKey !== shown.key) {
                hoverBox.geometry.dispose();
                hoverBox.geometry = makeHoverGeometry(shown);
                hoverKey = shown.key;
            }
            hoverBox.position.set(shown.center[0], shown.center[1], shown.center[2]);
            hoverBox.scale.setScalar(1.002);
            hoverBox.visible = true;
            markRender();
        }

        function rayFromEvent(event) {
            const rect = canvas.getBoundingClientRect();
            const locked = document.pointerLockElement === canvas;
            const x = locked ? 0 : ((event && Number.isFinite(event.clientX) ? event.clientX - rect.left : rect.width / 2) / Math.max(1, rect.width)) * 2 - 1;
            const y = locked ? 0 : -((event && Number.isFinite(event.clientY) ? event.clientY - rect.top : rect.height / 2) / Math.max(1, rect.height)) * 2 + 1;
            pointerNdc.set(clamp(x, -1, 1), clamp(y, -1, 1));
            updateCamera();
            raycaster.setFromCamera(pointerNdc, camera);
            return raycaster.ray;
        }
        function raycast(event) {
            const ray = rayFromEvent(event);
            const hits = raycaster.intersectObjects(pickMeshes, false);
            if (hits.length) {
                const hit = hits[0];
                const info = hit.object.geometry.userData.faceInfo && hit.object.geometry.userData.faceInfo[hit.faceIndex];
                if (info) return { cellKey: info.cell, neighborKey: info.neighbor, point: hit.point, normal: info.normal };
            }
            const point = ray.intersectPlane(groundPlane, new THREE.Vector3());
            if (point && point.x >= 0 && point.x <= LIMIT.x && point.y >= 0 && point.y <= LIMIT.y) {
                const key = cellKeyAtWorldShape(point.x, point.y, 0.01, world.settings.shape);
                if (key) return { cellKey: cellMap.has(key) ? key : null, neighborKey: cellMap.has(key) ? aboveKey(key) : key, point, normal: [0, 0, 1], ground: true };
            }
            return null;
        }
        function updateHover(event) {
            lastPointer = event || lastPointer;
            lastHit = raycast(lastPointer);
            setHover(lastHit && activeCell(lastHit.cellKey), lastHit && lastHit.neighborKey);
        }

        function record(changes) {
            if (!changes.length) return;
            history.push({ changes });
            if (history.length > 100) history.shift();
            redoStack = [];
        }
        function applyHistory(entry, undo) {
            const chunks = new Set();
            const addAround = (cell) => {
                if (!cell) return;
                chunks.add(chunkKey(cell));
                cell.faces.forEach((face) => {
                    const neighbor = makeCell(face.neighbor);
                    if (neighbor) chunks.add(chunkKey(neighbor));
                });
            };
            entry.changes.forEach(([key, before, after]) => {
                addAround(cellMap.get(key) || makeCell(key));
                const value = undo ? before : after;
                if (value === undefined || value === null) removeCell(key); else setCell(key, copyValue(value));
                addAround(cellMap.get(key) || makeCell(key));
            });
            chunks.forEach(rebuildChunk);
            lightsDirty = true;
            markRender();
            changed();
            syncControls();
        }
        function undo() {
            if (!canUse() || !history.length) return;
            const entry = history.pop();
            redoStack.push(entry);
            applyHistory(entry, true);
        }
        function redo() {
            if (!canUse() || !redoStack.length) return;
            const entry = redoStack.pop();
            history.push(entry);
            applyHistory(entry, false);
        }
        function edit(event, remove, altKey) {
            if (!canUse() || paused) return;
            const alt = altKey === undefined ? !!(event && event.altKey) : altKey;
            const hit = raycast(event);
            if (!hit) return;
            if (!remove && alt) {
                if (hit.cellKey) toggleLight(hit.cellKey);
                return;
            }
            const key = remove ? hit.cellKey : hit.neighborKey;
            if (!key || !validKey(key) || parseKey(key).shape !== shapeCode()) return;
            const before = cellMap.has(key) ? copyValue(world.cells[key]) : undefined;
            if (remove && before === undefined) return;
            if (!remove && before !== undefined) return;
            const after = remove ? undefined : normalizeValue([api.getColor ? api.getColor() : '#f5f5f5', world.settings.emit ? 1 : 0]);
            record([[key, before, after]]);
            const old = remove ? removeCell(key) : setCell(key, after);
            rebuildAround(key, old);
            changed(true);
            syncControls();
            updateHover(event);
        }
        function toggleLight(key) {
            const cell = activeCell(key);
            if (!cell || !canUse() || paused) return;
            const before = copyValue(world.cells[key]);
            const after = normalizeValue([cell.color, cell.emit ? 0 : 1]);
            record([[key, before, after]]);
            const old = setCell(key, after);
            rebuildAround(key, old);
            changed();
            syncControls();
            markRender();
        }
        function toggleTargetLight() {
            const hit = raycast(lastPointer);
            lastHit = hit;
            if (hit && hit.cellKey) toggleLight(hit.cellKey);
        }

        function nearbyCells(x, y, z, radius, allZ = false) {
            const out = [];
            const cx = Math.floor(x / CHUNK), cy = Math.floor(y / CHUNK), cz = Math.floor(z / CHUNK);
            const reach = Math.ceil(radius / CHUNK) + 1;
            const minK = allZ ? 0 : cz - reach;
            const maxK = allZ ? Math.floor(worldHeight(world.settings.shape) / CHUNK) : cz + reach;
            for (let i = cx - reach; i <= cx + reach; i++) for (let j = cy - reach; j <= cy + reach; j++) for (let k = minK; k <= maxK; k++) {
                const list = chunkCells.get(`${i},${j},${k}`);
                if (list) list.forEach((cell) => out.push(cell));
            }
            return out;
        }
        function playerRadius() { return 0.26 * world.settings.characterSize / 1.8; }
        function playerHeight(crouched = player.crouch) { return world.settings.characterSize * (crouched ? 0.62 : 1); }
        function cellOverlapsXY(cell, x, y, radius) {
            if (cell.shape !== 'c') return circleIntersectsPolygon(cell, cellPolygon(cell), x, y, radius);
            const b = cell.bounds;
            return x + radius > b.min[0] && x - radius < b.max[0] && y + radius > b.min[1] && y - radius < b.max[1];
        }
        function collides(x, y, z, height = playerHeight()) {
            const radius = playerRadius();
            if (x - radius < 0 || y - radius < 0 || x + radius > LIMIT.x || y + radius > LIMIT.y || z < 0 || z + height > worldHeight(world.settings.shape) + 4) return true;
            return nearbyCells(x, y, z + height / 2, radius + 1).some((cell) => {
                const b = cell.bounds;
                if (z + height <= b.min[2] + 0.001 || z >= b.max[2] - 0.001) return false;
                return cellOverlapsXY(cell, x, y, radius);
            });
        }
        function groundAt(x, y, z) {
            let ground = 0;
            const radius = playerRadius();
            nearbyCells(x, y, z, radius, true).forEach((cell) => {
                const b = cell.bounds;
                if (!cellOverlapsXY(cell, x, y, radius)) return;
                if (b.max[2] <= z + 0.35 && b.max[2] > ground) ground = b.max[2];
            });
            return ground;
        }
        function resolvePlayerPosition() {
            const radius = playerRadius();
            const x = clamp(player.x, radius, LIMIT.x - radius), y = clamp(player.y, radius, LIMIT.y - radius);
            const moved = x !== player.x || y !== player.y;
            player.x = x; player.y = y;
            if (!collides(x, y, player.z)) return moved;
            if (!player.crouch && !collides(x, y, player.z, playerHeight(true))) {
                player.crouch = true;
                return true;
            }
            const safeGround = groundAt(x, y, worldHeight(world.settings.shape));
            if (!collides(x, y, safeGround)) {
                player.z = safeGround;
                player.velocityZ = 0;
                player.onGround = true;
                return true;
            }
            player.x = 50; player.y = 50;
            player.z = groundAt(50, 50, worldHeight(world.settings.shape));
            player.velocityZ = 0;
            player.onGround = true;
            return true;
        }
        function movePlayer(dt) {
            if (cameraMode === 'orbit' || paused) return false;
            const before = {
                x: player.x, y: player.y, z: player.z,
                velocityZ: player.velocityZ, onGround: player.onGround, crouch: player.crouch
            };
            const size = world.settings.characterSize;
            const flight = cameraMode === 'flight';
            if (!flight) player.crouch = !!(keys.ControlLeft || keys.ControlRight);
            const forward = (keys.KeyW ? 1 : 0) - (keys.KeyS ? 1 : 0);
            const side = (keys.KeyD ? 1 : 0) - (keys.KeyA ? 1 : 0);
            if (!flight) resolvePlayerPosition();
            const speed = (flight ? 10 : (player.crouch ? 2.4 : 4.8)) * Math.max(0.75, size / 1.8);
            if (forward || side) {
                const length = Math.hypot(forward, side) || 1;
                const f = forward / length, s = side / length;
                const dx = (Math.cos(player.yaw) * f + Math.sin(player.yaw) * s) * speed * dt;
                const dy = (Math.sin(player.yaw) * f - Math.cos(player.yaw) * s) * speed * dt;
                const attempt = (nx, ny) => {
                    if (flight) { player.x = clamp(nx, 0, LIMIT.x); player.y = clamp(ny, 0, LIMIT.y); return; }
                    if (!collides(nx, ny, player.z)) { player.x = nx; player.y = ny; return; }
                    const step = groundAt(nx, ny, player.z + 0.45);
                    if (step > player.z && step - player.z <= 0.45 && !collides(nx, ny, step)) { player.x = nx; player.y = ny; player.z = step; }
                };
                attempt(player.x + dx, player.y);
                attempt(player.x, player.y + dy);
            }
            if (flight) {
                const vertical = (keys.Space ? 1 : 0) - (keys.ControlLeft || keys.ControlRight ? 1 : 0);
                if (vertical) player.z = clamp(player.z + vertical * speed * dt, 0, worldHeight(world.settings.shape) + 4);
                player.velocityZ = 0;
            } else {
                if (keys.Space && player.onGround) { player.velocityZ = 7.2 * Math.max(0.8, size / 1.8); player.onGround = false; keys.Space = false; }
                const previousZ = player.z, previousOnGround = player.onGround;
                player.velocityZ -= 18 * dt;
                const nextZ = previousZ + player.velocityZ * dt;
                const ground = groundAt(player.x, player.y, previousZ);
                if (nextZ <= ground && player.velocityZ <= 0) { player.z = ground; player.velocityZ = 0; player.onGround = true; }
                else { player.z = nextZ; player.onGround = false; }
                if (collides(player.x, player.y, player.z)) {
                    player.z = previousZ;
                    player.velocityZ = 0;
                    player.onGround = previousOnGround;
                }
            }
            const moved = before.x !== player.x || before.y !== player.y || before.z !== player.z
                || before.velocityZ !== player.velocityZ || before.onGround !== player.onGround || before.crouch !== player.crouch;
            if (moved) { playerDirty = true; markRender(); }
            return moved;
        }

        function syncInputLock() {
            const next = !!(active && !paused && !document.hidden && canUse()
                && !typing(document.activeElement) && !document.querySelector('.modal.active'));
            const desktop = root.remminDesktop;
            if (!desktop || !desktop.setGridLock || next === desktopLock) return;
            try { desktop.setGridLock(next); desktopLock = next; }
            catch (_) { /* the desktop shell is unavailable */ }
        }
        function syncPauseUi() {
            const overlay = $('grid3dPause');
            if (overlay) overlay.hidden = !paused;
            container.classList.toggle('paused', paused);
            const crosshair = $('grid3dCrosshair');
            if (crosshair) crosshair.hidden = paused || cameraMode === 'orbit';
            syncInputLock();
        }
        function fullscreenActive() {
            const doc = root.document;
            return !!(doc && doc.fullscreenElement === doc.documentElement && doc.documentElement.classList.contains('grid3d-fullscreen'));
        }
        function syncFullscreenUi() {
            const on = fullscreenActive();
            container.classList.toggle('fullscreen', on);
            root.document.querySelectorAll('.grid-3d-fullscreen-toggle').forEach((button) => {
                const label = on ? 'Exit fullscreen' : 'Fullscreen';
                button.textContent = label;
                button.title = label;
                button.setAttribute('aria-pressed', String(on));
            });
        }
        async function leaveFullscreen() {
            const doc = root.document;
            const mine = doc.documentElement.classList.contains('grid3d-fullscreen');
            doc.documentElement.classList.remove('grid3d-fullscreen');
            try {
                if (mine && doc.fullscreenElement && doc.exitFullscreen) await doc.exitFullscreen();
            } catch (_) { /* the browser already left fullscreen */ }
            syncFullscreenUi();
            if (active) resize();
        }
        async function toggleFullscreen() {
            stopInteraction();
            if (fullscreenActive()) { await leaveFullscreen(); return; }
            const doc = root.document;
            try {
                if (doc.fullscreenElement && doc.exitFullscreen) await doc.exitFullscreen();
                if (!doc.documentElement.requestFullscreen) throw new Error('Fullscreen is unavailable');
                doc.documentElement.classList.add('grid3d-fullscreen');
                await doc.documentElement.requestFullscreen();
            } catch (_) {
                doc.documentElement.classList.remove('grid3d-fullscreen');
                if (api.toast) api.toast('Fullscreen is unavailable in this browser.');
            }
            syncFullscreenUi();
            if (active) resize();
        }
        function fullscreenChanged() {
            const doc = root.document;
            if (doc.fullscreenElement !== doc.documentElement) doc.documentElement.classList.remove('grid3d-fullscreen');
            syncFullscreenUi();
            if (active) resize();
        }
        const controlCopies = (id) => [...root.document.querySelectorAll(`[data-grid3d-source="${id}"]`)];
        function eachControl(id, fn) {
            const el = $(id);
            if (el) fn(el);
            controlCopies(id).forEach(fn);
        }
        function syncControls() {
            const setValue = (id, value) => eachControl(id, (el) => { el.value = value; });
            setValue('grid3dGraphics', world.settings.graphics);
            setValue('grid3dProjection', world.settings.projection);
            setValue('grid3dShape', world.settings.shape);
            setValue('grid3dCharacterSize', String(world.settings.characterSize));
            eachControl('grid3dEmit', (emit) => {
                emit.classList.toggle('active', world.settings.emit);
                emit.setAttribute('aria-pressed', String(world.settings.emit));
            });
            eachControl('grid3dMoveMode', (move) => {
                move.textContent = world.settings.moveMode === 'walk' ? 'Walk mode' : 'Flight mode';
                move.classList.toggle('active', cameraMode !== 'orbit');
            });
            eachControl('grid3dOrbit', (button) => button.classList.toggle('active', cameraMode === 'orbit'));
            syncPauseUi();
            syncFullscreenUi();
            syncColor();
            updateStatus(true);
        }
        function syncColor() {
            const color = api.getColor ? api.getColor() : '#f5f5f5';
            eachControl('grid3dColorSwatch', (swatch) => { swatch.style.background = color; });
        }
        function updateStatus(force) {
            const now = Date.now();
            if (!force && now - lastStatus < 250) return;
            lastStatus = now;
            const emitters = emitterCells.size;
            const mode = paused ? 'Paused' : cameraMode === 'orbit' ? 'Orbit' : cameraMode === 'walk' ? 'Walk' : 'Flight';
            const position = cameraMode === 'orbit' ? '' : ` · ${player.x.toFixed(1)}, ${player.y.toFixed(1)}, ${player.z.toFixed(1)} m`;
            setStatus(`${cellMap.size.toLocaleString()} blocks · ${emitters} emitting · ${Math.min(emitters, MAX_LIGHTS)} coloured lights · ${mode}${position}`);
        }
        function setCameraMode(mode) {
            stopInteraction();
            if (mode === 'orbit') {
                cameraMode = 'orbit';
                if (document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
            } else {
                cameraMode = mode === 'flight' ? 'flight' : 'walk';
                world.settings.moveMode = cameraMode;
                player.crouch = false;
                player.velocityZ = 0;
                if (cameraMode === 'walk') resolvePlayerPosition();
                changed();
            }
            keys.KeyW = keys.KeyA = keys.KeyS = keys.KeyD = keys.Space = keys.ControlLeft = keys.ControlRight = false;
            syncControls();
            markRender();
        }
        function clearWorld() {
            if (!canUse()) return;
            Promise.resolve(api.confirmClear ? api.confirmClear() : true).then((ok) => {
                if (!ok || !canUse()) return;
                const changes = [];
                [...cellMap.keys()].forEach((key) => { changes.push([key, copyValue(world.cells[key]), undefined]); removeCell(key); });
                record(changes);
                rebuildAllMeshes();
                changed();
                syncControls();
            });
        }
        function fillBottomLayers() {
            if (!canUse()) return;
            const input = $('grid3dFillLayers');
            const layers = input ? Number(input.value) : 1;
            if (!Number.isInteger(layers) || layers < 1 || layers > LIMIT.z) {
                if (api.toast) api.toast(`Enter a whole number of layers from 1 to ${LIMIT.z}.`);
                return;
            }
            const targetNote = note, targetWorld = world, shape = world.settings.shape;
            const keys = [];
            for (let z = 0; z < layers; z++) {
                forEachCellKey(shape, z, (key) => keys.push(key));
                if (keys.length > MAX_FILL_CELLS) break;
            }
            if (keys.length > MAX_FILL_CELLS) {
                if (api.toast) api.toast(`This fill exceeds ${MAX_FILL_CELLS.toLocaleString()} blocks. Choose fewer layers.`);
                return;
            }
            const color = api.getColor ? api.getColor() : '#f5f5f5';
            const after = normalizeValue([color, world.settings.emit ? 1 : 0]);
            const afterCode = JSON.stringify(after), changes = [];
            keys.forEach((key) => {
                const before = world.cells[key];
                if (before !== undefined && JSON.stringify(normalizeValue(before)) === afterCode) return;
                changes.push([key, copyValue(before), copyValue(after)]);
            });
            if (!changes.length) {
                if (api.toast) api.toast('The bottom layers already use this colour and light setting.');
                return;
            }
            const additions = changes.reduce((count, [, before]) => count + (before === undefined ? 1 : 0), 0);
            if (Object.keys(world.cells).length + additions > MAX_CELLS) {
                if (api.toast) api.toast(`This fill would exceed the ${MAX_CELLS.toLocaleString()}-block world limit. Choose fewer layers or clear some blocks.`);
                return;
            }
            const details = { layers, cells: changes.length, color: valueParts(after).color, emit: world.settings.emit };
            if (!api.confirmFill) {
                if (api.toast) api.toast('Fill confirmation is unavailable.');
                return;
            }
            Promise.resolve(api.confirmFill(details)).then((ok) => {
                if (!ok || !canUse() || note !== targetNote || world !== targetWorld || world.settings.shape !== shape) return;
                stopInteraction();
                changes.forEach(([key, , value]) => setCell(key, value));
                record(changes);
                rebuildAllMeshes();
                changed();
                syncControls();
                if (api.toast) api.toast(`Filled ${changes.length.toLocaleString()} blocks in bottom ${layers} ${layers === 1 ? 'layer' : 'layers'}.`);
            });
        }
        function downloadPNG() {
            if (!canUse()) return;
            updateCamera();
            renderer.render(scene, camera);
            canvas.toBlob((blob) => {
                if (!blob) { if (api.toast) api.toast('Could not make the 3D picture'); return; }
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${api.exportName ? api.exportName() : 'Remmin'}-3D.png`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 4000);
            }, 'image/png');
        }

        function repeatEdit(time) {
            if (paused || !press || press.altKey) return;
            if (press.repeatAt < 0) { press.repeatAt = time + 120; return; }
            if (time < press.repeatAt) return;
            press.repeatAt = time + 120;
            edit(lastPointer, press.button === 2, press.altKey);
        }
        function cancelPress() {
            const captures = new Set([press, drag, pausedDrag].filter(Boolean).map((current) => current.id));
            press = null;
            drag = null;
            pausedDrag = null;
            captures.forEach((id) => {
                try { canvas.releasePointerCapture(id); } catch (_) { /* optional */ }
            });
            pausedChordUsed = false;
            lastPointer = null;
            lastHit = null;
            if (hoverBox && hoverBox.visible) { hoverBox.visible = false; markRender(); }
        }
        function stopInteraction() {
            cancelPress();
            clearKeys();
            flush();
            markRender();
        }
        function setPaused(value) {
            if (paused === value) return;
            paused = value;
            stopInteraction();
            if (paused && document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
            lastFrame = 0;
            syncPauseUi();
            updateStatus(true);
            markRender();
        }
        function frame(time) {
            if (!active || document.hidden) { raf = 0; lastFrame = 0; return; }
            syncInputLock();
            const dt = Math.min(0.05, Math.max(0, (time - (lastFrame || time)) / 1000));
            lastFrame = time;
            if (!canRender()) {
                if (!renderBlocked) { renderBlocked = true; stopInteraction(); }
                raf = 0;
                return;
            }
            renderBlocked = false;
            const moved = movePlayer(dt);
            repeatEdit(time);
            if (!active) { raf = 0; return; }
            if (needsRender || moved || lightsDirty) {
                updateCamera();
                updateLights();
                renderer.render(scene, camera);
                needsRender = false;
                updateStatus(false);
            }
            raf = 0;
            if (!active || document.hidden) return;
            const movement = !paused && cameraMode !== 'orbit' && !!(keys.KeyW || keys.KeyA || keys.KeyS || keys.KeyD || keys.Space || keys.ControlLeft || keys.ControlRight);
            const airborne = !paused && cameraMode === 'walk' && !player.onGround;
            const repeating = !paused && !!press && !press.altKey;
            if (needsRender || lightsDirty || movement || airborne || repeating) requestFrame();
        }
        function activate(nextNote) {
            if (!nextNote || (api.isLocked && api.isLocked(nextNote))) {
                if (active) deactivate();
                setStatus('Unlock this note to use the 3D Grid.');
                return;
            }
            if (active && note === nextNote && note.grid3d === world) { resize(); syncControls(); markRender(); return; }
            if (active) stopInteraction(); else cancelPress();
            paused = false;
            pausedDrag = null;
            note = nextNote;
            world = normalizeWorld(note.grid3d);
            note.grid3d = world;
            active = true;
            renderBlocked = false;
            cameraMode = 'orbit';
            history = []; redoStack = [];
            const oldNormal = normalMaterial, oldEmitter = emitterMaterial;
            makeMaterials();
            if (oldNormal) oldNormal.dispose();
            if (oldEmitter) oldEmitter.dispose();
            applyProjection();
            loadWorld();
            resize();
            updateCamera();
            lastFrame = 0;
            cancelFrame();
            markRender();
        }
        function deactivate() {
            if (!active) { cancelFrame(); return; }
            paused = false;
            stopInteraction();
            active = false;
            leaveFullscreen();
            syncPauseUi();
            cancelFrame();
            if (document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
            note = null;
            world = null;
        }
        function flush() {
            if (!note || !world) return;
            world.player = { x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch, orthoHeight: playerOrthoHeight };
            const dirty = saveDeferred || playerDirty;
            saveDeferred = false;
            playerDirty = false;
            if (dirty) changed();
        }

        function typing(target) {
            return target && target.closest && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]');
        }
        function containKey(event) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
        function keyDown(event) {
            if (!canUse() || typing(event.target) || document.querySelector('.modal.active')) return;
            const key = event.key.toLowerCase();
            const mod = event.ctrlKey || event.metaKey;
            if ((event.code === 'KeyQ' || event.code === 'Tab') && !event.repeat && !mod && !event.altKey && !event.shiftKey) {
                containKey(event);
                setPaused(!paused);
                return;
            }
            if (paused) return;
            containKey(event);
            if (mod && (key === 'z' || key === 'y')) {
                stopInteraction();
                if (key === 'y' || event.shiftKey) redo(); else undo();
                return;
            }
            if (event.code === 'KeyE' && !event.repeat && !mod && !event.altKey) { toggleTargetLight(); return; }
            if (event.code === 'Escape') {
                stopInteraction();
                if (document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
                return;
            }
            if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ControlLeft', 'ControlRight'].includes(event.code)) {
                // Modified movement chords stay contained without starting movement.
                if (event.metaKey || event.altKey || (mod && key === 's')) return;
                if (event.code !== 'Space' || !event.repeat) keys[event.code] = true;
                markRender();
            }
        }
        function keyUp(event) {
            if (!active || paused) return;
            if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ControlLeft', 'ControlRight'].includes(event.code)) keys[event.code] = false;
            markRender();
            if (!canUse() || typing(event.target) || document.querySelector('.modal.active')) return;
            containKey(event);
        }
        function clearKeys() { Object.keys(keys).forEach((key) => { keys[key] = false; }); }
        function pausedCameraChord(event) {
            return !!(event && (event.buttons & 1) && (event.buttons & 2));
        }
        function pointerDown(event) {
            if (!canUse() || typing(event.target) || document.querySelector('.modal.active')) return;
            markRender();
            if (paused) {
                if (!pausedCameraChord(event)) { pausedChordUsed = false; return; }
                pausedChordUsed = true;
                pausedDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, pan: false };
                lastPointer = event;
                try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            canvas.focus();
            lastPointer = event;
            if (cameraMode !== 'orbit' && event.button === 0 && !event.shiftKey && document.pointerLockElement !== canvas && canvas.requestPointerLock) {
                stopInteraction();
                lastPointer = event;
                drag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, pan: false, lockRequest: true };
                try {
                    const request = canvas.requestPointerLock();
                    if (request && request.catch) request.catch(() => {});
                } catch (_) { /* the next click can retry */ }
                try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            if (event.button === 1 || (event.button === 0 && event.shiftKey)) {
                drag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, pan: event.shiftKey };
                press = null;
            } else if (event.button === 0 || event.button === 2) {
                press = {
                    id: event.pointerId, button: event.button, x: event.clientX, y: event.clientY,
                    lastX: event.clientX, lastY: event.clientY, moved: false, altKey: event.altKey, repeatAt: -1
                };
                drag = null;
            } else return;
            try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
            event.preventDefault();
            event.stopPropagation();
            if (press) edit(event, press.button === 2);
        }
        function applyCameraDrag(current, dx, dy) {
            if (cameraMode === 'orbit') {
                if (current.pan) {
                    const direction = camera.getWorldDirection(new THREE.Vector3());
                    const right = new THREE.Vector3().crossVectors(direction, camera.up).normalize();
                    const up = new THREE.Vector3().crossVectors(right, direction).normalize();
                    const scale = orbit.distance * 0.0015;
                    orbit.target.addScaledVector(right, -dx * scale).addScaledVector(up, dy * scale);
                } else {
                    orbit.yaw -= dx * 0.005;
                    orbit.pitch = clamp(orbit.pitch + dy * 0.005, 0.08, 1.45);
                }
            } else if (document.pointerLockElement !== canvas || paused) {
                player.yaw -= dx * 0.004;
                player.pitch = clamp(player.pitch - dy * 0.004, -1.45, 1.45);
                playerDirty = true;
            }
            markRender();
        }
        function endPausedDrag(event) {
            if (!pausedDrag || pausedDrag.id !== event.pointerId) return;
            pausedChordUsed = true;
            pausedDrag = null;
            try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* optional */ }
            flush();
            markRender();
        }
        function pointerMove(event) {
            if (!canUse()) return;
            markRender();
            if (paused) {
                if (!pausedCameraChord(event)) { endPausedDrag(event); return; }
                pausedChordUsed = true;
                if (!pausedDrag) {
                    pausedDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, pan: false };
                    try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
                }
                const current = pausedDrag;
                if (current.id !== event.pointerId) return;
                lastPointer = event;
                const dx = event.clientX - current.lastX, dy = event.clientY - current.lastY;
                if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 4) current.moved = true;
                if (current.moved) applyCameraDrag(current, dx, dy);
                current.lastX = event.clientX; current.lastY = event.clientY;
                event.preventDefault(); event.stopPropagation();
                return;
            }
            lastPointer = event;
            const current = drag || press;
            if (current && current.id === event.pointerId) {
                const dx = event.clientX - current.lastX, dy = event.clientY - current.lastY;
                if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 4) current.moved = true;
                if (current.moved) applyCameraDrag(current, dx, dy);
                current.lastX = event.clientX; current.lastY = event.clientY;
                event.preventDefault(); event.stopPropagation();
                return;
            }
            updateHover(event);
        }
        function pointerUp(event) {
            if (active) markRender();
            if (paused) { endPausedDrag(event); return; }
            const current = drag || press;
            if (current && current.id === event.pointerId) {
                press = null; drag = null;
                try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* optional */ }
                flush();
                event.preventDefault(); event.stopPropagation();
            }
        }
        function wheel(event) {
            if (!canUse() || paused) return;
            event.preventDefault(); event.stopPropagation();
            if (cameraMode === 'orbit') orbit.distance = clamp(orbit.distance * Math.exp(event.deltaY * 0.001), 8, 360);
            else if (camera === perspective) { perspective.fov = clamp(perspective.fov + event.deltaY * 0.02, 35, 85); perspective.updateProjectionMatrix(); }
            else {
                playerOrthoHeight = clamp(playerOrthoHeight * Math.exp(event.deltaY * 0.001), 6, 180);
                playerDirty = true;
            }
            markRender();
        }
        function mouseLook(event) {
            if (paused || document.pointerLockElement !== canvas || !canUse() || !canRender() || cameraMode === 'orbit') return;
            player.yaw -= (event.movementX || 0) * 0.0035;
            player.pitch = clamp(player.pitch - (event.movementY || 0) * 0.0035, -1.45, 1.45);
            playerDirty = true;
            markRender();
        }
        function suppressPausedContextMenu(event) {
            if (!active || !paused) return;
            // Windows sends contextmenu after the chord-breaking pointer event.
            if (pausedDrag || pausedCameraChord(event) || pausedChordUsed) {
                event.preventDefault();
                if (!pausedDrag && !pausedCameraChord(event)) pausedChordUsed = false;
            }
        }
        function handleFocus() {
            syncInputLock();
            if (active && !document.hidden) wake();
        }
        function handleBlur() {
            stopInteraction();
            cancelFrame();
            syncInputLock();
        }
        function handleFocusOut() {
            syncInputLock();
            if (active && !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus())) wake();
        }
        function handleVisibility() {
            syncInputLock();
            if (document.hidden) {
                stopInteraction();
                cancelFrame();
            } else if (active) wake();
        }

        canvas.addEventListener('pointerdown', pointerDown);
        canvas.addEventListener('pointermove', pointerMove);
        canvas.addEventListener('pointerup', pointerUp);
        canvas.addEventListener('pointercancel', pointerUp);
        document.addEventListener('pointerdown', (event) => {
            if (paused && !pausedCameraChord(event)) pausedChordUsed = false;
            if (active) wake();
        }, true);
        document.addEventListener('pointerup', (event) => { if (paused) endPausedDrag(event); }, true);
        document.addEventListener('pointercancel', (event) => { if (paused) endPausedDrag(event); }, true);
        canvas.addEventListener('wheel', wheel, { passive: false });
        document.addEventListener('contextmenu', suppressPausedContextMenu, true);
        canvas.addEventListener('contextmenu', (event) => {
            if (active && !paused) event.preventDefault();
            else suppressPausedContextMenu(event);
        });
        root.addEventListener('keydown', keyDown, true);
        root.addEventListener('keyup', keyUp, true);
        document.addEventListener('mousemove', mouseLook);
        document.addEventListener('pointerlockchange', () => {
            if (!paused) stopInteraction();
            updateStatus(true);
            markRender();
        });
        document.addEventListener('fullscreenchange', fullscreenChanged);
        document.addEventListener('pointerlockerror', () => {
            if (!drag || !drag.lockRequest) stopInteraction();
            if (api.toast) api.toast('Pointer lock is unavailable. Hold MB1 or MB2 and drag to look, or use Shift+drag.');
            updateStatus(true);
            markRender();
        });
        root.addEventListener('blur', handleBlur);
        root.addEventListener('focus', handleFocus);
        root.addEventListener('focusin', handleFocus);
        root.addEventListener('focusout', handleFocusOut);
        document.addEventListener('visibilitychange', handleVisibility);
        root.addEventListener('resize', () => { if (active) resize(); });
        if (root.ResizeObserver) new root.ResizeObserver(() => { if (active) resize(); }).observe(container);

        function copyToolbarToMenu() {
            const toolbar = $('grid3dToolbar'), host = $('grid3dMenuControls');
            if (!toolbar || !host) return;
            const tools = toolbar.querySelector('.draw-tools');
            if (!tools) return;
            host.innerHTML = '';
            let field = null;
            [...tools.children].forEach((child) => {
                const copy = child.cloneNode(true);
                const rename = (el) => {
                    if (el.id) {
                        el.dataset.grid3dSource = el.id;
                        el.id = `grid3dMenu-${el.id}`;
                    }
                    if (el.tagName === 'LABEL' && el.htmlFor) el.htmlFor = `grid3dMenu-${el.htmlFor}`;
                };
                rename(copy);
                copy.querySelectorAll('*').forEach(rename);
                if (child.tagName === 'LABEL') {
                    field = document.createElement('div');
                    field.className = 'grid-3d-menu-field';
                    host.appendChild(field);
                    field.appendChild(copy);
                } else if (field && (child.tagName === 'SELECT' || child.tagName === 'INPUT' || child.id === 'grid3dFill')) {
                    field.appendChild(copy);
                    if (child.id !== 'grid3dFillLayers') field = null;
                } else {
                    field = null;
                    host.appendChild(copy);
                }
            });
        }
        function linkToolbarCopies() {
            const host = $('grid3dMenuControls');
            if (!host) return;
            host.querySelectorAll('[data-grid3d-source]').forEach((copy) => {
                const source = $(copy.dataset.grid3dSource);
                if (!source) return;
                if (copy.tagName === 'SELECT') {
                    copy.addEventListener('change', () => {
                        source.value = copy.value;
                        source.dispatchEvent(new Event('change', { bubbles: true }));
                    });
                    source.addEventListener('change', () => { copy.value = source.value; });
                } else if (copy.tagName === 'INPUT') {
                    copy.addEventListener('input', () => { source.value = copy.value; });
                    source.addEventListener('input', () => { copy.value = source.value; });
                    copy.addEventListener('keydown', (event) => {
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        event.stopPropagation();
                        source.value = copy.value;
                        fillBottomLayers();
                    });
                } else if (copy.tagName === 'BUTTON') {
                    copy.addEventListener('click', () => source.click());
                }
            });
        }

        const bind = (id, event, fn) => { const el = $(id); if (el) el.addEventListener(event, fn); };
        bind('grid3dUndo', 'click', undo);
        bind('grid3dRedo', 'click', redo);
        bind('grid3dColorSwatch', 'click', () => { if (api.openColor) api.openColor(); });
        bind('grid3dEmit', 'click', () => { if (!canUse()) return; world.settings.emit = !world.settings.emit; changed(); syncControls(); });
        bind('grid3dGraphics', 'change', (event) => {
            if (!canUse()) return;
            world.settings.graphics = event.target.value;
            const oldNormal = normalMaterial, oldEmitter = emitterMaterial;
            makeMaterials();
            applyMaterials();
            if (oldNormal) oldNormal.dispose();
            if (oldEmitter) oldEmitter.dispose();
            changed(); syncControls();
        });
        bind('grid3dProjection', 'change', (event) => {
            if (!canUse() || !['perspective', 'orthographic'].includes(event.target.value)) return;
            stopInteraction();
            world.settings.projection = event.target.value;
            applyProjection(); resetOrbit(); changed(); syncControls();
        });
        bind('grid3dShape', 'change', (event) => {
            if (!canUse() || !['cubic', 'hex', 'triangles'].includes(event.target.value)) return;
            if (world.settings.shape === event.target.value) return;
            stopInteraction();
            world.settings.shape = event.target.value;
            history = []; redoStack = [];
            loadWorld(); changed(); syncControls();
        });
        bind('grid3dCharacterSize', 'change', (event) => {
            if (!canUse()) return;
            world.settings.characterSize = Number(event.target.value) || 1.8;
            changed(); syncControls(); markRender();
        });
        bind('grid3dMoveMode', 'click', () => {
            if (!canUse()) return;
            setCameraMode(cameraMode === 'orbit' ? world.settings.moveMode : (cameraMode === 'walk' ? 'flight' : 'walk'));
        });
        bind('grid3dOrbit', 'click', () => { if (canUse()) { setCameraMode('orbit'); resetOrbit(); } });
        bind('grid3dFill', 'click', fillBottomLayers);
        bind('grid3dFillLayers', 'keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            event.stopPropagation();
            fillBottomLayers();
        });
        bind('grid3dClear', 'click', clearWorld);
        bind('grid3dDownload', 'click', downloadPNG);
        bind('grid3dFullscreen', 'click', toggleFullscreen);
        bind('grid3dMenuFullscreen', 'click', toggleFullscreen);
        bind('grid3dResume', 'click', () => setPaused(false));
        copyToolbarToMenu();
        linkToolbarCopies();

        makeMaterials();
        return {
            activate, deactivate, flush, resize, wake, undo, redo, syncColor, downloadPNG,
            resetHistory() { stopInteraction(); history = []; redoStack = []; },
            get active() { return active; }
        };
    }

    const exported = { create, normalizeWorld, normalizeKey, makeCell, cellKeyAtWorldShape, forEachCellKey, hexCoordsAt, worldHeight, surfaceNormalData, TRIANGLE_H, TRIANGLE_Z, MAX_FILL_CELLS, LIMIT };
    root.RemminGrid3D = exported;
    if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof window !== 'undefined' ? window : globalThis);
