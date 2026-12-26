#version 300 es
// Top-down map of the Sendai Plain flood (NOT physics — free-form).
//
// Three kinds of cell, three colour jobs:
//   sea            the sea-surface anomaly on the game's diverging ramp
//                  (cool = drawn down, light blue = calm, warm = raised)
//   flooded land   water DEPTH on a one-hue purple ramp, light to dark
//   dry land       pale earth tones by height
// KEEP IN SYNC with the two legend gradients in tohoku.html.
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_bed;     // R32F ground height (m)
uniform sampler2D u_state;   // RGBA32F: R = water depth h
uniform sampler2D u_sea;     // R8: 1 where the sea stood at the start
uniform float u_range_m;     // sea anomaly shown as +- this many metres
uniform float u_depth_m;     // flood depth at the dark end of its ramp
uniform sampler2D u_acc;     // RGBA32F: R = deepest water, G = highest level
uniform int u_mode;          // 0 = the water now, 1 = the most it has been

in vec2 v_uv;
out vec4 f_color;

// The game's anomaly ramp (display.frag), unchanged.
vec3 anomalyColor(float a) {
    vec3 c0 = vec3(0.039, 0.192, 0.380);  // -1.0  #0a3161
    vec3 c1 = vec3(0.141, 0.373, 0.612);  // -0.5  #245f9c
    vec3 c2 = vec3(0.384, 0.639, 0.839);  //  0.0  #62a3d6  calm sea
    vec3 c3 = vec3(0.933, 0.604, 0.302);  // +0.5  #ee9a4d
    vec3 c4 = vec3(0.776, 0.184, 0.122);  // +1.0  #c62f1f
    if (a < -0.5) return mix(c0, c1, (a + 1.0) * 2.0);
    if (a <  0.0) return mix(c1, c2, (a + 0.5) * 2.0);
    if (a <  0.5) return mix(c2, c3, a * 2.0);
    return mix(c3, c4, (a - 0.5) * 2.0);
}

// Flood depth on land: #e4d8f5 (a film) -> #9a73cf -> #43186f (deep).
vec3 floodColor(float t) {
    vec3 f0 = vec3(0.894, 0.847, 0.961);
    vec3 f1 = vec3(0.604, 0.451, 0.812);
    vec3 f2 = vec3(0.263, 0.094, 0.435);
    if (t < 0.5) return mix(f0, f1, t * 2.0);
    return mix(f1, f2, (t - 0.5) * 2.0);
}

// Dry land: #e9e5d6 (the plain) -> #c9cfae (low hills) -> #8f9a7c.
vec3 landColor(float z) {
    vec3 l0 = vec3(0.914, 0.898, 0.839);
    vec3 l1 = vec3(0.788, 0.812, 0.682);
    vec3 l2 = vec3(0.561, 0.604, 0.486);
    float t = clamp(z / 40.0, 0.0, 1.0);
    if (z < 40.0) return mix(l0, l1, t);
    return mix(l1, l2, clamp((z - 40.0) / 260.0, 0.0, 1.0));
}

void main() {
    // One grid cell, read exactly (no blending between neighbours): a
    // sea cell blended with the beach cell next to it would show a false
    // "raised sea" fringe along the whole shore.
    ivec2 size = textureSize(u_bed, 0);
    ivec2 p = clamp(ivec2(v_uv * vec2(size)), ivec2(0), size - 1);
    float bed = texelFetch(u_bed, p, 0).r;
    float h = texelFetch(u_state, p, 0).r;
    float sea = texelFetch(u_sea, p, 0).r;

    vec3 rgb;
    if (u_mode == 1) {
        // The record so far: on land the deepest the water has stood, at
        // sea the highest level it has reached.
        vec4 acc = texelFetch(u_acc, p, 0);
        if (sea > 0.5) {
            float top = acc.g > -1.0e8 ? acc.g : bed + h;
            rgb = anomalyColor(clamp(top / u_range_m, -1.0, 1.0));
        } else if (acc.r > 0.02) {
            rgb = floodColor(clamp(acc.r / u_depth_m, 0.0, 1.0));
        } else {
            rgb = landColor(bed);
        }
    } else if (sea > 0.5) {
        if (h <= 0.02) {
            // Seabed laid bare by the drawdown.
            rgb = vec3(0.50, 0.47, 0.40);
        } else {
            rgb = anomalyColor(clamp((bed + h) / u_range_m, -1.0, 1.0));
        }
    } else if (h > 0.02) {
        rgb = floodColor(clamp(h / u_depth_m, 0.0, 1.0));
    } else {
        rgb = landColor(bed);
    }
    f_color = vec4(rgb, 1.0);
}
