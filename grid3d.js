/* Remmin's offline 3D Grid. The app supplies note storage and UI callbacks through create(). */
(function (root) {
    'use strict';

    const LIMIT = { x: 100, y: 100, z: 50 };
    const CHUNK = 12;
    const MAX_LIGHTS = 16;
    const MAX_CELLS = 600000;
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
        const m = /^([ch]):(-?\d+),(-?\d+),(-?\d+)$/.exec(String(key || ''));
        if (!m) return null;
        return { shape: m[1], a: Number(m[2]), b: Number(m[3]), z: Number(m[4]) };
    }

    function hexCenter(q, r, z) {
        return [50 + 1.5 * q, 50 + Math.sqrt(3) * (r + q / 2), z + 0.5];
    }

    function validKey(key) {
        const p = parseKey(key);
        if (!p || !Number.isInteger(p.a) || !Number.isInteger(p.b) || !Number.isInteger(p.z) || p.z < 0 || p.z >= LIMIT.z) return false;
        if (p.shape === 'c') return p.a >= 0 && p.a < LIMIT.x && p.b >= 0 && p.b < LIMIT.y;
        if (Math.abs(p.a) > 256 || Math.abs(p.b) > 256) return false;
        const c = hexCenter(p.a, p.b, p.z);
        // Hexagons at the edge may overhang the rectangular world by one cell.
        return c[0] >= -1 && c[0] <= LIMIT.x + 1 && c[1] >= -1 && c[1] <= LIMIT.y + 1;
    }

    function normalizeKey(key) {
        let text = String(key || '');
        if (!/^[ch]:/.test(text)) text = `c:${text}`;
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

    function valueParts(value) {
        const normalized = normalizeValue(value);
        return Array.isArray(normalized) ? { color: normalized[0], emit: true } : { color: normalized, emit: false };
    }

    function normalizeWorld(raw) {
        const out = { version: 1, cells: {}, settings: { ...DEFAULT_SETTINGS }, player: null };
        if (!raw || typeof raw !== 'object') return out;
        const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
        if (['wireframe', 'lit', 'shaded'].includes(settings.graphics)) out.settings.graphics = settings.graphics;
        if (['perspective', 'axonometric'].includes(settings.projection)) out.settings.projection = settings.projection;
        if (['cubic', 'hex'].includes(settings.shape)) out.settings.shape = settings.shape;
        if ([1.8, 2.7, 3.8].includes(Number(settings.characterSize))) out.settings.characterSize = Number(settings.characterSize);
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
                z: clamp(finite(raw.player.z, 0), 0, LIMIT.z + 10),
                yaw: finite(raw.player.yaw, 0),
                pitch: clamp(finite(raw.player.pitch, 0), -1.45, 1.45)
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
        const bottom = [], top = [];
        for (let i = 0; i < 6; i++) {
            const angle = i * Math.PI / 3;
            const x = center[0] + Math.cos(angle), y = center[1] + Math.sin(angle);
            bottom.push([x, y, z]);
            top.push([x, y, z + 1]);
        }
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
        const center = p.shape === 'c' ? [p.a + 0.5, p.b + 0.5, p.z + 0.5] : hexCenter(p.a, p.b, p.z);
        const radiusY = p.shape === 'c' ? 0.5 : Math.sqrt(3) / 2;
        const cell = {
            key, shape: p.shape, a: p.a, b: p.b, z: p.z, center,
            bounds: {
                min: [center[0] - (p.shape === 'c' ? 0.5 : 1), center[1] - radiusY, p.z],
                max: [center[0] + (p.shape === 'c' ? 0.5 : 1), center[1] + radiusY, p.z + 1]
            },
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
            deactivate() {}, flush() {}, resize() {}, undo() {}, redo() {}, resetHistory() {}, syncColor() {},
            downloadPNG() { if (api.toast) api.toast('The 3D renderer is not available'); }
        };
        if (!canvas || !container || !root.THREE) return inactive;
        const THREE = root.THREE;
        let renderer;
        try {
            renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
        } catch (err) {
            console.warn('3D Grid: WebGL is unavailable', err);
            return inactive;
        }
        renderer.outputEncoding = THREE.sRGBEncoding;
        renderer.setPixelRatio(Math.min(2, Math.max(1, root.devicePixelRatio || 1)));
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
        let normalMaterial, emitterMaterial, hoverBox, gridLines;
        let press = null, drag = null, lastPointer = null, lastHit = null;
        const keys = Object.create(null);
        const orbit = { target: new THREE.Vector3(50, 50, 15), yaw: Math.PI / 4, pitch: 0.65, distance: 145 };
        const player = { x: 50, y: 50, z: 0, yaw: 0, pitch: 0, velocityZ: 0, onGround: true, crouch: false };
        let playerDirty = false;
        const raycaster = new THREE.Raycaster();
        const pointerNdc = new THREE.Vector2();
        const tmpVector = new THREE.Vector3();
        const tmpVector2 = new THREE.Vector3();
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
        const worldBox = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(LIMIT.x, LIMIT.y, LIMIT.z));

        function shapeCode() { return world.settings.shape === 'hex' ? 'h' : 'c'; }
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
        function changed() {
            if (note && !(api.isLocked && api.isLocked(note)) && api.changed) api.changed(note);
        }
        function markRender() { needsRender = true; }

        function makeMaterials() {
            const common = { vertexColors: true, side: THREE.DoubleSide };
            if (world.settings.graphics === 'wireframe') {
                normalMaterial = new THREE.MeshLambertMaterial({ ...common, wireframe: true });
                emitterMaterial = new THREE.MeshBasicMaterial({ ...common, wireframe: true });
            } else if (world.settings.graphics === 'lit') {
                normalMaterial = new THREE.MeshLambertMaterial({ ...common, flatShading: true });
                emitterMaterial = new THREE.MeshBasicMaterial(common);
            } else {
                normalMaterial = new THREE.MeshStandardMaterial({ ...common, roughness: 0.42, metalness: 0.08, flatShading: false });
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
        function addGeometry(pair, emitter, positions, normals, colors, indices, faceInfo) {
            if (!positions.length) return null;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
            geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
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
            face.vertices.forEach((v) => {
                target.positions.push(v[0], v[1], v[2]);
                target.normals.push(face.normal[0], face.normal[1], face.normal[2]);
                target.colors.push(color.r, color.g, color.b);
            });
            for (let i = 1; i < face.vertices.length - 1; i++) {
                target.indices.push(base, base + i, base + i + 1);
                target.faceInfo.push({ cell: cell.key, neighbor: face.neighbor, normal: face.normal });
            }
        }
        function newFaceTarget() { return { positions: [], normals: [], colors: [], indices: [], faceInfo: [] }; }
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
            addGeometry(pair, false, normal.positions, normal.normals, normal.colors, normal.indices, normal.faceInfo);
            addGeometry(pair, true, emitter.positions, emitter.normals, emitter.colors, emitter.indices, emitter.faceInfo);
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
                for (let q = -80; q <= 80; q++) for (let r = -80; r <= 80; r++) {
                    const cell = makeCell(keyText('h', q, r, 0));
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
            orbit.pitch = world.settings.projection === 'axonometric' ? Math.atan(1 / Math.sqrt(2)) : 0.65;
            orbit.distance = 145;
            markRender();
        }
        function resetPlayer() {
            const saved = world.player;
            player.x = saved ? saved.x : 50;
            player.y = saved ? saved.y : 50;
            player.z = saved ? saved.z : 0;
            player.yaw = saved ? saved.yaw : 0;
            player.pitch = saved ? saved.pitch : 0;
            player.velocityZ = 0;
            player.onGround = true;
            player.crouch = false;
            if (collides(player.x, player.y, player.z)) {
                const safeGround = groundAt(player.x, player.y, LIMIT.z);
                if (!collides(player.x, player.y, safeGround)) player.z = safeGround;
            }
            playerDirty = false;
        }
        function applyProjection() {
            camera = world.settings.projection === 'axonometric' ? orthographic : perspective;
            camera.up.set(0, 0, 1);
            resize();
            markRender();
        }
        function resize() {
            if (!container) return;
            const width = Math.max(1, container.clientWidth), height = Math.max(1, container.clientHeight);
            renderer.setSize(width, height, false);
            const aspect = width / Math.max(1, height);
            perspective.aspect = aspect;
            perspective.updateProjectionMatrix();
            orthographic.aspect = aspect;
            const h = Math.max(20, orbit.distance * 0.62), w = h * aspect;
            orthographic.left = -w / 2; orthographic.right = w / 2;
            orthographic.top = h / 2; orthographic.bottom = -h / 2;
            orthographic.updateProjectionMatrix();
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
            if (world.settings.projection === 'axonometric') {
                const h = Math.max(20, orbit.distance * 0.62), w = h * (perspective.aspect || 1);
                orthographic.left = -w / 2; orthographic.right = w / 2; orthographic.top = h / 2; orthographic.bottom = -h / 2;
                orthographic.updateProjectionMatrix();
            }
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

        function setHover(cell, targetKey) {
            if (!hoverBox) {
                hoverBox = new THREE.LineSegments(
                    new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
                    new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })
                );
                scene.add(hoverBox);
            }
            const shown = cell || (targetKey && makeCell(targetKey));
            if (!shown) { hoverBox.visible = false; return; }
            const size = [shown.bounds.max[0] - shown.bounds.min[0], shown.bounds.max[1] - shown.bounds.min[1], shown.bounds.max[2] - shown.bounds.min[2]];
            hoverBox.position.set((shown.bounds.min[0] + shown.bounds.max[0]) / 2, (shown.bounds.min[1] + shown.bounds.max[1]) / 2, (shown.bounds.min[2] + shown.bounds.max[2]) / 2);
            hoverBox.scale.set(size[0] + 0.035, size[1] + 0.035, size[2] + 0.035);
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
            const boxPoint = ray.intersectBox(worldBox, new THREE.Vector3());
            if (boxPoint) {
                const key = cellKeyAtWorldShape(clamp(boxPoint.x, 0.001, LIMIT.x - 0.001), clamp(boxPoint.y, 0.001, LIMIT.y - 0.001), clamp(boxPoint.z, 0.001, LIMIT.z - 0.001), world.settings.shape);
                if (key) return { cellKey: cellMap.has(key) ? key : null, neighborKey: key, point: boxPoint, normal: [0, 0, 1], ground: true };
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
        function edit(event, remove) {
            if (!canUse()) return;
            const hit = raycast(event);
            if (!hit) return;
            if (!remove && event && event.altKey && hit.cellKey) { toggleLight(hit.cellKey); return; }
            const key = remove ? hit.cellKey : hit.neighborKey;
            if (!key || !validKey(key) || parseKey(key).shape !== shapeCode()) return;
            const before = cellMap.has(key) ? copyValue(world.cells[key]) : undefined;
            if (remove && before === undefined) return;
            if (!remove && before !== undefined) return;
            const after = remove ? undefined : normalizeValue([api.getColor ? api.getColor() : '#f5f5f5', world.settings.emit ? 1 : 0]);
            record([[key, before, after]]);
            const old = remove ? removeCell(key) : setCell(key, after);
            rebuildAround(key, old);
            changed();
            syncControls();
            updateHover(event);
        }
        function toggleLight(key) {
            const cell = activeCell(key);
            if (!cell || !canUse()) return;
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

        function nearbyCells(x, y, z, radius) {
            const out = [];
            const cx = Math.floor(x / CHUNK), cy = Math.floor(y / CHUNK), cz = Math.floor(z / CHUNK);
            const reach = Math.ceil(radius / CHUNK) + 1;
            for (let i = cx - reach; i <= cx + reach; i++) for (let j = cy - reach; j <= cy + reach; j++) for (let k = cz - reach; k <= cz + reach; k++) {
                const list = chunkCells.get(`${i},${j},${k}`);
                if (list) list.forEach((cell) => out.push(cell));
            }
            return out;
        }
        function collides(x, y, z) {
            const size = world.settings.characterSize;
            const height = size * (player.crouch ? 0.62 : 1);
            const radius = 0.26 * size / 1.8;
            if (x - radius < 0 || y - radius < 0 || x + radius > LIMIT.x || y + radius > LIMIT.y || z < 0 || z + height > LIMIT.z + 4) return true;
            return nearbyCells(x, y, z + height / 2, radius + 1).some((cell) => {
                const b = cell.bounds;
                return x + radius > b.min[0] && x - radius < b.max[0] && y + radius > b.min[1] && y - radius < b.max[1] && z + height > b.min[2] + 0.001 && z < b.max[2] - 0.001;
            });
        }
        function groundAt(x, y, z) {
            let ground = 0;
            nearbyCells(x, y, z, 1.5).forEach((cell) => {
                const b = cell.bounds;
                if (x < b.min[0] || x > b.max[0] || y < b.min[1] || y > b.max[1]) return;
                if (b.max[2] <= z + 0.35 && b.max[2] > ground) ground = b.max[2];
            });
            return ground;
        }
        function movePlayer(dt) {
            if (cameraMode === 'orbit') return false;
            const size = world.settings.characterSize;
            const flight = cameraMode === 'flight';
            const speed = (flight ? 10 : (player.crouch ? 2.4 : 4.8)) * Math.max(0.75, size / 1.8);
            const forward = (keys.KeyW ? 1 : 0) - (keys.KeyS ? 1 : 0);
            const side = (keys.KeyD ? 1 : 0) - (keys.KeyA ? 1 : 0);
            let moved = false;
            if (forward || side) {
                const length = Math.hypot(forward, side) || 1;
                const f = forward / length, s = side / length;
                const dx = (Math.cos(player.yaw) * f + Math.sin(player.yaw) * s) * speed * dt;
                const dy = (Math.sin(player.yaw) * f - Math.cos(player.yaw) * s) * speed * dt;
                const attempt = (nx, ny) => {
                    if (flight) { player.x = clamp(nx, 0, LIMIT.x); player.y = clamp(ny, 0, LIMIT.y); moved = true; return; }
                    if (!collides(nx, ny, player.z)) { player.x = nx; player.y = ny; moved = true; return; }
                    const step = groundAt(nx, ny, player.z + 0.45);
                    if (step > player.z && step - player.z <= 0.45 && !collides(nx, ny, step)) { player.x = nx; player.y = ny; player.z = step; moved = true; }
                };
                attempt(player.x + dx, player.y);
                attempt(player.x, player.y + dy);
            }
            if (flight) {
                const vertical = (keys.Space ? 1 : 0) - (keys.ControlLeft || keys.ControlRight ? 1 : 0);
                if (vertical) { player.z = clamp(player.z + vertical * speed * dt, 0, LIMIT.z + 4); moved = true; }
                player.velocityZ = 0;
            } else {
                player.crouch = !!(keys.ControlLeft || keys.ControlRight);
                if (keys.Space && player.onGround) { player.velocityZ = 7.2 * Math.max(0.8, size / 1.8); player.onGround = false; keys.Space = false; moved = true; }
                player.velocityZ -= 18 * dt;
                const nextZ = player.z + player.velocityZ * dt;
                const ground = groundAt(player.x, player.y, player.z);
                if (nextZ <= ground && player.velocityZ <= 0) { player.z = ground; player.velocityZ = 0; player.onGround = true; }
                else { player.z = nextZ; player.onGround = false; }
                if (collides(player.x, player.y, player.z)) { player.z = ground; player.velocityZ = 0; player.onGround = true; }
                moved = true;
            }
            if (moved) { playerDirty = true; markRender(); }
            return moved;
        }

        function syncControls() {
            const setValue = (id, value) => { const el = $(id); if (el) el.value = value; };
            setValue('grid3dGraphics', world.settings.graphics);
            setValue('grid3dProjection', world.settings.projection);
            setValue('grid3dShape', world.settings.shape);
            setValue('grid3dCharacterSize', String(world.settings.characterSize));
            const emit = $('grid3dEmit');
            if (emit) { emit.classList.toggle('active', world.settings.emit); emit.setAttribute('aria-pressed', String(world.settings.emit)); }
            const move = $('grid3dMoveMode');
            if (move) { move.textContent = world.settings.moveMode === 'walk' ? 'Walk mode' : 'Flight mode'; move.classList.toggle('active', cameraMode !== 'orbit'); }
            const orbitButton = $('grid3dOrbit');
            if (orbitButton) orbitButton.classList.toggle('active', cameraMode === 'orbit');
            syncColor();
            updateStatus(true);
        }
        function syncColor() {
            const swatch = $('grid3dColorSwatch');
            if (swatch) swatch.style.background = api.getColor ? api.getColor() : '#f5f5f5';
        }
        function updateStatus(force) {
            const now = Date.now();
            if (!force && now - lastStatus < 250) return;
            lastStatus = now;
            const emitters = emitterCells.size;
            const mode = cameraMode === 'orbit' ? 'Orbit' : cameraMode === 'walk' ? 'Walk' : 'Flight';
            const position = cameraMode === 'orbit' ? '' : ` · ${player.x.toFixed(1)}, ${player.y.toFixed(1)}, ${player.z.toFixed(1)} m`;
            setStatus(`${cellMap.size.toLocaleString()} blocks · ${emitters} emitting · ${Math.min(emitters, MAX_LIGHTS)} coloured lights · ${mode}${position}`);
        }
        function setCameraMode(mode) {
            if (mode === 'orbit') {
                cameraMode = 'orbit';
                if (document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
            } else {
                cameraMode = mode === 'flight' ? 'flight' : 'walk';
                world.settings.moveMode = cameraMode;
                player.crouch = false;
                player.velocityZ = 0;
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

        function frame(time) {
            if (!active) return;
            raf = requestAnimationFrame(frame);
            const dt = Math.min(0.05, Math.max(0, (time - (lastFrame || time)) / 1000));
            lastFrame = time;
            if (!canRender()) return;
            const moved = movePlayer(dt);
            if (needsRender || moved || lightsDirty) {
                updateCamera();
                updateLights();
                renderer.render(scene, camera);
                needsRender = false;
                updateStatus(false);
            }
        }
        function activate(nextNote) {
            if (!nextNote || (api.isLocked && api.isLocked(nextNote))) {
                if (active) deactivate();
                setStatus('Unlock this note to use the 3D Grid.');
                return;
            }
            if (active && note === nextNote && note.grid3d === world) { resize(); syncControls(); markRender(); return; }
            if (active) flush();
            note = nextNote;
            world = normalizeWorld(note.grid3d);
            note.grid3d = world;
            active = true;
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
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(frame);
            markRender();
        }
        function deactivate() {
            if (!active) return;
            flush();
            active = false;
            cancelAnimationFrame(raf);
            raf = 0;
            Object.keys(keys).forEach((key) => { keys[key] = false; });
            if (document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
            if (hoverBox) hoverBox.visible = false;
            note = null;
            world = null;
        }
        function flush() {
            if (!note || !world) return;
            world.player = { x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch };
            if (playerDirty) { playerDirty = false; changed(); }
        }

        function typing(target) {
            return target && target.closest && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]');
        }
        function keyDown(event) {
            if (!canUse() || typing(event.target) || document.querySelector('.modal.active')) return;
            const key = event.key.toLowerCase();
            const mod = event.ctrlKey || event.metaKey;
            if (mod && (key === 'z' || key === 'y')) {
                event.preventDefault(); event.stopPropagation();
                if (key === 'y' || event.shiftKey) redo(); else undo();
                return;
            }
            if (event.code === 'KeyE' && !event.repeat) { event.preventDefault(); event.stopPropagation(); toggleTargetLight(); return; }
            if (event.code === 'Escape') {
                if (document.pointerLockElement === canvas && document.exitPointerLock) document.exitPointerLock();
                Object.keys(keys).forEach((k) => { keys[k] = false; });
                return;
            }
            if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ControlLeft', 'ControlRight'].includes(event.code)) {
                event.preventDefault(); event.stopPropagation();
                keys[event.code] = true;
                markRender();
            }
        }
        function keyUp(event) {
            if (!active) return;
            if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ControlLeft', 'ControlRight'].includes(event.code)) {
                keys[event.code] = false;
                if (canUse() && !typing(event.target)) { event.preventDefault(); event.stopPropagation(); }
            }
        }
        function clearKeys() { Object.keys(keys).forEach((key) => { keys[key] = false; }); }
        function pointerDown(event) {
            if (!canUse() || typing(event.target) || document.querySelector('.modal.active')) return;
            canvas.focus();
            lastPointer = event;
            if (cameraMode !== 'orbit' && event.button === 0 && document.pointerLockElement !== canvas && canvas.requestPointerLock) {
                try { canvas.requestPointerLock(); } catch (_) { /* drag-to-look remains available */ }
            }
            if (event.button === 1 || (event.button === 0 && event.shiftKey)) {
                drag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, pan: event.shiftKey };
                press = null;
            } else if (event.button === 0 || event.button === 2) {
                press = { id: event.pointerId, button: event.button, x: event.clientX, y: event.clientY, moved: false };
                drag = null;
            } else return;
            try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
            event.preventDefault();
            event.stopPropagation();
        }
        function pointerMove(event) {
            if (!canUse()) return;
            lastPointer = event;
            const current = drag || press;
            if (current && current.id === event.pointerId) {
                const dx = event.clientX - current.lastX, dy = event.clientY - current.lastY;
                if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 4) current.moved = true;
                if (current.moved) {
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
                    } else if (document.pointerLockElement !== canvas) {
                        player.yaw -= dx * 0.004;
                        player.pitch = clamp(player.pitch - dy * 0.004, -1.45, 1.45);
                        playerDirty = true;
                    }
                    markRender();
                }
                current.lastX = event.clientX; current.lastY = event.clientY;
                event.preventDefault(); event.stopPropagation();
                return;
            }
            updateHover(event);
        }
        function pointerUp(event) {
            const current = drag || press;
            if (current && current.id === event.pointerId) {
                if (press && current === press && !press.moved && (press.button === 0 || press.button === 2)) edit(event, press.button === 2);
                press = null; drag = null;
                try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* optional */ }
                event.preventDefault(); event.stopPropagation();
            }
        }
        function wheel(event) {
            if (!canUse()) return;
            event.preventDefault(); event.stopPropagation();
            if (cameraMode === 'orbit') orbit.distance = clamp(orbit.distance * Math.exp(event.deltaY * 0.001), 8, 360);
            else if (camera === perspective) { perspective.fov = clamp(perspective.fov + event.deltaY * 0.02, 35, 85); perspective.updateProjectionMatrix(); }
            markRender();
        }
        function mouseLook(event) {
            if (document.pointerLockElement !== canvas || !canUse() || cameraMode === 'orbit') return;
            player.yaw -= (event.movementX || 0) * 0.0035;
            player.pitch = clamp(player.pitch - (event.movementY || 0) * 0.0035, -1.45, 1.45);
            playerDirty = true;
            markRender();
        }

        canvas.addEventListener('pointerdown', pointerDown);
        canvas.addEventListener('pointermove', pointerMove);
        canvas.addEventListener('pointerup', pointerUp);
        canvas.addEventListener('pointercancel', pointerUp);
        canvas.addEventListener('wheel', wheel, { passive: false });
        canvas.addEventListener('contextmenu', (event) => { if (active) event.preventDefault(); });
        document.addEventListener('keydown', keyDown, true);
        document.addEventListener('keyup', keyUp, true);
        document.addEventListener('mousemove', mouseLook);
        document.addEventListener('pointerlockchange', () => { clearKeys(); updateStatus(true); });
        root.addEventListener('blur', clearKeys);
        root.addEventListener('resize', () => { if (active) resize(); });
        if (root.ResizeObserver) new root.ResizeObserver(() => { if (active) resize(); }).observe(container);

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
            if (!canUse()) return;
            world.settings.projection = event.target.value;
            applyProjection(); resetOrbit(); changed(); syncControls();
        });
        bind('grid3dShape', 'change', (event) => {
            if (!canUse()) return;
            world.settings.shape = event.target.value === 'hex' ? 'hex' : 'cubic';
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
        bind('grid3dClear', 'click', clearWorld);
        bind('grid3dDownload', 'click', downloadPNG);

        makeMaterials();
        return {
            activate, deactivate, flush, resize, undo, redo, syncColor, downloadPNG,
            resetHistory() { history = []; redoStack = []; },
            get active() { return active; }
        };
    }

    const exported = { create, normalizeWorld, normalizeKey, makeCell, cellKeyAtWorldShape, hexCoordsAt, LIMIT };
    root.RemminGrid3D = exported;
    if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof window !== 'undefined' ? window : globalThis);
