"""
tests/test_invariants.py — the architecture rules, as checks instead of prose.

Prose rules in a spec ("physics shaders are verbatim ports") stop working the
moment they fall out of Claude Code's context window. These tests don't.
Run with:  python -m pytest tests/test_invariants.py -q

This project is a WebGL2 static site, so the invariants guard JS/GLSL sources
with plain-text checks (stdlib only — no node needed to run them).

If one of these tests blocks what you're doing, the test is right until the
human says otherwise — ask, don't delete.
"""

import os
import re

import pytest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(PROJECT_ROOT, "site")
SHADERS = os.path.join(SITE, "shaders")
FROZEN = os.path.join(PROJECT_ROOT, "reference_shaders")

# The four physics shaders that must remain verbatim ports of the desktop
# originals (frozen at desktop commit 36adb05 in reference_shaders/).
PHYSICS_SHADERS = [
    "fullscreen.vert",
    "swe_hll_step.frag",
    "swe_max_acc.frag",
    "swe_hll_splat.frag",
    # The one-way nesting pass of the Tohoku page (desktop original:
    # tsunami_sim/core/nesting_shaders/edge_feed.frag). It rewrites the
    # water state every step, so it is held to the same verbatim rule.
    "edge_feed.frag",
]

# The ONLY allowed difference between a ported shader and its frozen desktop
# original: the desktop's `#version 330` first line is replaced by a header
# block delimited by these exact markers.
ES_HEADER_START = "// === ES 3.00 header"
ES_HEADER_END = "// === end ES header ==="

# Frozen physics constants: (file under site/, exact string that must appear).
FROZEN_CONSTANTS = [
    ("shaders/swe_hll_step.frag", "const float H_DRY = 1e-3;"),
    ("shaders/swe_hll_step.frag", "const float THETA = 1.3;"),
    ("shaders/swe_hll_step.frag", "const float WM_MIN_DEPTH = 1.0;"),
    ("shaders/swe_max_acc.frag", "const float H_DRY = 1e-3;"),
    ("shaders/swe_max_acc.frag", "const float ARRIVE_ANOMALY = 0.05;"),
    ("shaders/swe_hll_splat.frag", "const float SPLAT_MIN_DEPTH = 0.02;"),
    ("js/solver.js", "CFL_SAFETY = 0.35"),
    ("js/solver.js", "DT_MARGIN = 0.9"),
    ("js/solver.js", "REFRESH_EVERY = 30"),
    ("js/solver.js", "H_DRY = 1e-3"),
]


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def strip_es_header(text, name):
    """Remove the marked ES-3.00 header block from a ported shader.
    Returns the remainder, or fails the test if the markers are missing."""
    lines = text.splitlines()
    assert lines and lines[0].strip() == "#version 300 es", (
        f"{name}: ported shader must start with '#version 300 es'"
    )
    try:
        start = next(i for i, l in enumerate(lines) if l.startswith(ES_HEADER_START))
        end = next(i for i, l in enumerate(lines) if l.strip() == ES_HEADER_END)
    except StopIteration:
        pytest.fail(f"{name}: missing the marked ES header block "
                    f"({ES_HEADER_START!r} ... {ES_HEADER_END!r})")
    assert start < end, f"{name}: ES header markers out of order"
    remainder = lines[1:start] + lines[end + 1:]
    return "\n".join(l.rstrip() for l in remainder).strip()


def strip_desktop_header(text):
    """Remove the desktop original's `#version 330` first line."""
    lines = text.splitlines()
    assert lines[0].strip() == "#version 330"
    return "\n".join(l.rstrip() for l in lines[1:]).strip()


@pytest.mark.parametrize("name", PHYSICS_SHADERS)
def test_shader_is_verbatim_port(name):
    """Physics shaders match the frozen desktop originals line-for-line
    outside the marked ES header. 'Port it verbatim, not equivalently.'"""
    ported_path = os.path.join(SHADERS, name)
    if not os.path.exists(ported_path):
        pytest.skip(f"{name} not ported yet (M1).")
    ported = strip_es_header(read(ported_path), name)
    frozen = strip_desktop_header(read(os.path.join(FROZEN, name)))
    assert ported == frozen, (
        f"{name} diverges from reference_shaders/{name}. The ported physics "
        f"shaders must stay verbatim; improvements go to the DESKTOP repo "
        f"first, then re-freeze."
    )


@pytest.mark.parametrize("relpath,needle", FROZEN_CONSTANTS)
def test_frozen_constant(relpath, needle):
    path = os.path.join(SITE, relpath)
    if not os.path.exists(path):
        pytest.skip(f"{relpath} not written yet.")
    assert needle in read(path), (
        f"{relpath} lost the frozen constant {needle!r} — parity depends on "
        f"these matching the desktop exactly."
    )


def test_no_mediump_in_physics_shaders():
    """mediump anywhere in the physics path is a parity bug by definition."""
    if not os.path.isdir(SHADERS):
        pytest.skip("no shaders yet.")
    offenders = []
    for name in os.listdir(SHADERS):
        text = read(os.path.join(SHADERS, name))
        if name in PHYSICS_SHADERS and "mediump" in text:
            offenders.append(name)
    assert not offenders, f"mediump found in physics shaders: {offenders}"


def test_port_number_consistent():
    """run.bat, verify.py and CLAUDE.md must agree on this project's port."""
    for fname in ("run.bat", "verify.py", "CLAUDE.md"):
        text = read(os.path.join(PROJECT_ROOT, fname))
        assert "5078" in text, f"{fname} lost the project port 5078"
    # And verify.py must not have drifted to another project's port.
    vtext = read(os.path.join(PROJECT_ROOT, "verify.py"))
    m = re.search(r"^PORT = (\d+)", vtext, re.M)
    assert m and m.group(1) == "5078"


def test_hazard_accessor_boundary():
    """Everything downstream of physics consumes hazards through
    getHazardFields() (js/hazard.js). Only solver.js (the implementation)
    and hazard.js (the accessor) may touch the raw accumulator readbacks."""
    jsdir = os.path.join(SITE, "js")
    if not os.path.isdir(jsdir):
        pytest.skip("no js yet.")
    allowed = {"solver.js", "hazard.js"}
    violations = []
    for name in os.listdir(jsdir):
        if not name.endswith(".js") or name in allowed:
            continue
        text = read(os.path.join(jsdir, name))
        for needle in (".readHazards(", ".readMomentum("):
            if needle in text:
                violations.append(f"{name} calls {needle}")
    assert not violations, (
        "Hazard accessor boundary violated — route through getHazardFields():\n  "
        + "\n  ".join(violations)
    )


def test_town_data_integrity():
    """site/data/town.json is frozen canon baked by the DESKTOP generator
    (port_package/make_town_data.py), the town the desktop app opens with. The damage/casualty phase
    assesses exactly these buildings, so corruption here becomes silently
    wrong classroom numbers: parse it, resolve every type, demand the
    civic kit, finite coordinates, and internal count consistency."""
    import json
    import math

    path = os.path.join(SITE, "data", "town.json")
    assert os.path.exists(path), "site/data/town.json missing (M5 data)"
    t = json.loads(read(path))
    assert t["format"] == 1, f"unknown town format {t['format']}"
    types, bl, summary = t["types"], t["buildings"], t["summary"]
    assert len(bl) == summary["buildings"], "building count != baked summary"
    assert len(bl) >= 800, f"only {len(bl)} buildings — bake drifted?"
    kinds = {}
    for k, b in enumerate(bl):
        assert b["t"] in types, f"building {k}: unknown type {b['t']!r}"
        for key in ("x", "y", "gz", "h"):
            assert math.isfinite(b[key]), f"building {k}: non-finite {key}"
        kinds[b["t"]] = kinds.get(b["t"], 0) + 1
    for kind, want in (("hospital", 1), ("school", 2),
                       ("fire_station", 2), ("police", 1)):
        assert kinds.get(kind, 0) >= want, (
            f"civic kit incomplete: {kind} {kinds.get(kind, 0)}/{want}")
    pop = sum(types[b["t"]]["occupancy_night"] for b in bl)
    value = sum(types[b["t"]]["value_usd"] for b in bl)
    assert pop == summary["population_night"], "population != baked summary"
    assert value == summary["total_value_usd"], "value != baked summary"


def test_defenses_are_app_layer_only():
    """M15 seawalls are terrain EDITS, not physics: the frozen solver,
    the scenario data path, and the physics shaders must never know the
    defense module exists. A wall is applied to a COPY of the pristine
    bed in app.js before the solver is constructed — if solver.js or
    scenario.js ever imports defenses.js, the parity/accessor contracts
    are no longer testing the shipped physics path."""
    jsdir = os.path.join(SITE, "js")
    assert os.path.exists(os.path.join(jsdir, "defenses.js")), \
        "site/js/defenses.js missing (M15)"
    for name in ("solver.js", "scenario.js", "hazard.js",
                 "wavemaker.js", "sim.js", "parity.js", "contract.js"):
        # Case-insensitive: `import { applyDefenses }` contains only
        # "Defenses" and would sail through a lowercase substring check
        # (review-caught test gap).
        text = read(os.path.join(jsdir, name)).lower()
        assert "defense" not in text, (
            f"{name} references the defense module — walls must stay an "
            f"app-layer bed edit")
    # The actual canon guard: applyDefenses must copy the pristine bed,
    # never edit it in place (scenarioData.bed is frozen reference data
    # shared by every rebuild). Same style as the FROZEN_CONSTANTS pins.
    dtext = read(os.path.join(jsdir, "defenses.js"))
    assert "Float32Array.from(pristineBed)" in dtext, (
        "applyDefenses no longer copies the pristine bed before applying "
        "walls — an in-place edit would corrupt the frozen scenario bed "
        "for the whole session")
    # (No shader check needed here: test_shader_is_verbatim_port already
    # pins every physics shader line-for-line to the frozen originals.)


def test_defense_pricing_is_desktop_mirror():
    """The web seawall mirrors the DESKTOP implementation (canonical:
    core/defenses/seawall.py + app/main.py). Pin the ALGORITHM's load-
    bearing lines, not just the constants — per-cell pricing would
    re-introduce the ~29% diagonal-wall exploit both codebases document,
    and a changed sampling step or rounding rule moves which bed cells a
    wall occupies. If any of this needs tuning, tune the desktop first,
    then mirror it here."""
    text = read(os.path.join(SITE, "js", "defenses.js"))
    pins = [
        # constants (desktop COST_RATE / SCENARIO_BUDGET_USD)
        ("SEAWALL_COST_RATE = 2_500.0", "cost rate drifted"),
        ("BUDGET_TOTAL_USD = 250e6", "budget pot drifted"),
        # dx/2 sampling so no cell on the segment is skipped
        ("length / (dx * 0.5)", "cell-sampling step drifted from dx/2"),
        # mean built height x TRUE length x rate (not per-cell pricing)
        ("(builtSum / cells.length) * wallLength(w) * SEAWALL_COST_RATE",
         "pricing formula drifted from mean-built-height x true length"),
        # half-to-even cell rounding, matching desktop np.round
        ('import { rnd } from "./routing.js"',
         "wallCells no longer uses the half-even rounder (np.round "
         "parity: Math.round is half-up and lands ties one cell over)"),
        # apply raises with max(), never lowers
        ("bed[c] = Math.max(bed[c], w.crest)",
         "applyWall no longer raises-with-max"),
    ]
    for needle, why in pins:
        assert needle in text, f"defenses.js: {why} (missing: {needle!r})"


def test_model_constants_match_desktop_canon():
    """M16: the web's casualty and warning constants, read from the source
    text, must equal the ones the desktop baked into phase2_canon.json.
    The browser contract page proves the full math; this catches a copied
    canon with an unported model (or the reverse) with no browser needed."""
    import json

    canon = json.loads(read(os.path.join(SITE, "data", "phase2_canon.json")))
    assert canon["format"] == 2, "phase2_canon.json predates M16"
    cas = read(os.path.join(SITE, "js", "casualties.js"))
    ev = read(os.path.join(SITE, "js", "events.js"))

    def number(text, pattern, what):
        found = re.findall(pattern, text)
        assert len(found) == 1, f"{what}: expected one match, got {found}"
        return float(found[0])

    num = r"([0-9.]+)"
    knobs = canon["expected_casualties"]["params"]
    for js, key in {
        "detectionDelayS": "detection_delay_s",
        "reactionDelayS": "reaction_delay_s",
        "walkSpeedMS": "walk_speed_m_s",
        "criticalSpeedFactor": "critical_speed_factor",
        "refugeMinElevM": "refuge_min_elev_m",
        "spreadS": "spread_s",
        "routeCutFloor": "route_cut_floor",
        "routeCutDepthM": "route_cut_depth_m",
        "offroadSpeedFactor": "offroad_speed_factor",
    }.items():
        assert number(cas, rf"\b{js}: {num},", js) == knobs[key], (
            f"{js} != desktop {key} = {knobs[key]}")
    curve = canon["expected_casualties"]["curve"]
    for key, want in curve.items():
        assert number(cas, rf"export const {key.upper()} = {num};",
                      key) == want, f"{key} != desktop {want}"
    det = canon["expected_detection"]
    assert number(ev, rf"EWS_DETECTION_S = {num};",
                  "EWS_DETECTION_S") == det["ews_detection_s"]
    # The accumulator shader stamps arrivals; the casualty model decides who
    # was "reached" from that stamp, so the two thresholds are one number.
    acc = read(os.path.join(SITE, "shaders", "swe_max_acc.frag"))
    assert (number(cas, rf"ARRIVE_ANOMALY_M = {num};", "ARRIVE_ANOMALY_M")
            == number(acc, rf"ARRIVE_ANOMALY = {num};", "ARRIVE_ANOMALY"))


# ---------------------------------------------------------------------------
# Tohoku package (data/tohoku/): baked by the desktop, never edited here
# ---------------------------------------------------------------------------

def test_tohoku_package_matches_its_manifest():
    """Every file of the Tohoku package is the one the desktop baked:
    same byte count and SHA-256 as the manifest says. (The package is
    canon like the reference data — re-bake on the desktop, never edit.)"""
    import gzip
    import hashlib
    import json
    folder = os.path.join(SITE, "data", "tohoku")
    manifest_path = os.path.join(folder, "manifest.json")
    if not os.path.exists(manifest_path):
        pytest.skip("no Tohoku package yet.")
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
    assert manifest["files"], "the Tohoku manifest lists no files"
    for name, entry in manifest["files"].items():
        path = os.path.join(folder, *name.split("/"))
        assert os.path.exists(path), f"{name} is listed but missing"
        with gzip.open(path, "rb") as f:
            raw = f.read()
        assert len(raw) == entry["bytes"], f"{name}: wrong size"
        assert hashlib.sha256(raw).hexdigest() == entry["sha256"], (
            f"{name} is not the file the desktop baked")
    on_disk = set()
    for root, _, files in os.walk(folder):
        for file in files:
            if file != "manifest.json":
                rel = os.path.relpath(os.path.join(root, file), folder)
                on_disk.add(rel.replace(os.sep, "/"))
    assert on_disk == set(manifest["files"]), (
        "files in data/tohoku/ that the manifest does not list (or the "
        "reverse)")


def test_tohoku_page_shows_the_required_credit():
    """The land heights are edited GSI data: its terms require the source
    credit and a note that it was edited. The page takes both from the
    manifest; this checks neither end has lost them."""
    import json
    manifest_path = os.path.join(SITE, "data", "tohoku", "manifest.json")
    page_path = os.path.join(SITE, "tohoku.html")
    if not (os.path.exists(manifest_path) and os.path.exists(page_path)):
        pytest.skip("no Tohoku page yet.")
    with open(manifest_path, encoding="utf-8") as f:
        land = json.load(f)["credits"]["land_heights"]
    assert "地理院タイル" in land["credit"] and "加工して作成" in land["credit"]
    assert land["link"] == "https://maps.gsi.go.jp/development/ichiran.html"
    page = read(page_path)
    assert 'id="creditLand"' in page and 'id="creditLandLink"' in page
    app = read(os.path.join(SITE, "js", "tohoku_app.js"))
    assert "credits.land_heights.credit" in app


def test_tohoku_page_credits_the_survey_group():
    """The 2011 survey data are open on condition that the group, its web
    address and the release date are cited. The page takes the credit
    from the manifest; this checks it names all three and is shown."""
    import json
    manifest_path = os.path.join(SITE, "data", "tohoku", "manifest.json")
    if not os.path.exists(manifest_path):
        pytest.skip("no Tohoku package yet.")
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
    if "survey" not in manifest:
        pytest.skip("this package has no survey marks.")
    credit = manifest["credits"]["survey"]["credit"]
    assert "Joint Survey Group" in credit
    assert "coastal.jp/ttjt" in credit
    assert "20121229" in credit
    assert 'id="creditSurvey"' in read(os.path.join(SITE, "tohoku.html"))
    assert "credits.survey.credit" in read(
        os.path.join(SITE, "js", "tohoku_app.js"))


def test_tohoku_scripts_parse():
    """A script that does not parse stops the whole page with nothing on
    screen (a duplicate variable name did exactly that during M19). Node
    checks each one; skipped where Node is not installed."""
    import shutil
    import subprocess
    import tempfile
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node is not installed; the scripts were not parsed.")
    names = sorted(f for f in os.listdir(os.path.join(SITE, "js"))
                   if f.startswith("tohoku_") or f == "edge_feed.js")
    assert names, "no Tohoku scripts found"
    with tempfile.TemporaryDirectory() as tmp:
        for name in names:
            # Node only treats a file as a module if it ends in .mjs.
            copy = os.path.join(tmp, name[:-3] + ".mjs")
            shutil.copyfile(os.path.join(SITE, "js", name), copy)
            done = subprocess.run([node, "--check", copy],
                                  capture_output=True, text=True)
            assert done.returncode == 0, f"{name}: {done.stderr.strip()}"
