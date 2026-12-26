#version 300 es
// The ocean crossing, played back from the desktop's recording (NOT
// physics — free-form). Two neighbouring frames are blended by time; the
// land is a ready-coloured picture laid on top.
// KEEP the ramp IN SYNC with tohoku_map.frag and the legend in tohoku.html.
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_a;       // R8_SNORM: frame at or before now
uniform sampler2D u_b;       // R8_SNORM: the frame after it
uniform sampler2D u_land;    // RGBA8: land colour, alpha 0 over the sea
uniform float u_mix;         // 0 = all u_a, 1 = all u_b
uniform float u_full_m;      // sea level a stored value of 1.0 stands for
uniform float u_range_m;     // shown as +- this many metres
uniform float u_m;           // points per side of a frame
uniform float u_land_n;      // points per side of the land picture

in vec2 v_uv;                // 0..1 from the map's west and south edges
out vec4 f_color;

vec3 anomalyColor(float a) {
    vec3 c0 = vec3(0.039, 0.192, 0.380);
    vec3 c1 = vec3(0.141, 0.373, 0.612);
    vec3 c2 = vec3(0.384, 0.639, 0.839);
    vec3 c3 = vec3(0.933, 0.604, 0.302);
    vec3 c4 = vec3(0.776, 0.184, 0.122);
    if (a < -0.5) return mix(c0, c1, (a + 1.0) * 2.0);
    if (a <  0.0) return mix(c1, c2, (a + 0.5) * 2.0);
    if (a <  0.5) return mix(c2, c3, a * 2.0);
    return mix(c3, c4, (a - 0.5) * 2.0);
}

void main() {
    // The first and last stored points sit ON the map's edges, so the
    // map's 0..1 runs between the centres of the outermost texels.
    vec2 fuv = (v_uv * (u_m - 1.0) + 0.5) / u_m;
    vec2 luv = (v_uv * (u_land_n - 1.0) + 0.5) / u_land_n;
    float level = mix(texture(u_a, fuv).r, texture(u_b, fuv).r, u_mix)
                  * u_full_m;
    vec3 sea = anomalyColor(clamp(level / u_range_m, -1.0, 1.0));
    vec4 land = texture(u_land, luv);
    f_color = vec4(mix(sea, land.rgb, land.a), 1.0);
}
