// The 2011 Tohoku wave flooding the Sendai Plain — the browser's run of
// the desktop's core/sendai_flood.py run_flood(), on the ingredients the
// desktop baked (see tohoku_data.js).
//
// Recipe (order matters; it is the desktop's):
//   1. the solver starts on the ground as it was BEFORE the earthquake,
//      walled on all four sides, with water only where the sea stands
//   2. during the first 285 s the earthquake moves the ground in 57
//      pushes: the seabed and its water column move together, then the
//      sea surface gets its small extra movement
//   3. after every step the feeding strip is pulled toward the ocean
//      record, which is how the wave arrives about an hour later
//
// The run ends when the ocean record does (two hours).

import { GPUNonlinearSWESolver } from "./solver.js";
import { EdgeFeed } from "./edge_feed.js";
import { upsample } from "./tohoku_data.js";

export class TohokuRun {
    /**
     * @param gl, shaders   WebGL2 context and GLSL sources (needs
     *                      shaders.edgeFeed as well as the solver's four)
     * @param manifest      data/tohoku/manifest.json
     * @param shared        loadShared() result
     * @param ground        loadGround() result
     */
    constructor(gl, shaders, manifest, shared, ground, { floatLinear = false } = {}) {
        const n = manifest.grid.n;
        if (ground.bedStart.length !== n * n || ground.sea.length !== n * n) {
            throw new Error(`ground ${ground.id} is not ${n} x ${n}`);
        }
        this.manifest = manifest;
        this.shared = shared;
        this.ground = ground;
        this.n = n;
        this.dx = manifest.grid.dx_m;
        this.endS = manifest.run.duration_s;
        this.wetM = manifest.run.wet_m;
        this.floodedM = manifest.run.flooded_m;
        this.sea = ground.sea;

        this.solver = new GPUNonlinearSWESolver(
            gl, shaders, ground.bedStart, n, this.dx,
            { gravity: manifest.physics.g,
              manningN: manifest.physics.manning_n,
              openEdges: manifest.physics.open_edges, floatLinear });
        // Only water joined to the sea starts wet; low ground behind the
        // dunes starts dry even where it lies below sea level.
        this.depth0 = new Float32Array(n * n);
        for (let i = 0; i < n * n; i++) {
            this.depth0[i] = ground.sea[i]
                ? Math.max(-ground.bedStart[i], 0.0) : 0.0;
        }
        this.solver.loadState(this.depth0);
        this.solver.enableMaxTracking();
        this.feeder = new EdgeFeed(this.solver, shaders, shared.strip,
                                   shared.ocean);

        // The earthquake's pushes: (when, which slice, into how many
        // equal pieces that slice is cut).
        const mv = manifest.movement;
        this.plan = [];
        for (let k = 0; k < mv.pieces.length; k++) {
            const t0 = mv.times_s[k], t1 = mv.times_s[k + 1], p = mv.pieces[k];
            for (let piece = 0; piece < p; piece++) {
                this.plan.push({ when: t0 + (piece + 1) * (t1 - t0) / p,
                                 slice: k, pieces: p });
            }
        }
        if (this.plan.length && this.plan[this.plan.length - 1].when > this.endS) {
            throw new Error("the run is shorter than the earthquake's rupture");
        }
        this.nextPush = 0;
        this._slice = { k: -1, up: null, extra: null };
    }

    get timeS() { return this.solver.timeS; }
    get finished() { return this.solver.timeS + 1e-6 >= this.endS; }

    /** One slice's two fields at full detail, each already divided into
     *  its pieces (cached for the slice in use). */
    _sliceFields(k, pieces) {
        if (this._slice.k === k) return this._slice;
        const mv = this.manifest.movement;
        const m = mv.coarse_n, n = this.n;
        const fine = upsample(this.shared.up.subarray(k * m * m, (k + 1) * m * m),
                              m, mv.stride);
        const steps = this.shared.extraSteps.subarray(k * n * n, (k + 1) * n * n);
        const up = new Float32Array(n * n), extra = new Float32Array(n * n);
        let any = false;
        for (let i = 0; i < n * n; i++) {
            const u = Math.fround(fine[i] / pieces);
            const x = Math.fround(Math.fround(steps[i] * mv.extra_step_m) / pieces);
            up[i] = u;
            // The desktop hands the solver (seabed, surface) and takes the
            // difference again; the same two roundings are made here.
            extra[i] = Math.fround(Math.fround(u + x) - u);
            if (extra[i] !== 0.0) any = true;
        }
        this._slice = { k, up, extra: any ? extra : null };
        return this._slice;
    }

    /** Apply every push whose time has come. */
    applyDuePushes() {
        const now = this.solver.timeS;
        while (this.nextPush < this.plan.length
                && this.plan[this.nextPush].when <= now + 1e-6) {
            const push = this.plan[this.nextPush];
            const f = this._sliceFields(push.slice, push.pieces);
            this.solver.applyCoseismic(f.up);
            if (f.extra) this.solver.addSurfaceDisplacement(f.extra);
            this.nextPush += 1;
        }
    }

    /** When the next push is due (Infinity once the rupture is over). */
    nextPushTime() {
        return this.nextPush < this.plan.length
            ? this.plan[this.nextPush].when : Infinity;
    }

    /** One solver step of length dt followed by the ocean's pull. */
    step(dt) {
        this.solver.step(dt);
        this.feeder.apply();
    }

    /** Land under more than `flooded_m` of water right now (km^2), from a
     *  packed state readback. */
    floodedKm2(state) {
        let cells = 0;
        const n2 = this.n * this.n;
        for (let i = 0; i < n2; i++) {
            if (!this.sea[i] && state[i * 4] > this.floodedM) cells += 1;
        }
        return cells * this.dx * this.dx / 1e6;
    }

    /** Change in water depth at the harbour wave gauge (m), or NaN if
     *  this ground has no gauge cell. */
    portLevel(state) {
        const cell = this.ground.info.port_cell;
        if (!cell) return NaN;
        const i = cell[0] * this.n + cell[1];
        return state[i * 4] - this.depth0[i];
    }

    release() {
        this.feeder.release();
        this.solver.release();
    }
}
