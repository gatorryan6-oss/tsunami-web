// The Tohoku page: the 2011 wave flooding the Sendai Plain, live.
// Wiring only — the run itself is tohoku_run.js (the desktop's recipe),
// the data is tohoku_data.js, the check is tohoku_parity.html.

import { createContext, fetchText, compileProgram, createQuad } from "./gl.js";
import { loadManifest, loadShared, loadGround, loadFilm } from "./tohoku_data.js";
import { getHazardFields } from "./hazard.js";
import { loadTohokuShaders } from "./tohoku_parity.js";
import { TohokuRun } from "./tohoku_run.js";

const $ = (id) => document.getElementById(id);

const GROUND_LABELS = {
    lidar_no_wall: "Shore ridge removed (closest to the 2011 survey)",
    lidar: "Today's rebuilt sea wall",
};
const MAX_SUBSTEPS_PER_FRAME = 24;   // same cap as the simulator's own loop
const FRAME_BUDGET_MS = 28;          // stop stepping when a frame runs long
const JUMP_BUDGET_MS = 120;          // skipping ahead may hog the frame
const JUMP_TO_S = 55 * 60;
const SEA_RANGE_M = 6.0;             // KEEP IN SYNC with the legend labels
const FLOOD_DEPTH_M = 5.0;
const READOUT_EVERY_MS = 250;
const MARKS_EVERY_MS = 1000;         // the survey count needs a second readback
const PLAIN_SCALE_KM = 5;
const OCEAN_SCALE_KM = 100;
const LAND_RAMP = [[0.914, 0.898, 0.839], [0.788, 0.812, 0.682],
                   [0.561, 0.604, 0.486]];   // as tohoku_map.frag landColor

function fatal(err) {
    $("status").textContent = "stopped";
    $("fatal").textContent = String(err && err.message || err);
    console.error(err);
}

function clock(t) {
    const s = Math.floor(t + 1e-6);
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, "0")}`;
}

function phaseText(run) {
    const t = run.timeS;
    const ruptureEnd = run.plan.length ? run.plan[run.plan.length - 1].when : 0;
    if (run.finished) return "the two-hour ocean record ends here";
    if (t < ruptureEnd) return "the fault is breaking; the plain is sinking";
    if (t < 50 * 60) return "the wave is crossing the shallow shelf";
    if (t < 62 * 60) return "the sea is rising at the coast";
    return "the wave is on the plain";
}

/** Dry-land colour for a height in metres (the map shader's ramp). */
function landRgb(z) {
    const mix = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t);
    const c = z < 40 ? mix(LAND_RAMP[0], LAND_RAMP[1], Math.max(z, 0) / 40)
        : mix(LAND_RAMP[1], LAND_RAMP[2], Math.min((z - 40) / 260, 1));
    return c.map(v => Math.round(v * 255));
}

async function main() {
    const canvas = $("view");
    const { gl, floatLinear } = createContext(canvas);
    $("status").textContent = "downloading the Tōhoku package (about 9 MB)…";
    const [shaders, manifest, displayVert, mapFrag, filmFrag] =
        await Promise.all([
            loadTohokuShaders(), loadManifest(),
            fetchText("shaders/display.vert"),
            fetchText("shaders/tohoku_map.frag"),
            fetchText("shaders/tohoku_film.frag")]);
    const shared = await loadShared(manifest);

    // Credits come from the package itself, so the page cannot drift from
    // what the data's terms require.
    const credits = manifest.credits;
    $("creditLand").textContent = credits.land_heights.credit + " — " +
        credits.land_heights.credit_en;
    $("creditLandLink").href = credits.land_heights.link;
    $("creditSea").textContent = credits.seabed.credit;
    $("creditFault").textContent = credits.fault.credit;
    $("creditSurvey").textContent = credits.survey.credit;
    $("creditBuoys").textContent = credits.buoys.credit;
    $("creditPlaces").textContent = credits.place_names.credit;

    const n = manifest.grid.n;
    const prog = compileProgram(gl, displayVert, mapFrag, "tohoku_map");
    const quad = createQuad(gl);
    const uni = {};
    for (const name of ["u_bed", "u_state", "u_sea", "u_range_m", "u_depth_m",
                        "u_uv0", "u_uv1", "u_acc", "u_mode"]) {
        uni[name] = gl.getUniformLocation(prog, name);
    }
    const filmProg = compileProgram(gl, displayVert, filmFrag, "tohoku_film");
    const funi = {};
    for (const name of ["u_a", "u_b", "u_land", "u_mix", "u_full_m",
                        "u_range_m", "u_m", "u_land_n", "u_uv0", "u_uv1"]) {
        funi[name] = gl.getUniformLocation(filmProg, name);
    }
    function smoothTexture() {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return tex;
    }
    const seaTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, seaTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const select = $("ground");
    for (const id of Object.keys(manifest.grounds)) {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = GROUND_LABELS[id] || id;
        select.appendChild(opt);
    }

    const app = { run: null, playing: false, jumping: false, banked: 0,
                  floodedMax: 0, portMax: 0, slow: false, manifest,
                  view: "plain", film: null, filmLoading: false,
                  reached: null, reachedCount: 0, hits: [] };
    const survey = manifest.survey;
    const marksTotal = survey.number.length;
    window.__tohoku = app;      // automation handle, like window.__app

    async function start(id) {
        for (const el of [$("play"), $("jump"), $("restart"), select]) {
            el.disabled = true;
        }
        app.playing = false;
        app.jumping = false;
        $("status").textContent = "loading the ground…";
        const ground = await loadGround(manifest, id);
        if (app.run) app.run.release();
        app.run = new TohokuRun(gl, shaders, manifest, shared, ground,
                                { floatLinear });
        app.banked = 0;
        app.floodedMax = 0;
        app.portMax = 0;
        app.reached = new Uint8Array(marksTotal);
        app.reachedCount = 0;
        lastMarks = 0;
        // 513 is not a multiple of 4: rows of single bytes need this.
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.bindTexture(gl.TEXTURE_2D, seaTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, n, n, 0, gl.RED,
                      gl.UNSIGNED_BYTE, ground.sea.map(v => v ? 255 : 0));
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        placeGauge();
        $("play").textContent = "Start";
        for (const el of [$("play"), $("jump"), $("restart"), select]) {
            el.disabled = false;
        }
        $("status").textContent = "ready — the sea is calm; press Start";
        readouts(true);
    }

    function placeGauge() {
        const port = app.run && app.run.ground.info.port_cell;
        const dot = $("gauge");
        if (port && app.view === "plain") {
            // Cell centres: column i sits (i + 0.5)/n across, row j (south
            // first) sits (j + 0.5)/n up from the bottom.
            dot.style.left = `${(port[1] + 0.5) / n * 100}%`;
            dot.style.top = `${(1 - (port[0] + 0.5) / n) * 100}%`;
            dot.style.display = "block";
        } else {
            dot.style.display = "none";
        }
    }

    // ---- The ocean film (fetched the first time the ocean view opens) ----
    async function openFilm() {
        if (app.film || app.filmLoading) return;
        app.filmLoading = true;
        const mb = ["film/level.i8.gz", "film/bed.i16.gz"]
            .reduce((sum, name) => sum + manifest.files[name].gz_bytes, 0) / 1e6;
        $("status").textContent =
            `downloading the ocean film (about ${mb.toFixed(1)} MB)…`;
        try {
            const film = await loadFilm(manifest);
            const info = film.info;
            const bn = info.bed_n;
            const rgba = new Uint8Array(bn * bn * 4);
            for (let k = 0; k < bn * bn; k++) {
                if (film.bed[k] >= 0) {
                    const c = landRgb(film.bed[k]);
                    rgba[k * 4] = c[0]; rgba[k * 4 + 1] = c[1];
                    rgba[k * 4 + 2] = c[2]; rgba[k * 4 + 3] = 255;
                }
            }
            const land = smoothTexture();
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bn, bn, 0, gl.RGBA,
                          gl.UNSIGNED_BYTE, rgba);
            app.film = { info, level: film.level, land,
                         tex: [smoothTexture(), smoothTexture()],
                         held: [-1, -1] };
        } finally {
            app.filmLoading = false;
        }
    }

    /** Put frame k of the film into texture slot `slot` (if not there). */
    function holdFrame(slot, k) {
        const film = app.film;
        if (film.held[slot] === k) return;
        const m = film.info.n;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.bindTexture(gl.TEXTURE_2D, film.tex[slot]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8_SNORM, m, m, 0, gl.RED, gl.BYTE,
                      film.level.subarray(k * m * m, (k + 1) * m * m));
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        film.held[slot] = k;
    }

    function drawFilm() {
        const film = app.film, info = film.info;
        const at = Math.max(0, Math.min(
            (app.run.timeS - info.t0_s) / info.step_s, info.frames - 1));
        const a = Math.min(Math.floor(at), info.frames - 1);
        const b = Math.min(a + 1, info.frames - 1);
        // Reuse a texture that already holds the frame wanted.
        let sa = film.held.indexOf(a);
        if (sa < 0) { sa = film.held[0] === b ? 1 : 0; holdFrame(sa, a); }
        const sb = 1 - sa;
        holdFrame(sb, b);
        gl.useProgram(filmProg);
        gl.uniform1i(funi.u_a, 0);
        gl.uniform1i(funi.u_b, 1);
        gl.uniform1i(funi.u_land, 2);
        gl.uniform1f(funi.u_mix, at - a);
        gl.uniform1f(funi.u_full_m, 127 * info.step_m);
        gl.uniform1f(funi.u_range_m, SEA_RANGE_M);
        gl.uniform1f(funi.u_m, info.n);
        gl.uniform1f(funi.u_land_n, info.bed_n);
        gl.uniform2f(funi.u_uv0, 0.0, 0.0);
        gl.uniform2f(funi.u_uv1, 1.0, 1.0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, film.tex[sa]);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, film.tex[sb]);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, film.land);
    }

    // ---- Things drawn on top of the map: marks, names, buoys ----
    function drawOverlay() {
        const c = $("overlay");
        const box = c.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const w = Math.round(box.width * dpr), h = Math.round(box.height * dpr);
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        const ctx = c.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, box.width, box.height);
        const W = box.width, H = box.height;
        const hits = [];
        if (app.view === "plain") {
            if ($("showMarks").checked && app.reached) {
                const ref = app.run.ground.info.survey_reference.model_m;
                for (let k = 0; k < marksTotal; k++) {
                    const [j, i] = survey.cell[k];
                    const x = (i + 0.5) / n * W, y = (1 - (j + 0.5) / n) * H;
                    const limit = survey.kind[k] === "R";
                    ctx.beginPath();
                    if (limit) {
                        ctx.moveTo(x, y - 4.5); ctx.lineTo(x + 4, y + 3);
                        ctx.lineTo(x - 4, y + 3); ctx.closePath();
                    } else {
                        ctx.arc(x, y, 2.6, 0, Math.PI * 2);
                    }
                    ctx.fillStyle = app.reached[k] ? "#12171e" : "#ffffff";
                    ctx.strokeStyle = app.reached[k] ? "#ffffff" : "#12171e";
                    ctx.lineWidth = 1;
                    ctx.fill();
                    ctx.stroke();
                    const what = limit ? "the edge of the real flood"
                        : "a measured flood height";
                    const desk = ref[k] === null
                        ? "the desktop run leaves it dry"
                        : `the desktop run's highest water here: ${ref[k].toFixed(1)} m`;
                    // Worded when pointed at, not when drawn: the count
                    // of marks reached may have moved on since.
                    hits.push({ x, y, text: () =>
                        `Survey mark ${survey.number[k]} — ${what}: ` +
                        `${survey.height_m[k].toFixed(1)} m above the sea of ` +
                        `that moment. On this shore ${desk}. ` +
                        (app.reached[k] ? "This run's water has reached it."
                                        : "This run's water has not reached it.") });
                }
            }
            if ($("showPlaces").checked) {
                ctx.font = "600 12px system-ui, sans-serif";
                ctx.textBaseline = "middle";
                for (const place of manifest.places) {
                    // u, v count grid POINTS from the edge; the picture
                    // shows cells, so shift by half a cell.
                    const x = (place.u * (n - 1) + 0.5) / n * W;
                    const y = (1 - (place.v * (n - 1) + 0.5) / n) * H;
                    ctx.beginPath();
                    ctx.arc(x, y, 2, 0, Math.PI * 2);
                    ctx.fillStyle = "#12171e";
                    ctx.fill();
                    const wide = ctx.measureText(place.label).width;
                    const left = x + 6 + wide > W - 4;
                    ctx.textAlign = left ? "right" : "left";
                    ctx.lineWidth = 3;
                    ctx.strokeStyle = "rgba(255,255,255,0.9)";
                    ctx.strokeText(place.label, x + (left ? -6 : 6), y);
                    ctx.fillText(place.label, x + (left ? -6 : 6), y);
                }
            }
        } else if (app.film) {
            const info = app.film.info;
            const [u0, v0, u1, v1] = info.closeup_uv;
            ctx.strokeStyle = "#12171e";
            ctx.lineWidth = 2;
            ctx.strokeRect(u0 * W, (1 - v1) * H, (u1 - u0) * W, (v1 - v0) * H);
            ctx.font = "600 12px system-ui, sans-serif";
            ctx.textAlign = "right";
            ctx.textBaseline = "middle";
            ctx.lineWidth = 3;
            ctx.strokeStyle = "rgba(255,255,255,0.9)";
            ctx.fillStyle = "#12171e";
            ctx.strokeText("the close-up", u0 * W - 6, (1 - (v0 + v1) / 2) * H);
            ctx.fillText("the close-up", u0 * W - 6, (1 - (v0 + v1) / 2) * H);
            for (const st of info.stations) {
                const x = st.u * W, y = (1 - st.v) * H;
                ctx.beginPath();
                ctx.arc(x, y, 4, 0, Math.PI * 2);
                ctx.fillStyle = "#ffffff";
                ctx.strokeStyle = "#12171e";
                ctx.lineWidth = 2;
                ctx.fill();
                ctx.stroke();
                const measured = st.measured_peak_m === null
                    ? "our record of it has no highest reading corrected " +
                      "for the sinking land to set beside the model"
                    : `measured highest ${st.measured_peak_m.toFixed(1)} m, ` +
                      `${st.measured_peak_min.toFixed(0)} min after the earthquake`;
                hits.push({ x, y, text: () =>
                    `${st.name} — ${measured}. The model's highest: ` +
                    `${st.model_peak_m.toFixed(1)} m at ` +
                    `${st.model_peak_min.toFixed(0)} min.` });
            }
        }
        app.hits = hits;
    }

    /** Which survey marks this run's water has reached so far. Through
     *  THE hazard accessor: deepest water on land beyond the flooded
     *  threshold, in the mark's own cell — the desktop's rule on this grid. */
    let lastMarks = 0;
    function countMarks(force = false) {
        const run = app.run;
        if (!run || !app.reached) return;
        const now = performance.now();
        if (!force && now - lastMarks < MARKS_EVERY_MS) return;
        lastMarks = now;
        const depth = getHazardFields(run.solver).depth;
        let count = 0;
        for (let k = 0; k < marksTotal; k++) {
            const cell = survey.cell[k][0] * n + survey.cell[k][1];
            app.reached[k] = (!run.sea[cell] && depth[cell] > run.floodedM) ? 1 : 0;
            count += app.reached[k];
        }
        app.reachedCount = count;
        $("marks").textContent = `${count} of ${marksTotal}`;
    }

    function setView(view) {
        app.view = view;
        const ocean = view === "ocean";
        const km = ocean ? OCEAN_SCALE_KM : PLAIN_SCALE_KM;
        const sizeKm = (ocean ? manifest.film.size_m : manifest.grid.size_m) / 1e3;
        $("scalebar").style.width = `${km / sizeKm * 100}%`;
        $("scalelabel").textContent = `${km} km`;
        $("mode").disabled = ocean;
        $("showMarks").disabled = ocean;
        $("showPlaces").disabled = ocean;
        $("plainLegend").style.display = ocean ? "none" : "";
        $("oceanNote").style.display = ocean ? "" : "none";
        $("tip").style.display = "none";
        placeGauge();
        drawOverlay();
    }

    function advance(wallDt) {
        const run = app.run;
        if (!run || !app.playing || run.finished) return;
        const scale = app.jumping ? 1e9 : Number($("speed").value);
        app.banked = Math.min(app.banked + wallDt * scale, 1e9);
        const began = performance.now();
        let steps = 0;
        app.slow = false;
        while (!run.finished) {
            if (app.jumping && run.timeS >= JUMP_TO_S) {
                app.jumping = false;
                app.banked = 0;
                break;
            }
            run.applyDuePushes();
            let dt = run.solver.stableDt();
            const limit = app.jumping ? JUMP_TO_S : run.endS;
            const gap = Math.min(run.nextPushTime(), limit) - run.timeS;
            if (gap > 1e-6 && gap < dt) dt = gap;
            if (app.banked < dt) break;
            const spent = performance.now() - began;
            if (app.jumping) {
                // Skipping ahead: as many steps as fit, the picture is
                // refreshed between batches.
                if (spent > JUMP_BUDGET_MS) break;
            } else if (steps >= MAX_SUBSTEPS_PER_FRAME
                    || spent > FRAME_BUDGET_MS) {
                // Never silently drop time: say the run is slower than asked.
                app.slow = true;
                app.banked = 0;
                break;
            }
            run.step(dt);
            app.banked -= dt;
            steps += 1;
        }
        if (run.finished) {
            app.playing = false;
            app.jumping = false;
            $("play").textContent = "Finished";
            $("play").disabled = true;
            $("jump").disabled = true;
        }
    }

    function draw() {
        const run = app.run;
        if (!run) return;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        if (app.view === "ocean" && app.film) {
            drawFilm();
            gl.bindVertexArray(quad.vao);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            gl.bindVertexArray(null);
            return;
        }
        gl.useProgram(prog);
        gl.uniform1i(uni.u_bed, 0);
        gl.uniform1i(uni.u_state, 1);
        gl.uniform1i(uni.u_sea, 2);
        gl.uniform1i(uni.u_acc, 3);
        gl.uniform1i(uni.u_mode, $("mode").value === "max" ? 1 : 0);
        gl.uniform1f(uni.u_range_m, SEA_RANGE_M);
        gl.uniform1f(uni.u_depth_m, FLOOD_DEPTH_M);
        gl.uniform2f(uni.u_uv0, 0.0, 0.0);
        gl.uniform2f(uni.u_uv1, 1.0, 1.0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, run.solver.bedTexture);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, run.solver.stateTexture);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, seaTex);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, run.solver.hazardTextures.acc0);
        gl.bindVertexArray(quad.vao);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.bindVertexArray(null);
    }

    let lastReadout = 0;
    function readouts(force = false) {
        const run = app.run;
        if (!run) return;
        const now = performance.now();
        if (!force && now - lastReadout < READOUT_EVERY_MS) return;
        lastReadout = now;
        const state = run.solver.readState();
        const flooded = run.floodedKm2(state);
        const port = run.portLevel(state);
        app.floodedMax = Math.max(app.floodedMax, flooded);
        if (Number.isFinite(port)) app.portMax = Math.max(app.portMax, port);
        countMarks(force || run.finished);
        drawOverlay();
        $("clock").textContent = clock(run.timeS);
        $("phase").textContent = phaseText(run);
        $("flooded").textContent = `${flooded.toFixed(0)} km²`;
        $("floodedMax").textContent = `most so far: ${app.floodedMax.toFixed(0)} km²`;
        $("port").textContent = Number.isFinite(port)
            ? `${port >= 0 ? "+" : "−"}${Math.abs(port).toFixed(1)} m` : "—";
        $("portMax").textContent = `highest so far: +${app.portMax.toFixed(1)} m`;
        if (app.jumping) {
            $("status").textContent = "skipping ahead as fast as this computer can…";
        } else if (run.finished) {
            $("status").textContent = "finished — Restart to watch again";
        } else if (app.playing) {
            $("status").textContent = app.slow
                ? "running below the requested speed (this computer's limit)"
                : "running";
        }
    }

    $("play").addEventListener("click", () => {
        if (!app.run || app.run.finished) return;
        app.playing = !app.playing;
        app.jumping = false;
        app.banked = 0;
        $("play").textContent = app.playing ? "Pause" : "Resume";
        if (!app.playing) $("status").textContent = "paused";
    });
    $("jump").addEventListener("click", () => {
        if (!app.run || app.run.timeS >= JUMP_TO_S) return;
        app.playing = true;
        app.jumping = true;
        $("play").textContent = "Pause";
    });
    $("restart").addEventListener("click", () => {
        start(select.value).catch(fatal);
    });
    select.addEventListener("change", () => {
        start(select.value).catch(fatal);
    });
    $("mapView").addEventListener("change", () => {
        const view = $("mapView").value;
        if (view !== "ocean") { setView("plain"); return; }
        openFilm().then(() => {
            // The visitor may have switched back while it downloaded.
            if ($("mapView").value === "ocean") setView("ocean");
            if (!app.playing) {
                $("status").textContent = app.run && app.run.timeS > 0
                    ? "paused" : "ready — the sea is calm; press Start";
                readouts(true);
            }
        }).catch((err) => {
            $("mapView").value = "plain";
            setView("plain");
            fatal(err);
        });
    });
    for (const id of ["showMarks", "showPlaces"]) {
        $(id).addEventListener("change", drawOverlay);
    }
    $("mode").addEventListener("change", () => {
        const max = $("mode").value === "max";
        $("seaCap").textContent = max
            ? "Sea: highest level reached so far"
            : "Sea: height above the calm sea";
        $("landCap").textContent = max
            ? "Land: deepest the flood water has stood"
            : "Land: depth of the flood water";
    });
    window.addEventListener("resize", drawOverlay);
    const wrap = $("viewwrap"), tip = $("tip");
    wrap.addEventListener("mousemove", (event) => {
        const box = wrap.getBoundingClientRect();
        const x = event.clientX - box.left, y = event.clientY - box.top;
        let best = null, bestD = 9 * 9;
        for (const hit of app.hits) {
            const d = (hit.x - x) ** 2 + (hit.y - y) ** 2;
            if (d < bestD) { bestD = d; best = hit; }
        }
        if (!best) { tip.style.display = "none"; return; }
        tip.textContent = best.text();
        tip.style.display = "block";
        tip.style.left = `${Math.min(best.x + 12, box.width - 250)}px`;
        tip.style.top = `${best.y + 12}px`;
    });
    wrap.addEventListener("mouseleave", () => { tip.style.display = "none"; });
    app.setView = setView;
    app.openFilm = openFilm;
    app.countMarks = countMarks;

    await start(select.value);

    let last = performance.now();
    function frame(now) {
        const wallDt = Math.min((now - last) / 1000, 0.1);
        last = now;
        try {
            advance(wallDt);
            draw();
            readouts();
            if (app.run && app.run.timeS >= JUMP_TO_S) $("jump").disabled = true;
        } catch (err) {
            app.playing = false;
            fatal(err);
            return;
        }
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
}

main().catch(fatal);
