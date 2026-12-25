// Feeding the close-up from the ocean run (one-way nesting) — the JS
// mirror of the desktop's core/nesting.py EdgeFeed.
//
// The close-up's sea edges are walls to the solver. In a strip along
// them the water is pulled, after every step, toward what the desktop's
// ocean run recorded at that place and moment: at the very edge the
// close-up IS the ocean run, a few kilometres in it is left to itself.
// The wave the ocean run computed therefore walks in.
//
// This is an add-on pass beside the solver: solver.js and the physics
// shaders are not changed by it, and outside the strip the pass copies
// every cell through untouched.
//
//     const feeder = new EdgeFeed(solver, shaders, strip, ocean);
//     solver.step(dt); feeder.apply();        // every step

import { compileProgram } from "./gl.js";

export class EdgeFeed {
    /**
     * @param solver   GPUNonlinearSWESolver
     * @param shaders  {vert, edgeFeed} GLSL ES sources
     * @param strip    {cell, weight, corner, ti, tj, cos, sin}
     * @param ocean    {level, east, north, cells, samples, t0, step}
     */
    constructor(solver, shaders, strip, ocean) {
        const gl = solver.gl;
        const n = solver.n;
        this.solver = solver;
        this.strip = strip;
        this.ocean = ocean;
        this.n = n;
        if (strip.cell.length === 0) {
            throw new Error("the feeding strip is empty: no cell would be " +
                            "fed and the close-up would see no wave at all");
        }
        if (strip.corner.length !== strip.cell.length * 4) {
            throw new Error("the strip's corner table does not have four " +
                            "ocean cells per strip cell");
        }
        const want = ocean.cells * ocean.samples;
        for (const key of ["level", "east", "north"]) {
            if (ocean[key].length !== want) {
                throw new Error(`the ocean record's ${key} holds ` +
                                `${ocean[key].length} numbers, expected ${want}`);
            }
        }

        const weight = new Float32Array(n * n);
        for (let c = 0; c < strip.cell.length; c++) {
            const w = strip.weight[c];
            if (!(w > 0.0 && w <= 1.0)) {
                throw new Error("feed weights must lie between 0 and 1");
            }
            weight[strip.cell[c]] = w;
        }
        this._weightTex = solver._makeTexture1(weight, gl.NEAREST);
        this._buf = [new Float32Array(n * n * 4), new Float32Array(n * n * 4)];
        this._tex = [solver._makeTexture4(this._buf[0], gl.NEAREST),
                     solver._makeTexture4(this._buf[1], gl.NEAREST)];
        this._held = [null, null];      // which sample each texture holds
        this.uploads = 0;

        this._prog = compileProgram(gl, shaders.vert, shaders.edgeFeed,
                                    "edge_feed");
        const loc = (name) => gl.getUniformLocation(this._prog, name);
        gl.useProgram(this._prog);
        gl.uniform1i(loc("u_state"), 0);
        gl.uniform1i(loc("u_bed"), 1);
        gl.uniform1i(loc("u_a"), 2);
        gl.uniform1i(loc("u_b"), 3);
        gl.uniform1i(loc("u_weight"), 4);
        this._uMix = loc("u_mix");
    }

    /** The two samples either side of time t and how far between them t
     *  lies (0 = at the first, 1 = at the second). */
    bracket(t) {
        const { t0, step, samples } = this.ocean;
        const last = t0 + (samples - 1) * step;
        if (t < t0 - 1e-6 || t > last + 1e-6) {
            throw new Error(`the ocean record runs from ${t0} to ${last} s; ` +
                            `it has nothing for ${t.toFixed(1)} s`);
        }
        let k = Math.floor((t - t0) / step);
        k = Math.min(Math.max(k, 0), samples - 2);
        const f = Math.min(Math.max((t - (t0 + k * step)) / step, 0.0), 1.0);
        return [k, f];
    }

    /** Sample k of the ocean record on this grid, written into `out`
     *  (n*n*4: level, east speed, north speed, 0), zero outside the strip. */
    target(k, out) {
        const { cell, corner, ti, tj, cos, sin } = this.strip;
        const { level, east, north, cells } = this.ocean;
        const base = k * cells;
        const spread = (v, c) => {
            const a = ti[c], b = tj[c];
            const south = v[base + corner[c * 4]] * (1 - a)
                        + v[base + corner[c * 4 + 1]] * a;
            const northSide = v[base + corner[c * 4 + 2]] * (1 - a)
                            + v[base + corner[c * 4 + 3]] * a;
            return south * (1 - b) + northSide * b;
        };
        for (let c = 0; c < cell.length; c++) {
            const e = spread(east, c), nn = spread(north, c);
            const o = cell[c] * 4;
            out[o] = spread(level, c);
            out[o + 1] = cos[c] * e - sin[c] * nn;
            out[o + 2] = sin[c] * e + cos[c] * nn;
        }
        return out;
    }

    _hold(k) {
        const at = this._held.indexOf(k);
        if (at !== -1) return at;
        let slot;
        if (this._held[0] === null) slot = 0;
        else if (this._held[1] === null) slot = 1;
        else slot = Math.abs(this._held[1] - k) > Math.abs(this._held[0] - k)
            ? 1 : 0;
        this.target(k, this._buf[slot]);
        this.solver._uploadTexture4(this._tex[slot], this._buf[slot]);
        this._held[slot] = k;
        this.uploads += 1;
        return slot;
    }

    /** Pull the strip toward the ocean record at the solver's clock. */
    apply() {
        const s = this.solver;
        const gl = s.gl;
        const [k, f] = this.bracket(s.timeS);
        const slotA = this._hold(k);
        const slotB = this._hold(k + 1);
        if (slotA === slotB) {
            throw new Error("feed textures collided (internal error)");
        }
        gl.disable(gl.BLEND);
        gl.viewport(0, 0, this.n, this.n);
        gl.useProgram(this._prog);
        gl.uniform1f(this._uMix, f);
        const dst = (s._cur + 1) % 3;
        gl.bindFramebuffer(gl.FRAMEBUFFER, s._fbos[dst]);
        s._bindTex(0, s._state[s._cur]);
        s._bindTex(1, s.bedTexture);
        s._bindTex(2, this._tex[slotA]);
        s._bindTex(3, this._tex[slotB]);
        s._bindTex(4, this._weightTex);
        s._drawQuad();
        s._cur = dst;
    }

    release() {
        const gl = this.solver.gl;
        for (const tex of [...this._tex, this._weightTex]) gl.deleteTexture(tex);
        gl.deleteProgram(this._prog);
    }
}
