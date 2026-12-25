// The Tohoku page: the 2011 wave flooding the Sendai Plain, live.
// Wiring only — the run itself is tohoku_run.js (the desktop's recipe),
// the data is tohoku_data.js, the check is tohoku_parity.html.

import { createContext, fetchText, compileProgram, createQuad } from "./gl.js";
import { loadManifest, loadShared, loadGround } from "./tohoku_data.js";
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

async function main() {
    const canvas = $("view");
    const { gl, floatLinear } = createContext(canvas);
    $("status").textContent = "downloading the Tōhoku package (about 9 MB)…";
    const [shaders, manifest, displayVert, mapFrag] = await Promise.all([
        loadTohokuShaders(), loadManifest(),
        fetchText("shaders/display.vert"), fetchText("shaders/tohoku_map.frag")]);
    const shared = await loadShared(manifest);

    // Credits come from the package itself, so the page cannot drift from
    // what the data's terms require.
    const credits = manifest.credits;
    $("creditLand").textContent = credits.land_heights.credit + " — " +
        credits.land_heights.credit_en;
    $("creditLandLink").href = credits.land_heights.link;
    $("creditSea").textContent = credits.seabed.credit;
    $("creditFault").textContent = credits.fault.credit;

    const n = manifest.grid.n;
    const prog = compileProgram(gl, displayVert, mapFrag, "tohoku_map");
    const quad = createQuad(gl);
    const uni = {};
    for (const name of ["u_bed", "u_state", "u_sea", "u_range_m", "u_depth_m",
                        "u_uv0", "u_uv1"]) {
        uni[name] = gl.getUniformLocation(prog, name);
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
                  floodedMax: 0, portMax: 0, slow: false, manifest };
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
        // 513 is not a multiple of 4: rows of single bytes need this.
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.bindTexture(gl.TEXTURE_2D, seaTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, n, n, 0, gl.RED,
                      gl.UNSIGNED_BYTE, ground.sea.map(v => v ? 255 : 0));
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        const port = ground.info.port_cell;
        const dot = $("gauge");
        if (port) {
            // Cell centres: column i sits (i + 0.5)/n across, row j (south
            // first) sits (j + 0.5)/n up from the bottom.
            dot.style.left = `${(port[1] + 0.5) / n * 100}%`;
            dot.style.top = `${(1 - (port[0] + 0.5) / n) * 100}%`;
            dot.style.display = "block";
        } else {
            dot.style.display = "none";
        }
        $("play").textContent = "Start";
        for (const el of [$("play"), $("jump"), $("restart"), select]) {
            el.disabled = false;
        }
        $("status").textContent = "ready — the sea is calm; press Start";
        readouts(true);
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
        gl.useProgram(prog);
        gl.uniform1i(uni.u_bed, 0);
        gl.uniform1i(uni.u_state, 1);
        gl.uniform1i(uni.u_sea, 2);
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
