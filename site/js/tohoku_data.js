// Loading the Tohoku 2011 package (data/tohoku/) — the ingredients the
// desktop baked for the Sendai Plain flood (desktop tool:
// tsunami_sim/tools/web_tohoku.py). The browser ports no terrain reader,
// no fault model and no ocean run: it gets finished arrays.
//
// Every file is gzip of raw little-endian numbers. manifest.json lists
// each file's type, shape, byte count and SHA-256; a file that does not
// match is refused (a truncated download must never run as a flood).

const TYPES = {
    float32: Float32Array, uint8: Uint8Array, uint16: Uint16Array,
    uint32: Uint32Array, int16: Int16Array, int8: Int8Array,
};

export const TOHOKU_BASE = "data/tohoku/";
export const SUPPORTED_FORMAT = 1;

export async function loadManifest(base = TOHOKU_BASE) {
    const resp = await fetch(base + "manifest.json");
    if (!resp.ok) {
        throw new Error(`Failed to fetch ${base}manifest.json: ` +
                        `HTTP ${resp.status}`);
    }
    const manifest = await resp.json();
    if (manifest.format !== SUPPORTED_FORMAT) {
        throw new Error(`The Tohoku package is format ${manifest.format}; ` +
                        `this page reads format ${SUPPORTED_FORMAT}.`);
    }
    return manifest;
}

async function gunzip(buffer) {
    const bytes = new Uint8Array(buffer);
    // Some servers unpack .gz files themselves; then the bytes that
    // arrive are already the raw numbers.
    if (!(bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
        return buffer;
    }
    if (typeof DecompressionStream === "undefined") {
        throw new Error("This browser cannot unpack the Tohoku data files " +
                        "(no DecompressionStream). A current Chrome, Edge, " +
                        "Firefox or Safari can.");
    }
    const stream = new Blob([buffer]).stream()
        .pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).arrayBuffer();
}

function hex(buffer) {
    return Array.from(new Uint8Array(buffer),
                      b => b.toString(16).padStart(2, "0")).join("");
}

/** One array of the package, checked against the manifest. */
export async function loadArray(manifest, name, base = TOHOKU_BASE) {
    const entry = manifest.files[name];
    if (!entry) throw new Error(`The Tohoku manifest lists no file ${name}`);
    const Type = TYPES[entry.type];
    if (!Type) throw new Error(`${name}: unknown number type ${entry.type}`);
    if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
        throw new Error("This device stores numbers big-end first; the " +
                        "Tohoku data files cannot be read on it.");
    }
    const resp = await fetch(base + name);
    if (!resp.ok) {
        throw new Error(`Failed to fetch ${base}${name}: HTTP ${resp.status}`);
    }
    const raw = await gunzip(await resp.arrayBuffer());
    if (raw.byteLength !== entry.bytes) {
        throw new Error(`${name}: got ${raw.byteLength} bytes, the manifest ` +
                        `says ${entry.bytes} — corrupt or truncated download`);
    }
    // SHA-256 needs a secure page (https or localhost). On a plain-http
    // LAN address it is unavailable; the byte count above still stands.
    if (globalThis.crypto && crypto.subtle) {
        const digest = hex(await crypto.subtle.digest("SHA-256", raw));
        if (digest !== entry.sha256) {
            throw new Error(`${name}: contents do not match the manifest's ` +
                            `SHA-256 — the file is not the one that was baked`);
        }
    }
    const data = new Type(raw);
    const count = entry.shape.reduce((a, b) => a * b, 1);
    if (data.length !== count) {
        throw new Error(`${name}: ${data.length} numbers, shape ` +
                        `${entry.shape.join("x")} needs ${count}`);
    }
    return { data, shape: entry.shape };
}

/** Smooth a field stored at every `stride`-th point back onto the full
 *  grid. The same sum, in the same order, as the desktop's
 *  tohoku_web.upsample (double arithmetic, rounded to float at the end). */
export function upsample(coarse, m, stride) {
    const n = (m - 1) * stride + 1;
    const out = new Float32Array(n * n);
    const k0 = new Int32Array(n), t = new Float64Array(n);
    for (let k = 0; k < n; k++) {
        k0[k] = Math.min(Math.floor(k / stride), m - 2);
        t[k] = (k - k0[k] * stride) / stride;
    }
    for (let j = 0; j < n; j++) {
        const j0 = k0[j], tj = t[j];
        for (let i = 0; i < n; i++) {
            const i0 = k0[i], ti = t[i];
            const south = coarse[j0 * m + i0] * (1.0 - ti)
                        + coarse[j0 * m + i0 + 1] * ti;
            const north = coarse[(j0 + 1) * m + i0] * (1.0 - ti)
                        + coarse[(j0 + 1) * m + i0 + 1] * ti;
            out[j * n + i] = south * (1.0 - tj) + north * tj;
        }
    }
    return out;
}

/** Everything both grounds share: the earthquake's movement, the feeding
 *  strip's lookup tables and the ocean record. */
export async function loadShared(manifest, base = TOHOKU_BASE) {
    const names = ["movement_up.f32", "movement_extra.i16",
                   "strip_cell.u32", "strip_weight.f32", "strip_corner.u16",
                   "strip_ti.f32", "strip_tj.f32", "strip_cos.f32",
                   "strip_sin.f32", "ocean_level.f32", "ocean_east.f32",
                   "ocean_north.f32"];
    const got = await Promise.all(
        names.map(name => loadArray(manifest, name + ".gz", base)));
    const by = {};
    names.forEach((name, k) => { by[name] = got[k].data; });
    const cells = manifest.ocean_record.strip_cells;
    for (const name of ["strip_cell.u32", "strip_weight.f32", "strip_ti.f32",
                        "strip_tj.f32", "strip_cos.f32", "strip_sin.f32"]) {
        if (by[name].length !== cells) {
            throw new Error(`${name} has ${by[name].length} entries, the ` +
                            `manifest says the strip has ${cells} cells`);
        }
    }
    return {
        up: by["movement_up.f32"],
        extraSteps: by["movement_extra.i16"],
        strip: {
            cell: by["strip_cell.u32"], weight: by["strip_weight.f32"],
            corner: by["strip_corner.u16"],
            ti: by["strip_ti.f32"], tj: by["strip_tj.f32"],
            cos: by["strip_cos.f32"], sin: by["strip_sin.f32"],
        },
        ocean: {
            level: by["ocean_level.f32"], east: by["ocean_east.f32"],
            north: by["ocean_north.f32"],
            cells: manifest.ocean_record.cells,
            samples: manifest.ocean_record.samples,
            t0: manifest.ocean_record.t0_s,
            step: manifest.ocean_record.step_s,
        },
    };
}

/** One ground: where it starts and where the sea stands on it. */
export async function loadGround(manifest, id, base = TOHOKU_BASE) {
    if (!manifest.grounds[id]) {
        throw new Error(`The Tohoku package has no ground called ${id}`);
    }
    const [bed, sea] = await Promise.all([
        loadArray(manifest, `${id}/bed_start.f32.gz`, base),
        loadArray(manifest, `${id}/sea.u8.gz`, base),
    ]);
    return { id, bedStart: bed.data, sea: sea.data,
             info: manifest.grounds[id] };
}

/** The film of the ocean crossing: fetched only when the visitor opens
 *  the ocean view. `level` is [frames, n, n] whole steps of step_m, rows
 *  south first; `bed` is the ocean map's ground in whole metres. */
export async function loadFilm(manifest, base = TOHOKU_BASE) {
    const info = manifest.film;
    if (!info) throw new Error("The Tohoku package has no ocean film.");
    const [level, bed] = await Promise.all([
        loadArray(manifest, "film/level.i8.gz", base),
        loadArray(manifest, "film/bed.i16.gz", base),
    ]);
    const want = info.frames * info.n * info.n;
    if (level.data.length !== want) {
        throw new Error(`The ocean film holds ${level.data.length} numbers; ` +
                        `${info.frames} frames of ${info.n} x ${info.n} ` +
                        `need ${want}.`);
    }
    if (bed.data.length !== info.bed_n * info.bed_n) {
        throw new Error("The ocean film's land map is the wrong size.");
    }
    return { info, level: level.data, bed: bed.data };
}
