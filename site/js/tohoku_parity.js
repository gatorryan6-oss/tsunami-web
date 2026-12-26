// Tohoku parity — the browser's Sendai Plain flood against the desktop
// reference baked beside its ingredients (data/tohoku/<ground>/ref_*).
//
// The loop below is the desktop's run_flood() loop, line for line: the
// same time-step rule (one stableDt() per step, shortened only to land
// exactly on a 30 s sample or an earthquake push), the same order
// (pushes, sample, step, ocean pull). The reference was made by the
// desktop solver from the very files this page downloads.
//
// Pass criteria are the port's standing ones (parity.js TOL), applied to
// the water depth at each kept minute and to the deepest-water field,
// plus the flooded-land outline.
//
// One criterion is added for this page (SERIES_TOL_M). The standing ones
// are relative to metres of water an hour into the run, and a planted
// bug in the first five minutes (the sea surface's extra movement
// skipped) slipped under them. The desktop wrote down the harbour gauge
// and three offshore probes every 30 s from the first second; those
// records must agree too. Correct code agrees within 1.3 mm on the
// machine this was written on; the planted bug was 14 to 22 mm off.

import { createContext, fetchText } from "./gl.js";
import { TOL } from "./parity.js";
import { getHazardFields } from "./hazard.js";
import { loadManifest, loadShared, loadGround, loadArray } from "./tohoku_data.js";
import { TohokuRun } from "./tohoku_run.js";

export async function loadTohokuShaders(base = "shaders/") {
    const names = { vert: "fullscreen.vert", step: "swe_hll_step.frag",
                    splat: "swe_hll_splat.frag", acc: "swe_max_acc.frag",
                    edgeFeed: "edge_feed.frag" };
    const out = {};
    await Promise.all(Object.entries(names).map(async ([key, file]) => {
        out[key] = await fetchText(base + file);
    }));
    return out;
}

/** Compare two depth fields the way parity.js does. `test` and `ref` are
 *  plain n*n arrays of depth (m). */
function compareDepth(test, ref) {
    let scale = 1e-9;
    for (let i = 0; i < ref.length; i++) {
        if (Math.abs(ref[i]) > scale) scale = Math.abs(ref[i]);
    }
    let linf = 0, sum2 = 0, wet = 0, worst = -1;
    for (let i = 0; i < ref.length; i++) {
        const t = test[i], r = ref[i];
        const d = Math.abs(t - r);
        if (!(t < TOL.absFloorM && r < TOL.absFloorM) && d > linf) {
            linf = d; worst = i;
        }
        if (r > TOL.wetM || t > TOL.wetM) { sum2 += d * d; wet += 1; }
    }
    return { relLinf: linf / scale, relL2Wet: wet ? Math.sqrt(sum2 / wet) / scale : 0,
             absLinf: linf, worstCell: worst, scale };
}

export const SERIES_TOL_M = 5e-3;

const yieldToBrowser = () => new Promise(r => setTimeout(r, 0));

export async function runGroundParity(gl, shaders, manifest, shared, id, onProgress) {
    const ground = await loadGround(manifest, id);
    const run = new TohokuRun(gl, shaders, manifest, shared, ground);
    const n = run.n, n2 = n * n;
    const info = ground.info;
    const sampleS = manifest.run.sample_s, endS = manifest.run.duration_s;
    const snapshots = [];
    const series = { times: [], flooded: [], port: [] };
    // The probes that stand in the sea (distance from shore < 0): wet all
    // run long, so their records compare cleanly.
    const seaProbes = [];
    info.series.probe_km.forEach((km, p) => {
        if (km < 0) {
            const [j, i] = info.series.probe_cell[p];
            seaProbes.push({ p, cell: j * n + i, levels: [] });
        }
    });
    try {
        const want = info.reference_minutes.map(m => m * 60.0);
        let nextSample = 0.0, sinceYield = 0;
        for (;;) {
            const now = run.timeS;
            run.applyDuePushes();
            if (now + 1e-6 >= nextSample) {
                const state = run.solver.readState();
                for (let i = 0; i < n2; i++) {
                    if (!Number.isFinite(state[i * 4])) {
                        throw new Error(`the water depth stopped being a ` +
                            `number ${now.toFixed(0)} s into ${id}`);
                    }
                }
                series.times.push(now);
                series.flooded.push(run.floodedKm2(state));
                series.port.push(run.portLevel(state));
                for (const probe of seaProbes) {
                    const h = state[probe.cell * 4];
                    probe.levels.push(h > run.wetM
                        ? run.solver.b[probe.cell] + h : NaN);
                }
                if (want.length && now + 1e-6 >= want[0]) {
                    const minute = Math.round(want.shift() / 60.0);
                    const test = new Float32Array(n2);
                    for (let i = 0; i < n2; i++) {
                        const h = state[i * 4];
                        test[i] = h > run.wetM ? h : 0.0;
                    }
                    const ref = await loadArray(manifest,
                        `${id}/ref_depth_${String(minute).padStart(3, "0")}.f32.gz`);
                    const m = compareDepth(test, ref.data);
                    snapshots.push({ minute, tActual: now, ...m,
                        pass: m.relLinf <= TOL.relLinf && m.relL2Wet <= TOL.relL2Wet });
                    onProgress(`${id}: minute ${minute} — L∞ ` +
                        `${m.relLinf.toExponential(2)}, L2 ${m.relL2Wet.toExponential(2)}`);
                }
                nextSample += sampleS;
                if (now + 1e-6 >= endS) break;
            }
            let dt = run.solver.stableDt();
            const gap = Math.min(nextSample, run.nextPushTime()) - now;
            if (gap > 1e-6 && gap < dt) dt = gap;
            run.step(dt);
            if (++sinceYield >= 300) {
                sinceYield = 0;
                onProgress(`${id}: ${(run.timeS / 60).toFixed(1)} of ` +
                           `${(endS / 60).toFixed(0)} minutes`);
                await yieldToBrowser();
            }
        }

        // Deepest water and the flooded outline, through THE accessor.
        const fields = getHazardFields(run.solver);
        const refMax = (await loadArray(manifest, `${id}/ref_max_depth.f32.gz`)).data;
        const maxDepth = compareDepth(fields.depth, refMax);
        let xor = 0, or = 0, flooded = 0, refFlooded = 0;
        for (let i = 0; i < n2; i++) {
            const a = !run.sea[i] && fields.depth[i] > run.floodedM;
            const b = !run.sea[i] && refMax[i] > run.floodedM;
            if (a) flooded += 1;
            if (b) refFlooded += 1;
            if (a !== b) xor += 1;
            if (a || b) or += 1;
        }
        const cellKm2 = run.dx * run.dx / 1e6;
        const extent = { jaccard: xor / Math.max(or, 1), mismatch: xor,
                         floodedKm2: flooded * cellKm2,
                         refFloodedKm2: refFlooded * cellKm2,
                         pass: xor / Math.max(or, 1) <= TOL.jaccard };

        // The two time series the desktop wrote down every 30 s.
        const ref = info.series;
        if (ref.times_s.length !== series.times.length) {
            throw new Error(`${id}: the browser took ${series.times.length} ` +
                `samples, the desktop ${ref.times_s.length}`);
        }
        let floodGap = 0, portGap = 0, timeGap = 0;
        for (let k = 0; k < series.times.length; k++) {
            timeGap = Math.max(timeGap, Math.abs(series.times[k] - ref.times_s[k]));
            floodGap = Math.max(floodGap, Math.abs(series.flooded[k] - ref.flooded_km2[k]));
            if (ref.port_m[k] !== null) {
                portGap = Math.max(portGap, Math.abs(series.port[k] - ref.port_m[k]));
            }
        }
        let probeGap = 0;
        for (const probe of seaProbes) {
            const want = ref.probe_level_m[probe.p];
            for (let k = 0; k < want.length; k++) {
                // A probe dry on one side only counts as a full miss.
                const a = probe.levels[k], b = want[k];
                const gap = (Number.isNaN(a) || b === null)
                    ? ((Number.isNaN(a) && b === null) ? 0 : Infinity)
                    : Math.abs(a - b);
                probeGap = Math.max(probeGap, gap);
            }
        }
        const seriesPass = timeGap <= 1e-6 && portGap <= SERIES_TOL_M
            && probeGap <= SERIES_TOL_M && seaProbes.length > 0
            && info.port_cell !== null;
        const maxPass = maxDepth.relLinf <= TOL.relLinf
            && maxDepth.relL2Wet <= TOL.relL2Wet;
        // The 2011 survey marks: the browser must reach exactly the
        // marks the desktop reference reached (the page's rule: deepest
        // water on land beyond the flooded threshold, in the mark's cell).
        const cells = manifest.survey.cell;
        const markRef = info.survey_reference.model_m;
        let reached = 0, wrong = 0;
        for (let k = 0; k < cells.length; k++) {
            const c = cells[k][0] * n + cells[k][1];
            const here = !run.sea[c] && fields.depth[c] > run.floodedM;
            if (here) reached += 1;
            if (here !== (markRef[k] !== null)) wrong += 1;
        }
        const marks = { total: cells.length, reached,
                        refReached: info.survey_reference.reached, wrong,
                        pass: wrong === 0 && cells.length > 0
                            && reached === info.survey_reference.reached };
        return {
            id, snapshots, maxDepth: { ...maxDepth, pass: maxPass }, extent,
            series: { floodGapKm2: floodGap, portGapM: portGap, timeGapS: timeGap,
                      probeGapM: probeGap, probes: seaProbes.length,
                      pass: seriesPass,
                      peakFloodedKm2: Math.max(...series.flooded),
                      refPeakFloodedKm2: Math.max(...ref.flooded_km2) },
            marks,
            feedUploads: run.feeder.uploads,
            pass: snapshots.every(s => s.pass) && maxPass && extent.pass
                && seriesPass && marks.pass,
        };
    } finally {
        run.release();
    }
}

export async function runTohokuParity(canvas, onProgress, onGroundDone) {
    const { gl } = createContext(canvas);
    onProgress("downloading the Tohoku package…");
    const [shaders, manifest] = await Promise.all([
        loadTohokuShaders(), loadManifest()]);
    const shared = await loadShared(manifest);
    const results = [];
    for (const id of Object.keys(manifest.grounds)) {
        const started = performance.now();
        const r = await runGroundParity(gl, shaders, manifest, shared, id, onProgress);
        r.wallS = (performance.now() - started) / 1000;
        results.push(r);
        if (onGroundDone) onGroundDone(r);
    }
    return { results, pass: results.every(r => r.pass), manifest };
}
