#version 300 es
// === ES 3.00 header (the ONLY allowed difference from reference_shaders/) ===
precision highp float;
precision highp int;
precision highp sampler2D;
// === end ES header ===

// One-way nesting: pull the close-up map's water toward the ocean run's
// record in a strip along the map's sea edges, so the wave the ocean run
// computed walks into the close-up.
//
//   u_a, u_b   the ocean record at the sample before and after "now",
//              already resampled onto this grid by the CPU:
//              R = water level (m above the still sea)
//              G = flow speed toward this grid's east  (m/s)
//              B = flow speed toward this grid's north (m/s)
//   u_weight   R = how hard to pull: 1 at the map edge, fading to 0 at
//              the inner side of the strip, 0 everywhere else.
//
// Where the weight is zero the cell is copied through untouched, bit for
// bit: outside the strip this pass does nothing at all.

uniform sampler2D u_state;   // R = h, G = hu, B = hv
uniform sampler2D u_bed;
uniform sampler2D u_a;
uniform sampler2D u_b;
uniform sampler2D u_weight;
uniform float u_mix;         // 0 = exactly u_a, 1 = exactly u_b

out vec4 f_state;

void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec4 s = texelFetch(u_state, p, 0);
    float w = texelFetch(u_weight, p, 0).r;
    if (w <= 0.0) {
        f_state = s;
        return;
    }
    vec4 t = mix(texelFetch(u_a, p, 0), texelFetch(u_b, p, 0), u_mix);
    float bed = texelFetch(u_bed, p, 0).r;
    float h = max(t.r - bed, 0.0);            // the record's depth HERE
    vec3 wanted = vec3(h, h * t.g, h * t.b);
    f_state = vec4(mix(s.rgb, wanted, w), s.a);
}
