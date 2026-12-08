#include <metal_stdlib>
using namespace metal;

// --- Constants matching src/scene/types.ddr 1:1 ---
constant uint SDF_KIND_ROUNDED_RECT   = 0;
constant uint SDF_KIND_SQUIRCLE       = 1;
constant uint SDF_KIND_CIRCLE         = 2;
constant uint SDF_KIND_LINE           = 3;
constant uint SDF_KIND_CUBIC_BEZIER   = 4;
constant uint SDF_KIND_GLYPH_QUAD     = 5;
constant uint SDF_KIND_IMAGE_QUAD     = 6;
constant uint SDF_KIND_GLASS_RECT     = 7;
constant uint SDF_KIND_TEXTURE_TARGET = 8;
constant uint SDF_KIND_CELL_GRID      = 9;
constant uint SDF_KIND_DROP_SHADOW    = 10;
constant uint SDF_KIND_AREA_SLICE     = 11;
constant uint SDF_KIND_ARC            = 12;

constant uint SDF_FLAG_LINEAR_GRADIENT = 1;
constant uint SDF_FLAG_RADIAL_GRADIENT = 2;
constant uint SDF_FLAG_BORDER_GRADIENT = 4;
constant uint SDF_FLAG_DROP_SHADOW     = 8;
constant uint SDF_FLAG_INNER_SHADOW    = 16;
constant uint SDF_FLAG_GLASS           = 32;
constant uint SDF_FLAG_PATTERN         = 64;
constant uint SDF_FLAG_EDGE_FADE       = 128;
constant uint SDF_FLAG_DASHED          = 256;
constant uint SDF_FLAG_SMOOTH_FALLOFF  = 512;
constant uint SDF_FLAG_FLOW_ANIM       = 1024;
constant uint SDF_FLAG_PULSE_ANIM      = 2048;

constant uint BORDER_EDGE_TOP    = 1u;
constant uint BORDER_EDGE_RIGHT  = 2u;
constant uint BORDER_EDGE_BOTTOM = 4u;
constant uint BORDER_EDGE_LEFT   = 8u;

constant uint CELL_FLAG_BOLD          = 1;
constant uint CELL_FLAG_ITALIC        = 2;
constant uint CELL_FLAG_UNDERLINE     = 4;
constant uint CELL_FLAG_STRIKETHROUGH = 8;
constant uint CELL_FLAG_CURSOR_BLOCK  = 16;
constant uint CELL_FLAG_CURSOR_BAR    = 32;
constant uint CELL_FLAG_CURSOR_UNDER  = 64;

// 144 bytes (9 x 16B), matches SdfInstance in src/scene/types.ddr
struct SdfInstance {
    float4 bounds;       // (x, y, w, h) logical px
    float4 radii;        // (tl, tr, br, bl) OR line/bezier (p0.x, p0.y, p1.x, p1.y)
    float4 fill_color;   // straight RGBA (0..1)
    float4 border_color; // straight RGBA (0..1)
    float4 clip_rect;    // (x, y, w, h) logical px
    float4 uv_or_aux;    // (u0, v0, u1, v1) OR bezier (p2.x, p2.y, p3.x, p3.y)
    float4 params;       // (border_or_stroke_w, clip_radius, squircle_exp, opacity)
    uint   kind;
    uint   flags;
    uint   extra_offset; // in float4 units
    uint   extra_count;  // in float4 units
    uint   texture_id;
    int    z_layer;
    uint   border_edges; // bit0=top, bit1=right, bit2=bottom, bit3=left; 0 or 15 = all 4 sides
    uint   pad1;
};

// 32 bytes, matches SceneUniforms in src/scene/types.ddr
struct SceneUniforms {
    float viewport_w;
    float viewport_h;
    float scale_factor;
    float time_secs;
    float backdrop_w;
    float backdrop_h;
    uint  flags;
    uint  pad;
};

// 48 bytes, matches CellGridEntry in src/scene/types.ddr
struct CellGridEntry {
    uint   fg_rgba;
    uint   bg_rgba;
    uint   flags;
    uint   pad;
    float4 uv_rect;
    float4 glyph_rect;
};

// 48 bytes, matches CellGridUniforms in src/scene/types.ddr
struct CellGridUniforms {
    float origin_x;
    float origin_y;
    float cell_w;
    float cell_h;
    float clip_x;
    float clip_y;
    float clip_w;
    float clip_h;
    uint  cols;
    uint  rows;
    float viewport_w;
    float viewport_h;
};

struct SdfVSOut {
    float4 position [[position]];
    float2 logical_pos;
    float2 local_uv; // 0..1 inside inst.bounds
    uint   inst_id;
};

// --- SDF primitives ---

static inline float select_corner_radius(float2 p, float4 radii) {
    // radii = (tl, tr, br, bl); y points down in logical coordinates
    float2 top_or_bot = (p.y < 0.0) ? radii.xy : radii.wz; // (left, right)
    return (p.x < 0.0) ? top_or_bot.x : top_or_bot.y;
}

static inline float sd_rounded_box(float2 p, float2 half_size, float4 radii) {
    float r = select_corner_radius(p, radii);
    r = clamp(r, 0.0, min(half_size.x, half_size.y));
    float2 q = abs(p) - half_size + float2(r);
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Smooth superellipse (squircle) continuous corner SDF
static inline float sd_squircle(float2 p, float2 half_size, float4 radii, float exp_n) {
    float n = clamp(exp_n, 2.0, 8.0);
    float r = select_corner_radius(p, radii);
    r = clamp(r, 0.0, min(half_size.x, half_size.y));
    if (r <= 0.001) {
        float2 q = abs(p) - half_size;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
    }
    float2 inner = half_size - float2(r);
    float2 q = abs(p) - inner;
    if (q.x > 0.0 && q.y > 0.0) {
        float2 u = q / r;
        float lp = pow(pow(u.x, n) + pow(u.y, n), 1.0 / n);
        return (lp - 1.0) * r;
    }
    return max(q.x, q.y) - r;
}

static inline float eval_box_sdf(float2 p, float2 half_size, float4 radii, float exp_n, bool use_squircle) {
    return use_squircle ? sd_squircle(p, half_size, radii, exp_n) : sd_rounded_box(p, half_size, radii);
}

static inline float sd_segment(float2 p, float2 a, float2 b) {
    float2 pa = p - a;
    float2 ba = b - a;
    float denom = max(dot(ba, ba), 1e-6);
    float h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
    return length(pa - ba * h);
}

static inline float2 eval_cubic_bezier(float2 p0, float2 p1, float2 p2, float2 p3, float t) {
    float u = 1.0 - t;
    float u2 = u * u;
    float t2 = t * t;
    return u2 * u * p0 + 3.0 * u2 * t * p1 + 3.0 * u * t2 * p2 + t2 * t * p3;
}

// High-precision GPU cubic Bezier distance + curve parameter t in [0..1] (20-segment polyline + local refinement)
static inline float2 sd_cubic_bezier_t(float2 p, float2 p0, float2 p1, float2 p2, float2 p3) {
    const int STEPS = 20;
    float min_d = 1e9;
    float best_t = 0.0;
    float2 prev = p0;
    for (int i = 1; i <= STEPS; i++) {
        float t = float(i) / float(STEPS);
        float2 cur = eval_cubic_bezier(p0, p1, p2, p3, t);
        float2 pa = p - prev;
        float2 ba = cur - prev;
        float denom = max(dot(ba, ba), 1e-6);
        float h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
        float d = length(pa - ba * h);
        if (d < min_d) {
            min_d = d;
            best_t = (float(i - 1) + h) / float(STEPS);
        }
        prev = cur;
    }
    // 2 local chord refinements around best_t for subpixel curve smoothness
    float dt = 0.5 / float(STEPS);
    for (int r = 0; r < 2; r++) {
        float t_lo = max(0.0, best_t - dt);
        float t_hi = min(1.0, best_t + dt);
        float2 a = eval_cubic_bezier(p0, p1, p2, p3, t_lo);
        float2 m = eval_cubic_bezier(p0, p1, p2, p3, best_t);
        float2 b = eval_cubic_bezier(p0, p1, p2, p3, t_hi);
        float2 ba0 = m - a;
        float h0 = clamp(dot(p - a, ba0) / max(dot(ba0, ba0), 1e-6), 0.0, 1.0);
        float d0 = length((p - a) - ba0 * h0);
        float2 ba1 = b - m;
        float h1 = clamp(dot(p - m, ba1) / max(dot(ba1, ba1), 1e-6), 0.0, 1.0);
        float d1 = length((p - m) - ba1 * h1);
        if (d0 < d1) {
            if (d0 <= min_d) {
                min_d = d0;
                best_t = mix(t_lo, best_t, h0);
            }
        } else {
            if (d1 <= min_d) {
                min_d = d1;
                best_t = mix(best_t, t_hi, h1);
            }
        }
        dt *= 0.5;
    }
    return float2(min_d, clamp(best_t, 0.0, 1.0));
}

static inline float sd_cubic_bezier(float2 p, float2 p0, float2 p1, float2 p2, float2 p3) {
    return sd_cubic_bezier_t(p, p0, p1, p2, p3).x;
}

// Premultiplied-alpha RGBA interpolation prevents dark muddy halos when fading to Color::transparent().
static inline float4 mix_rgba_premul(float4 a, float4 b, float t) {
    float4 pa = float4(a.rgb * a.a, a.a);
    float4 pb = float4(b.rgb * b.a, b.a);
    float4 pm = mix(pa, pb, t);
    if (pm.a <= 1e-5) return float4(0.0);
    return float4(pm.rgb / pm.a, pm.a);
}

// Triangular-PDF Interleaved Gradient Noise (sub-LSB <= 0.75/255) eliminates 8-bit gradient banding.
static inline float ign_dither_tri(float2 frag_px) {
    float n0 = fract(52.9829189 * fract(dot(frag_px, float2(0.06711056, 0.00583715))));
    float n1 = fract(52.9829189 * fract(dot(frag_px + float2(5.588238, 13.73219), float2(0.06711056, 0.00583715))));
    return (n0 + n1 - 1.0) * (0.75 / 255.0);
}

static inline float4 apply_gradient_dither(float4 col, float2 frag_px) {
    float d = ign_dither_tri(frag_px);
    if (col.a > 0.002) {
        col.rgb = clamp(col.rgb + float3(d), 0.0, 1.0);
        if (col.a < 0.998) {
            col.a = clamp(col.a + d * 0.65, 0.0, 1.0);
        }
    }
    return col;
}

static inline float smootherstep01(float t) {
    float x = clamp(t, 0.0, 1.0);
    return x * x * x * (x * (x * 6.0 - 15.0) + 10.0);
}

// Crisp per-side border mask (0 or 15 = all 4 sides for 100% backward compatibility).
static inline float eval_border_mask(
    float d,
    float2 p,
    float2 half_sz,
    float4 radii,
    float bw,
    float aa,
    uint border_edges
) {
    uint edges = border_edges & 15u;
    if (edges == 0u || edges == 15u) {
        return smoothstep(-bw - aa, -bw + aa, d);
    }
    float bt = 0.0;
    if ((edges & BORDER_EDGE_TOP) != 0u) {
        bt = max(bt, 1.0 - smoothstep(bw - aa, bw + aa, p.y + half_sz.y));
    }
    if ((edges & BORDER_EDGE_RIGHT) != 0u) {
        bt = max(bt, 1.0 - smoothstep(bw - aa, bw + aa, half_sz.x - p.x));
    }
    if ((edges & BORDER_EDGE_BOTTOM) != 0u) {
        bt = max(bt, 1.0 - smoothstep(bw - aa, bw + aa, half_sz.y - p.y));
    }
    if ((edges & BORDER_EDGE_LEFT) != 0u) {
        bt = max(bt, 1.0 - smoothstep(bw - aa, bw + aa, p.x + half_sz.x));
    }
    float r = clamp(select_corner_radius(p, radii), 0.0, min(half_sz.x, half_sz.y));
    if (r > 0.001) {
        bool in_top = p.y < -half_sz.y + r;
        bool in_bot = p.y >  half_sz.y - r;
        bool in_left = p.x < -half_sz.x + r;
        bool in_right = p.x >  half_sz.x - r;
        bool corner_active =
            (in_top && in_left && ((edges & (BORDER_EDGE_TOP | BORDER_EDGE_LEFT)) == (BORDER_EDGE_TOP | BORDER_EDGE_LEFT))) ||
            (in_top && in_right && ((edges & (BORDER_EDGE_TOP | BORDER_EDGE_RIGHT)) == (BORDER_EDGE_TOP | BORDER_EDGE_RIGHT))) ||
            (in_bot && in_right && ((edges & (BORDER_EDGE_BOTTOM | BORDER_EDGE_RIGHT)) == (BORDER_EDGE_BOTTOM | BORDER_EDGE_RIGHT))) ||
            (in_bot && in_left && ((edges & (BORDER_EDGE_BOTTOM | BORDER_EDGE_LEFT)) == (BORDER_EDGE_BOTTOM | BORDER_EDGE_LEFT)));
        if (corner_active) {
            bt = max(bt, smoothstep(-bw - aa, -bw + aa, d));
        }
    }
    return bt;
}

static inline float4 sample_gradient_stops(
    device const float4* extras,
    uint stop_base,
    uint stop_count,
    float t
) {
    if (stop_count == 0) return float4(1.0);
    float4 prev_c = extras[stop_base];
    float prev_t = extras[stop_base + 1].x;
    if (t <= prev_t || stop_count == 1) return prev_c;
    for (uint i = 1; i < stop_count; i++) {
        float4 cur_c = extras[stop_base + i * 2];
        float cur_t = extras[stop_base + i * 2 + 1].x;
        if (t <= cur_t) {
            float span = max(cur_t - prev_t, 1e-5);
            return mix_rgba_premul(prev_c, cur_c, clamp((t - prev_t) / span, 0.0, 1.0));
        }
        prev_c = cur_c;
        prev_t = cur_t;
    }
    return prev_c;
}

static inline float bayer_4x4(uint2 px) {
    const float m[16] = {
        0.0/16.0,  8.0/16.0,  2.0/16.0, 10.0/16.0,
       12.0/16.0,  4.0/16.0, 14.0/16.0,  6.0/16.0,
        3.0/16.0, 11.0/16.0,  1.0/16.0,  9.0/16.0,
       15.0/16.0,  7.0/16.0, 13.0/16.0,  5.0/16.0
    };
    return m[(px.y & 3u) * 4u + (px.x & 3u)];
}

// Porter-Duff source-over for premultiplied colors
static inline float4 blend_over_premul(float4 src, float4 dst) {
    return src + dst * (1.0 - src.a);
}

static inline float4 unpack_rgba8(uint packed) {
    return float4(
        float(packed & 0xffu) / 255.0,
        float((packed >> 8u) & 0xffu) / 255.0,
        float((packed >> 16u) & 0xffu) / 255.0,
        float((packed >> 24u) & 0xffu) / 255.0
    );
}

// --- Uber-SDF Vertex Shader ---

vertex SdfVSOut sdf_vertex(
    uint vid [[vertex_id]],
    uint iid [[instance_id]],
    device const SdfInstance* instances [[buffer(0)]],
    device const float4* extras [[buffer(1)]],
    constant SceneUniforms& u [[buffer(2)]]
) {
    SdfInstance inst = instances[iid];
    float4 b = inst.bounds;

    // Expand quad slightly for AA, and further if drop shadow extends outside bounds
    float pad_l = 2.0;
    float pad_r = 2.0;
    float pad_t = 2.0;
    float pad_b = 2.0;

    if (inst.kind == SDF_KIND_DROP_SHADOW) {
        float4 sh = inst.uv_or_aux; // (ox, oy, blur, spread)
        float rad = sh.z * 3.0 + max(sh.w, 0.0) + 3.0;
        pad_l = max(pad_l, rad - sh.x);
        pad_r = max(pad_r, rad + sh.x);
        pad_t = max(pad_t, rad - sh.y);
        pad_b = max(pad_b, rad + sh.y);
    } else if ((inst.flags & SDF_FLAG_DROP_SHADOW) != 0u) {
        uint cur = inst.extra_offset;
        if ((inst.flags & SDF_FLAG_LINEAR_GRADIENT) != 0u) {
            uint cnt = uint(extras[cur].z);
            cur += 1u + cnt * 2u;
        }
        if ((inst.flags & SDF_FLAG_RADIAL_GRADIENT) != 0u) {
            uint cnt = uint(extras[cur].w);
            cur += 1u + cnt * 2u;
        }
        if ((inst.flags & SDF_FLAG_BORDER_GRADIENT) != 0u) {
            cur += 3u;
        }
        float4 sh = extras[cur]; // (ox, oy, blur, spread)
        float rad = sh.z * 3.0 + max(sh.w, 0.0) + 3.0;
        pad_l = max(pad_l, rad - sh.x);
        pad_r = max(pad_r, rad + sh.x);
        pad_t = max(pad_t, rad - sh.y);
        pad_b = max(pad_b, rad + sh.y);
    }

    float4 cr = inst.clip_rect;
    float x0 = max(b.x - pad_l, cr.x - 2.0);
    float y0 = max(b.y - pad_t, cr.y - 2.0);
    float x1 = min(b.x + b.z + pad_r, cr.x + cr.z + 2.0);
    float y1 = min(b.y + b.w + pad_b, cr.y + cr.w + 2.0);
    if (cr.z <= 0.0 || cr.w <= 0.0 || x0 >= x1 || y0 >= y1) {
        SdfVSOut culled;
        culled.position = float4(0.0, 0.0, 0.0, 1.0);
        culled.logical_pos = float2(0.0);
        culled.local_uv = float2(0.0);
        culled.inst_id = iid;
        return culled;
    }

    float2 corner = float2((vid & 1u) != 0u ? x1 : x0, (vid & 2u) != 0u ? y1 : y0);
    float2 ndc = float2(
        (corner.x / max(u.viewport_w, 1.0)) * 2.0 - 1.0,
        1.0 - (corner.y / max(u.viewport_h, 1.0)) * 2.0
    );

    SdfVSOut out;
    out.position = float4(ndc, 0.0, 1.0);
    out.logical_pos = corner;
    out.local_uv = (corner - b.xy) / max(b.zw, float2(1e-4));
    out.inst_id = iid;
    return out;
}

// --- Uber-SDF Fragment Shader ---

fragment float4 sdf_fragment(
    SdfVSOut in [[stage_in]],
    device const SdfInstance* instances [[buffer(0)]],
    device const float4* extras [[buffer(1)]],
    constant SceneUniforms& u [[buffer(2)]],
    texture2d<float> glyph_atlas [[texture(0)]],
    texture2d<float> image_tex [[texture(1)]],
    texture2d<float> backdrop_tex [[texture(2)]],
    sampler linear_samp [[sampler(0)]],
    sampler nearest_samp [[sampler(1)]]
) {
    SdfInstance inst = instances[in.inst_id];
    float aa = 0.75 / max(u.scale_factor, 1.0);
    float2 pos = in.logical_pos;

    // 1. Per-pixel rounded clip evaluation
    float4 cr = inst.clip_rect;
    float2 clip_half = cr.zw * 0.5;
    float2 clip_p = pos - (cr.xy + clip_half);
    float clip_r = inst.params.y;
    float clip_d = sd_rounded_box(clip_p, clip_half, float4(clip_r));
    float clip_alpha = 1.0 - smoothstep(-aa, aa, clip_d);
    if (clip_alpha <= 0.001) {
        discard_fragment();
    }

    float opacity = inst.params.w * clip_alpha;
    if (opacity <= 0.001) {
        discard_fragment();
    }

    // 2. Glyph Quad (R8Unorm atlas)
    if (inst.kind == SDF_KIND_GLYPH_QUAD) {
        if (in.local_uv.x < 0.0 || in.local_uv.x > 1.0 || in.local_uv.y < 0.0 || in.local_uv.y > 1.0) {
            discard_fragment();
        }
        float2 uv = mix(inst.uv_or_aux.xy, inst.uv_or_aux.zw, in.local_uv);
        float cov = glyph_atlas.sample(linear_samp, uv).r;
        float a = cov * inst.fill_color.a * opacity;
        if (a <= 0.001) discard_fragment();
        return float4(inst.fill_color.rgb * a, a);
    }

    // 3. Image Quad / External TextureTarget (bilinear sampling, rounded/circular SDF mask, crisp border ring + inner specular rim)
    if (inst.kind == SDF_KIND_IMAGE_QUAD || inst.kind == SDF_KIND_TEXTURE_TARGET) {
        float2 half_sz = inst.bounds.zw * 0.5;
        float2 p = pos - (inst.bounds.xy + half_sz);
        float d = (inst.params.z > 2.01)
            ? sd_squircle(p, half_sz, inst.radii, inst.params.z)
            : sd_rounded_box(p, half_sz, inst.radii);
        float mask = 1.0 - smoothstep(-aa, aa, d);
        if (mask <= 0.001) discard_fragment();
        float2 uv = mix(inst.uv_or_aux.xy, inst.uv_or_aux.zw, clamp(in.local_uv, 0.0, 1.0));
        float4 tex_c = image_tex.sample(linear_samp, uv);
        float4 tinted = tex_c * inst.fill_color;
        float4 img_pm = float4(tinted.rgb * tinted.a, tinted.a);
        float bw = inst.params.x;
        if (bw > 0.0 && inst.border_color.a > 0.0) {
            float border_t = smoothstep(-bw - aa, -bw + aa, d);
            float4 bord_pm = float4(inst.border_color.rgb * inst.border_color.a, inst.border_color.a);
            // Subtle 1px inner specular highlight rim right inside border
            float rim_t = (1.0 - border_t) * smoothstep(-bw - 1.5 - aa, -bw - aa, d);
            float4 rim_pm = float4(float3(1.0) * 0.14, 0.14) * rim_t;
            float4 base_pm = blend_over_premul(rim_pm, img_pm);
            float4 mixed = mix(base_pm, bord_pm, border_t);
            return mixed * (mask * opacity);
        }
        return img_pm * (mask * opacity);
    }

    // 4. Circle (solid, radial/linear gradient glow pool, or GPU time-driven breathing pulse dot)
    if (inst.kind == SDF_KIND_CIRCLE) {
        float2 half_sz = inst.bounds.zw * 0.5;
        float2 p = pos - (inst.bounds.xy + half_sz);
        float rad = min(half_sz.x, half_sz.y);

        if ((inst.flags & SDF_FLAG_PULSE_ANIM) != 0u) {
            float core_ratio = clamp(inst.uv_or_aux.x, 0.05, 1.0);
            float speed = max(inst.uv_or_aux.y, 0.01);
            float phase_off = inst.uv_or_aux.w;
            float core_r = rad * core_ratio;
            float dist = length(p);
            float breath = 0.5 + 0.5 * sin(u.time_secs * speed * 6.2831853 + phase_off);
            float dyn_core_r = core_r * (0.94 + 0.12 * breath);
            float core_a = 1.0 - smoothstep(-aa, aa, dist - dyn_core_r);

            float halo_r = mix(core_r * 1.15, rad, breath);
            float halo_t = clamp((dist - dyn_core_r * 0.45) / max(halo_r - dyn_core_r * 0.45, 1e-4), 0.0, 1.0);
            float halo_smooth = 1.0 - smootherstep01(halo_t);
            float halo_a = halo_smooth * (0.40 - 0.16 * breath) * (1.0 - smoothstep(rad - aa, rad + aa, dist));

            float4 col = inst.fill_color;
            float core_ca = col.a * core_a;
            float halo_ca = col.a * halo_a;
            float3 core_rgb = mix(col.rgb, float3(1.0), 0.14 * breath);
            float4 core_pm = float4(core_rgb * core_ca, core_ca);
            float4 halo_pm = float4(col.rgb * halo_ca, halo_ca);
            float4 out_pm = blend_over_premul(core_pm, halo_pm) * opacity;
            if (out_pm.a <= 0.001) discard_fragment();
            return out_pm;
        }

        float d = length(p) - rad;
        float outer_a = 1.0 - smoothstep(-aa, aa, d);
        if (outer_a <= 0.001) discard_fragment();
        float4 col = inst.fill_color;
        if ((inst.flags & (SDF_FLAG_LINEAR_GRADIENT | SDF_FLAG_RADIAL_GRADIENT)) != 0u) {
            uint cur_c = inst.extra_offset;
            if ((inst.flags & SDF_FLAG_LINEAR_GRADIENT) != 0u) {
                float4 hdr = extras[cur_c++];
                uint cnt = uint(hdr.z);
                float2 dir = hdr.xy;
                float2 uv_c = clamp(in.local_uv, 0.0, 1.0) - float2(0.5);
                float proj = clamp(dot(uv_c, dir) + 0.5, 0.0, 1.0);
                col = sample_gradient_stops(extras, cur_c, cnt, proj);
                cur_c += cnt * 2u;
            }
            if ((inst.flags & SDF_FLAG_RADIAL_GRADIENT) != 0u) {
                float4 hdr = extras[cur_c++];
                uint cnt = uint(hdr.w);
                float2 uv = clamp(in.local_uv, 0.0, 1.0);
                float dist_uv = clamp(length(uv - hdr.xy) / max(hdr.z, 1e-4), 0.0, 1.0);
                float grad_t = ((inst.flags & SDF_FLAG_SMOOTH_FALLOFF) != 0u) ? smootherstep01(dist_uv) : dist_uv;
                col = sample_gradient_stops(extras, cur_c, cnt, grad_t);
            }
            col = apply_gradient_dither(col, floor(pos * max(u.scale_factor, 1.0)));
        }
        float bw = inst.params.x;
        if (bw > 0.0 && inst.border_color.a > 0.0) {
            float border_t = smoothstep(-bw - aa, -bw + aa, d);
            float4 fill_pm = float4(col.rgb * col.a, col.a);
            float4 bord_pm = float4(inst.border_color.rgb * inst.border_color.a, inst.border_color.a);
            float4 mixed = mix(fill_pm, bord_pm, border_t);
            return mixed * (outer_a * opacity);
        }
        float a = col.a * outer_a * opacity;
        if (a <= 0.001) discard_fragment();
        return float4(col.rgb * a, a);
    }

    // 5. Line segment (solid or pixel-accurate anti-aliased dashed line)
    if (inst.kind == SDF_KIND_LINE) {
        float2 a_pt = inst.radii.xy;
        float2 b_pt = inst.radii.zw;
        float d = sd_segment(pos, a_pt, b_pt) - inst.params.x * 0.5;
        if ((inst.flags & SDF_FLAG_DASHED) != 0u) {
            float2 ba = b_pt - a_pt;
            float seg_len = max(length(ba), 1e-4);
            float2 dir = ba / seg_len;
            float along = dot(pos - a_pt, dir);
            float dash_len = max(inst.uv_or_aux.x, 1.0);
            float gap_len = max(inst.uv_or_aux.y, 1.0);
            float period = dash_len + gap_len;
            float phase = fmod(max(along, 0.0), period);
            float d_dash = (phase <= dash_len)
                ? max(-phase, phase - dash_len)
                : min(phase - dash_len, period - phase);
            d = max(d, d_dash);
        }
        float mask = 1.0 - smoothstep(-aa, aa, d);
        if (mask <= 0.001) discard_fragment();
        float a = inst.fill_color.a * mask * opacity;
        return float4(inst.fill_color.rgb * a, a);
    }

    // 5b. Smooth anti-aliased Area Slice / general vertical Trapezoid (seamless across adjacent slices)
    if (inst.kind == SDF_KIND_AREA_SLICE) {
        float x0 = inst.radii.x;
        float y_top0 = inst.radii.y;
        float x1 = inst.radii.z;
        float y_top1 = inst.radii.w;
        float y_bot0 = inst.uv_or_aux.x;
        bool sloped_bot = inst.uv_or_aux.z > 0.5;
        float y_bot1 = sloped_bot ? inst.uv_or_aux.y : y_bot0;
        // Half-open horizontal bounds eliminate double-blended seams between consecutive slices
        if (pos.x < x0 || pos.x >= x1) discard_fragment();
        float dx = max(x1 - x0, 1e-4);
        float t = clamp((pos.x - x0) / dx, 0.0, 1.0);
        float y_top = mix(y_top0, y_top1, t);
        float y_bottom = mix(y_bot0, y_bot1, t);
        float slope = (y_top1 - y_top0) / dx;
        float inv_norm = rsqrt(1.0 + slope * slope);
        float slope_bot = sloped_bot ? ((y_bot1 - y_bot0) / dx) : 0.0;
        float inv_norm_bot = sloped_bot ? rsqrt(1.0 + slope_bot * slope_bot) : 1.0;

        float cov_top = 0.0;
        float cov_bot = 0.0;
        float grad_t = 0.0;
        if (y_bottom >= y_top) {
            // Standard downward fill (y_top -> y_bottom)
            float d_top = (y_top - pos.y) * inv_norm;
            float d_bot = (pos.y - y_bottom) * inv_norm_bot;
            cov_top = 1.0 - smoothstep(-aa, aa, d_top);
            cov_bot = 1.0 - smoothstep(-aa, aa, d_bot);
            grad_t = clamp((pos.y - y_top) / max(y_bottom - y_top, 1.0), 0.0, 1.0);
        } else {
            // Upward fill for negative chart regions below baseline (y_bottom -> y_top)
            float d_top = (pos.y - y_top) * inv_norm;
            float d_bot = (y_bottom - pos.y) * inv_norm_bot;
            cov_top = 1.0 - smoothstep(-aa, aa, d_top);
            cov_bot = 1.0 - smoothstep(-aa, aa, d_bot);
            grad_t = clamp((y_top - pos.y) / max(y_top - y_bottom, 1.0), 0.0, 1.0);
        }
        float mask = cov_top * cov_bot;
        if (mask <= 0.001) discard_fragment();
        float4 col = mix_rgba_premul(inst.fill_color, inst.border_color, grad_t);
        float a = col.a * mask * opacity;
        if (a <= 0.001) discard_fragment();
        return float4(col.rgb * a, a);
    }

    // 5c. Single-instance analytic Circular Arc / Donut Ring with optional round caps
    if (inst.kind == SDF_KIND_ARC) {
        float2 center = inst.radii.xy;
        float radius = inst.radii.z;
        float half_t = inst.radii.w * 0.5;
        float start_rad = inst.uv_or_aux.x;
        float end_rad = inst.uv_or_aux.y;
        bool round_caps = inst.uv_or_aux.z > 0.5;
        float2 p = pos - center;
        float sweep = abs(end_rad - start_rad);
        float d = 0.0;
        if (sweep >= 6.2825) {
            d = abs(length(p) - radius) - half_t;
        } else {
            float mid = 0.5 * (start_rad + end_rad);
            float half_sw = 0.5 * sweep;
            float cm = cos(mid);
            float sm = sin(mid);
            // Rotate into canonical frame symmetric about +X axis
            float2 q = float2(p.x * cm + p.y * sm, abs(-p.x * sm + p.y * cm));
            float ang = atan2(q.y, q.x);
            if (ang <= half_sw) {
                d = abs(length(q) - radius) - half_t;
            } else {
                float cs = cos(half_sw);
                float ss = sin(half_sw);
                float2 end_pt = float2(cs, ss) * radius;
                if (round_caps) {
                    d = length(q - end_pt) - half_t;
                } else {
                    float d_rad = abs(length(q) - radius) - half_t;
                    float d_cap = dot(q - end_pt, float2(-ss, cs));
                    d = max(d_rad, d_cap);
                }
            }
        }
        float mask = 1.0 - smoothstep(-aa, aa, d);
        if (mask <= 0.001) discard_fragment();
        float a = inst.fill_color.a * mask * opacity;
        return float4(inst.fill_color.rgb * a, a);
    }

    // 6. GPU Cubic Bezier curve (static OR time-driven flowing luminous pulse/dash packets)
    if (inst.kind == SDF_KIND_CUBIC_BEZIER) {
        float half_w = inst.params.x * 0.5;
        if ((inst.flags & SDF_FLAG_FLOW_ANIM) != 0u) {
            float2 dt_res = sd_cubic_bezier_t(pos, inst.radii.xy, inst.radii.zw, inst.uv_or_aux.xy, inst.uv_or_aux.zw);
            float dist_c = dt_res.x;
            float curve_t = dt_res.y;
            float core_mask = 1.0 - smoothstep(-aa, aa, dist_c - half_w);

            float4 flow = extras[inst.extra_offset]; // (speed, packet_count, packet_width, phase_offset)
            float speed = flow.x;
            float count = max(flow.y, 1.0);
            float pw = clamp(flow.z, 0.04, 0.85);
            float phase = fract(curve_t * count - u.time_secs * speed + flow.w);
            float packet = 0.0;
            if (phase <= pw) {
                float u_pkt = phase / pw;
                if (speed < 0.0) { u_pkt = 1.0 - u_pkt; }
                float lead = 1.0 - smoothstep(0.72, 1.0, u_pkt);
                float trail = smoothstep(0.0, 0.72, u_pkt);
                packet = clamp(trail * trail * lead * 1.55, 0.0, 1.0);
            }
            float end_fade = smoothstep(0.0, 0.05, curve_t) * smoothstep(1.0, 0.95, curve_t);
            packet *= end_fade;

            float glow_falloff = exp(-max(dist_c - half_w * 0.5, 0.0) * 1.25 / max(half_w, 1.0));
            float glow_a = glow_falloff * packet * inst.border_color.a * 0.42;

            float base_a = inst.fill_color.a * core_mask;
            float4 base_pm = float4(inst.fill_color.rgb * base_a, base_a);
            float3 pkt_rgb = mix(inst.border_color.rgb, float3(1.0), packet * 0.32);
            float pkt_a = inst.border_color.a * packet * core_mask;
            float4 pkt_pm = float4(pkt_rgb * pkt_a, pkt_a);
            float4 glow_pm = float4(inst.border_color.rgb * glow_a, glow_a);

            float4 out_pm = blend_over_premul(pkt_pm, blend_over_premul(base_pm, glow_pm)) * opacity;
            if (out_pm.a <= 0.001) discard_fragment();
            return out_pm;
        }
        float d = sd_cubic_bezier(pos, inst.radii.xy, inst.radii.zw, inst.uv_or_aux.xy, inst.uv_or_aux.zw) - half_w;
        float mask = 1.0 - smoothstep(-aa, aa, d);
        if (mask <= 0.001) discard_fragment();
        float a = inst.fill_color.a * mask * opacity;
        return float4(inst.fill_color.rgb * a, a);
    }

    // 7. Standalone analytical drop shadow
    if (inst.kind == SDF_KIND_DROP_SHADOW) {
        float2 half_sz = inst.bounds.zw * 0.5;
        float4 sh = inst.uv_or_aux; // (ox, oy, blur, spread)
        float2 p = pos - (inst.bounds.xy + half_sz + sh.xy);
        float2 exp_half = max(half_sz + float2(sh.w), float2(1.0));
        float d = sd_rounded_box(p, exp_half, inst.radii + float4(max(sh.w, 0.0)));
        float blur = max(sh.z, 0.5);
        float shadow_a = 1.0 - smoothstep(-blur * 0.65, blur * 1.65, d);
        shadow_a = shadow_a * shadow_a * inst.fill_color.a * opacity;
        if (shadow_a <= 0.001) discard_fragment();
        return float4(inst.fill_color.rgb * shadow_a, shadow_a);
    }

    // 8. RoundedRect / Squircle / GlassRect (with full StyleExtras pipeline)
    float2 half_sz = inst.bounds.zw * 0.5;
    float2 p = pos - (inst.bounds.xy + half_sz);
    bool use_squircle = (inst.kind == SDF_KIND_SQUIRCLE) || (inst.params.z > 2.01);
    float d = use_squircle
        ? sd_squircle(p, half_sz, inst.radii, inst.params.z)
        : sd_rounded_box(p, half_sz, inst.radii);

    float4 fill_col = inst.fill_color;
    float4 border_col = inst.border_color;
    float4 drop_shadow_pm = float4(0.0);
    float4 inner_shadow_pm = float4(0.0);
    bool has_glass = (inst.kind == SDF_KIND_GLASS_RECT) || ((inst.flags & SDF_FLAG_GLASS) != 0u);
    float4 glass_p0 = float4(16.0, 1.4, 0.2, 0.0);
    float4 glass_tint = fill_col;
    float4 glass_rim = float4(1.0, 1.0, 1.0, 0.35);
    float edge_fade_a = 1.0;
    float glass_grain_delta = 0.0;
    bool has_fill_pattern = false;

    // Decode extras in exact ascending flag-bit order (src/scene/types.ddr)
    uint cur = inst.extra_offset;
    float2 frag_px_dither = floor(pos * max(u.scale_factor, 1.0));
    if ((inst.flags & SDF_FLAG_LINEAR_GRADIENT) != 0u) {
        float4 hdr = extras[cur++];
        uint cnt = uint(hdr.z);
        float2 dir = hdr.xy;
        float2 uv_c = clamp(in.local_uv, 0.0, 1.0) - float2(0.5);
        float proj = dot(uv_c, dir) + 0.5;
        fill_col = apply_gradient_dither(
            sample_gradient_stops(extras, cur, cnt, clamp(proj, 0.0, 1.0)),
            frag_px_dither
        );
        cur += cnt * 2u;
    }
    if ((inst.flags & SDF_FLAG_RADIAL_GRADIENT) != 0u) {
        float4 hdr = extras[cur++];
        uint cnt = uint(hdr.w);
        float2 uv = clamp(in.local_uv, 0.0, 1.0);
        float dist = clamp(length(uv - hdr.xy) / max(hdr.z, 1e-4), 0.0, 1.0);
        float grad_t = ((inst.flags & SDF_FLAG_SMOOTH_FALLOFF) != 0u) ? smootherstep01(dist) : dist;
        fill_col = apply_gradient_dither(
            sample_gradient_stops(extras, cur, cnt, grad_t),
            frag_px_dither
        );
        cur += cnt * 2u;
    }
    if ((inst.flags & SDF_FLAG_BORDER_GRADIENT) != 0u) {
        float2 dir = extras[cur++].xy;
        float4 sc = extras[cur++];
        float4 ec = extras[cur++];
        float2 uv_c = clamp(in.local_uv, 0.0, 1.0) - float2(0.5);
        float proj = clamp(dot(uv_c, dir) + 0.5, 0.0, 1.0);
        border_col = mix(sc, ec, proj);
    }
    if ((inst.flags & SDF_FLAG_DROP_SHADOW) != 0u) {
        float4 sh = extras[cur++];    // (ox, oy, blur, spread)
        float4 sh_c = extras[cur++];
        float2 sp = p - sh.xy;
        float2 exp_half = max(half_sz + float2(sh.w), float2(1.0));
        float sd_sh = use_squircle
            ? sd_squircle(sp, exp_half, inst.radii + float4(max(sh.w, 0.0)), inst.params.z)
            : sd_rounded_box(sp, exp_half, inst.radii + float4(max(sh.w, 0.0)));
        float blur = max(sh.z, 0.5);
        float sa = 1.0 - smoothstep(-blur * 0.5, blur * 1.65, sd_sh);
        sa = sa * sa * sh_c.a;
        drop_shadow_pm = float4(sh_c.rgb * sa, sa);
    }
    if ((inst.flags & SDF_FLAG_INNER_SHADOW) != 0u) {
        float4 ish = extras[cur++];   // (ox, oy, blur, 0)
        float4 ish_c = extras[cur++];
        float2 ip = p - ish.xy;
        float sd_in = use_squircle
            ? sd_squircle(ip, half_sz, inst.radii, inst.params.z)
            : sd_rounded_box(ip, half_sz, inst.radii);
        float blur = max(ish.z, 0.5);
        float ia = smoothstep(-blur * 1.5, 0.5, sd_in) * ish_c.a;
        inner_shadow_pm = float4(ish_c.rgb * ia, ia);
    }
    if ((inst.flags & SDF_FLAG_GLASS) != 0u) {
        glass_p0 = extras[cur++];   // (blur_sigma, saturation, refraction, dispersion)
        glass_tint = extras[cur++];
        glass_rim = extras[cur++];
    }
    if ((inst.flags & SDF_FLAG_PATTERN) != 0u) {
        float4 pat = extras[cur++]; // (kind, scale, intensity, 0)
        float4 pat_c = extras[cur++];
        float pkind = pat.x;
        float pscale = max(pat.y, 1.0);
        float pint = clamp(pat.z, 0.0, 1.0);
        float pat_mask = 0.0;
        if (pkind > 0.5 && pkind < 1.5) {
            // BayerDither
            float b = bayer_4x4(uint2(pos * u.scale_factor));
            pat_mask = (b - 0.5) * 0.12 * pint;
            fill_col.rgb = clamp(fill_col.rgb + float3(pat_mask), 0.0, 1.0);
        } else if (pkind >= 1.5 && pkind < 2.5) {
            // Dots
            float2 cell = fract(pos / pscale) - 0.5;
            float dot_d = length(cell) * pscale - (pscale * 0.12);
            pat_mask = (1.0 - smoothstep(-aa, aa, dot_d)) * pint * pat_c.a;
            fill_col.rgb = mix(fill_col.rgb, pat_c.rgb, pat_mask);
            has_fill_pattern = true;
        } else if (pkind >= 2.5 && pkind < 3.5) {
            // Grid
            float2 g = abs(fract(pos / pscale + 0.5) - 0.5) * pscale;
            float gd = min(g.x, g.y) - 0.5;
            pat_mask = (1.0 - smoothstep(-aa, aa, gd)) * pint * pat_c.a;
            fill_col.rgb = mix(fill_col.rgb, pat_c.rgb, pat_mask);
            has_fill_pattern = true;
        } else if (pkind >= 3.5 && pkind < 4.5) {
            // FilmGrain: Jorge Jimenez Interleaved Gradient Noise (organic Warm Paper / Matte Stone / Etched Glass)
            float2 px_g = floor(pos * max(u.scale_factor, 1.0));
            float ign = fract(52.9829189 * fract(dot(px_g, float2(0.06711056, 0.00583715))));
            float grain = (ign - 0.5) * 0.14 * pint;
            if (has_glass) {
                glass_grain_delta = grain;
            } else {
                fill_col.rgb = clamp(fill_col.rgb + float3(grain), 0.0, 1.0);
            }
        } else if (pkind >= 4.5) {
            // Anodized: fine brushed metallic micro-grain + subtle diagonal hardware specular sheen
            float2 px_a = floor(pos * max(u.scale_factor, 1.0));
            float2 brush_coord = float2(floor(px_a.x * 0.18), px_a.y);
            float ign_a = fract(52.9829189 * fract(dot(brush_coord, float2(0.06711056, 0.00583715))));
            float2 luv = clamp(in.local_uv, 0.0, 1.0);
            float diag = luv.x * 0.65 + luv.y * 0.35;
            float d_band = (diag - 0.42) * 3.4;
            float sheen = exp(-(d_band * d_band)) * 0.11 - 0.025;
            float delta_a = ((ign_a - 0.5) * 0.075 + sheen) * pint;
            if (has_glass) {
                glass_grain_delta = delta_a;
            } else {
                fill_col.rgb = clamp(fill_col.rgb + float3(delta_a), 0.0, 1.0);
            }
        }
    }
    if ((inst.flags & SDF_FLAG_EDGE_FADE) != 0u) {
        float4 ef = extras[cur++]; // (top, right, bottom, left)
        float2 loc = pos - inst.bounds.xy;
        if (ef.x > 0.0) edge_fade_a *= clamp(loc.y / ef.x, 0.0, 1.0);
        if (ef.y > 0.0) edge_fade_a *= clamp((inst.bounds.z - loc.x) / ef.y, 0.0, 1.0);
        if (ef.z > 0.0) edge_fade_a *= clamp((inst.bounds.w - loc.y) / ef.z, 0.0, 1.0);
        if (ef.w > 0.0) edge_fade_a *= clamp(loc.x / ef.w, 0.0, 1.0);
    }

    float shape_a = 1.0 - smoothstep(-aa, aa, d);
    float4 body_pm = float4(0.0);

    if (shape_a > 0.001) {
        if (has_glass && u.backdrop_w > 0.0 && u.backdrop_h > 0.0) {
            float2 vp = float2(max(u.viewport_w, 1.0), max(u.viewport_h, 1.0));
            float2 inv_vp = 1.0 / vp;
            float2 base_uv = pos * inv_vp;
            float2 half_tex = 0.5 / float2(max(u.backdrop_w, 1.0), max(u.backdrop_h, 1.0));
            // Clamp refraction sampling inside both texture half-texel bounds and clip_rect so scrolled glass never leaks outside pixels
            float2 clip_uv_lo = max(inst.clip_rect.xy * inv_vp, half_tex);
            float2 clip_uv_hi = min((inst.clip_rect.xy + inst.clip_rect.zw) * inv_vp, float2(1.0) - half_tex);
            clip_uv_hi = max(clip_uv_hi, clip_uv_lo);

            // True SDF outward normal (grad d) perpendicular to rounded-box / Apple squircle edges & corners
            float eps = 0.75;
            float dx_sdf = eval_box_sdf(p + float2(eps, 0.0), half_sz, inst.radii, inst.params.z, use_squircle)
                         - eval_box_sdf(p - float2(eps, 0.0), half_sz, inst.radii, inst.params.z, use_squircle);
            float dy_sdf = eval_box_sdf(p + float2(0.0, eps), half_sz, inst.radii, inst.params.z, use_squircle)
                         - eval_box_sdf(p - float2(0.0, eps), half_sz, inst.radii, inst.params.z, use_squircle);
            float2 grad = float2(dx_sdf, dy_sdf);
            float glen = length(grad);
            float2 n_sdf = (glen > 1e-4) ? (grad / glen) : normalize(p / max(half_sz, float2(1.0)) + float2(1e-5));

            // 3D Domed/Beveled Glass Heightfield h(d): C2-smooth circular curved bezel flowing seamlessly into a gently convex optical plateau
            float min_half = max(min(half_sz.x, half_sz.y), 1.0);
            float bezel_w = clamp(min_half * 0.42, 10.0, 34.0);
            float t_in = clamp(-d / bezel_w, 0.0, 1.0); // 0 at outer rim, 1 at inner plateau
            float u_bezel = 1.0 - smoothstep(0.0, 1.0, t_in);
            float h_bezel = sqrt(max(1.0 - u_bezel * u_bezel, 0.0));
            float bezel_curve = u_bezel;
            float slope_bezel = (u_bezel / sqrt(max(1.0 - u_bezel * u_bezel + 0.09, 0.09))) * 0.92;

            // Gentle convex dome curvature across interior plateau so the whole lens feels subtly 3D-raised
            float2 dome_norm = p / max(half_sz, float2(1.0));
            float refr_amt = max(glass_p0.z, 0.0);
            bool is_lens = refr_amt > 0.01;
            float2 n_xy = is_lens ? (n_sdf * slope_bezel + dome_norm * (0.12 * smoothstep(0.0, 1.0, t_in))) : float2(0.0);
            float3 N = normalize(float3(n_xy, 1.0));

            // Decoupled Blur/Frost: blur_sigma <= 0.5 samples crystal-clear mip 0 (pure optical lens)
            float max_mip = (u.pad > 0u) ? float(u.pad) : 4.0;
            float blur_sigma = max(glass_p0.x, 0.0);
            float blur_px = max(blur_sigma - 0.5, 0.0) * max(u.scale_factor, 1.0);
            float base_lod = (blur_sigma <= 0.5) ? 0.0 : clamp(log2(max(blur_px * 0.42 + 1.0, 1.0)), 0.0, max_mip);
            // Keep curved Liquid Glass bezel optically crisper than flat interior when optional frost is enabled
            float sample_lod = is_lens ? max(base_lod - bezel_curve * min(base_lod, 1.25), 0.0) : base_lod;

            // Real Snell's Law ray refraction through 3D curved glass (I = (0, 0, -1), air 1.0 -> ior)
            float3 bg;
            if (is_lens) {
                float optical_depth = bezel_w * (0.58 + 0.68 * h_bezel);
                float ior_g = 1.0 + refr_amt * 1.45;
                float disp_delta = max(glass_p0.w, 0.0) * 0.14;
                float nz = N.z;
                float sin2_i = max(1.0 - nz * nz, 0.0);

                float eta_g = 1.0 / ior_g;
                float coef_g = eta_g * nz - sqrt(max(1.0 - eta_g * eta_g * sin2_i, 0.0));
                float2 off_g = (coef_g * N.xy / max(eta_g - coef_g * nz, 0.25)) * optical_depth * inv_vp;

                if (disp_delta > 0.002) {
                    float eta_r = 1.0 / max(1.01, ior_g - disp_delta);
                    float coef_r = eta_r * nz - sqrt(max(1.0 - eta_r * eta_r * sin2_i, 0.0));
                    float2 off_r = (coef_r * N.xy / max(eta_r - coef_r * nz, 0.25)) * optical_depth * inv_vp;

                    float eta_b = 1.0 / (ior_g + disp_delta);
                    float coef_b = eta_b * nz - sqrt(max(1.0 - eta_b * eta_b * sin2_i, 0.0));
                    float2 off_b = (coef_b * N.xy / max(eta_b - coef_b * nz, 0.25)) * optical_depth * inv_vp;

                    float2 uv_r = clamp(base_uv + off_r, clip_uv_lo, clip_uv_hi);
                    float2 uv_g = clamp(base_uv + off_g, clip_uv_lo, clip_uv_hi);
                    float2 uv_b = clamp(base_uv + off_b, clip_uv_lo, clip_uv_hi);
                    bg.r = backdrop_tex.sample(linear_samp, uv_r, level(sample_lod)).r;
                    bg.g = backdrop_tex.sample(linear_samp, uv_g, level(sample_lod)).g;
                    bg.b = backdrop_tex.sample(linear_samp, uv_b, level(sample_lod)).b;
                } else {
                    float2 uv_g = clamp(base_uv + off_g, clip_uv_lo, clip_uv_hi);
                    bg = backdrop_tex.sample(linear_samp, uv_g, level(sample_lod)).rgb;
                }
            } else {
                float2 uv_g = clamp(base_uv, clip_uv_lo, clip_uv_hi);
                bg = backdrop_tex.sample(linear_samp, uv_g, level(sample_lod)).rgb;
            }

            // Perceptual vibrancy saturation boost
            float luma = dot(bg, float3(0.2126, 0.7152, 0.0722));
            bg = clamp(mix(float3(luma), bg, glass_p0.y), 0.0, 1.0);

            // Base tint blend + honor animated hover/active fill_col, gradients, or surface patterns
            float tint_luma = dot(glass_tint.rgb, float3(0.2126, 0.7152, 0.0722));
            bool is_light_glass = tint_luma > 0.55;
            float3 tinted = mix(bg, glass_tint.rgb, clamp(glass_tint.a, 0.0, 1.0));
            if (((inst.flags & (SDF_FLAG_LINEAR_GRADIENT | SDF_FLAG_RADIAL_GRADIENT)) != 0u) || has_fill_pattern) {
                tinted = mix(tinted, fill_col.rgb, clamp(fill_col.a * 0.65, 0.0, 0.85));
            } else if (fill_col.a > 0.001) {
                float4 diff = abs(fill_col - glass_tint);
                if ((diff.r + diff.g + diff.b + diff.a) > 0.015) {
                    tinted = mix(tinted, fill_col.rgb, clamp(fill_col.a * 0.55, 0.0, 0.85));
                }
            }

            float3 glass_rgb = clamp(tinted + float3(glass_grain_delta), 0.0, 1.0);
            float bw_in = max(inst.params.x, 0.0);
            float rim_outer = -bw_in;

            if (is_lens) {
                // Physical 3D Glass Lighting: Schlick Fresnel + top-left studio specular + opposite-edge internal caustic bounce
                float3 R_view = float3(2.0 * N.z * N.x, 2.0 * N.z * N.y, 2.0 * N.z * N.z - 1.0);
                float3 L_key = normalize(float3(-0.52, -0.76, 0.42));
                float3 L_bounce = normalize(float3(0.52, 0.76, 0.40));
                float schlick = 0.04 + 0.96 * pow(1.0 - clamp(N.z, 0.0, 1.0), 3.6);
                float key_dot = max(dot(R_view, L_key), 0.0);
                float spec_broad = pow(key_dot, 8.0) * bezel_curve;
                float spec_sharp = pow(key_dot, 36.0) * bezel_curve;
                float spec_bounce = pow(max(dot(R_view, L_bounce), 0.0), 10.0) * bezel_curve;

                // Subtle 3D curved-dome top-sheen gradient + optical rim thickness absorption
                float dome_light = clamp(dot(N, normalize(float3(-0.32, -0.64, 0.70))), 0.0, 1.0);
                glass_rgb = clamp(glass_rgb + float3((dome_light - 0.58) * (is_light_glass ? 0.065 : 0.090)), 0.0, 1.0);

                // Cool optical thickness depth along shaded curved bezel + thin outer glass wall silhouette (pops cleanly even on pure white!)
                float edge_dark = smoothstep(-2.6 - aa, 0.0, d) * (1.0 - clamp(spec_broad, 0.0, 1.0) * 0.55);
                if (is_light_glass) {
                    float shade_side = pow(max(dot(N, normalize(float3(0.42, 0.72, 0.25))), 0.0), 1.6) * bezel_curve;
                    glass_rgb = mix(glass_rgb, glass_rgb * float3(0.88, 0.91, 0.96), shade_side * 0.42);
                    glass_rgb = mix(glass_rgb, glass_rgb * float3(0.76, 0.80, 0.86), edge_dark * 0.72);
                } else {
                    glass_rgb = mix(glass_rgb, glass_rgb * 0.66, edge_dark * 0.60);
                }

                // Bezel 3D glossy catchlight + Schlick Fresnel rim glow + opposite-edge internal caustic bounce
                float rim_strength = max(glass_rim.a, 0.35);
                float3 spec_col = mix(float3(1.0), glass_rim.rgb, 0.45);
                float fresnel_add = schlick * (is_light_glass ? 0.24 : 0.32) * rim_strength;
                float catchlight_add = (spec_broad * 0.36 + spec_sharp * 0.86) * rim_strength;
                float caustic_add = spec_bounce * (is_light_glass ? 0.34 : 0.46) * rim_strength;

                // Razor-crisp 1.6px inner grazing rim highlight right along the curved bevel lip
                float rim_inner = rim_outer - 2.0;
                float rim_band = smoothstep(rim_inner - aa, rim_outer - 0.35, d) * (1.0 - smoothstep(rim_outer - 0.25, rim_outer + 0.5, d));
                float rim_dir = 0.22 + pow(max(dot(n_sdf, normalize(float2(-0.55, -0.83))), 0.0), 1.6) * 0.95
                              + pow(max(dot(n_sdf, normalize(float2(0.55, 0.83))), 0.0), 2.2) * 0.50;
                float rim_line = rim_band * rim_dir * rim_strength * (is_light_glass ? 0.65 : 0.72);

                glass_rgb = clamp(glass_rgb + spec_col * (fresnel_add + catchlight_add + caustic_add + rim_line), 0.0, 1.0);
            } else {
                // Matte Frosted Vibrancy: clean subtle top-edge sheen without lens distortion
                float rim_inner = rim_outer - 1.6;
                float rim_band = smoothstep(rim_inner - aa, rim_outer - 0.35, d) * (1.0 - smoothstep(rim_outer - 0.25, rim_outer + 0.5, d));
                float spec_key = pow(max(dot(n_sdf, normalize(float2(-0.55, -0.83))), 0.0), 1.8);
                float spec_bounce = pow(max(dot(n_sdf, normalize(float2(0.55, 0.83))), 0.0), 2.4) * 0.38;
                float fresnel = clamp(0.18 + spec_key * 0.88 + spec_bounce, 0.0, 1.15);
                if (is_light_glass && glass_rim.a > 0.01) {
                    float contact = smoothstep(-1.6 - aa, 0.0, d) * (1.0 - clamp(spec_key, 0.0, 1.0) * 0.7);
                    glass_rgb = mix(glass_rgb, glass_rgb * 0.88, contact * 0.42);
                }
                glass_rgb = clamp(glass_rgb + glass_rim.rgb * (glass_rim.a * rim_band * fresnel), 0.0, 1.0);
            }

            body_pm = float4(glass_rgb, 1.0);
        } else {
            body_pm = float4(fill_col.rgb * fill_col.a, fill_col.a);
        }

        // Composite inner shadow inside body
        if (inner_shadow_pm.a > 0.001) {
            body_pm = blend_over_premul(inner_shadow_pm, body_pm);
        }

        // Crisp inner border stroke (supports per-side border_edges bitmask; 0 or 15 = all 4 sides)
        float bw = inst.params.x;
        if (bw > 0.0 && border_col.a > 0.0) {
            float border_t = eval_border_mask(d, p, half_sz, inst.radii, bw, aa, inst.border_edges);
            float4 bord_pm = float4(border_col.rgb * border_col.a, border_col.a);
            body_pm = mix(body_pm, blend_over_premul(bord_pm, body_pm), border_t);
        }

        body_pm *= (shape_a * edge_fade_a);
    }

    float4 result = blend_over_premul(body_pm, drop_shadow_pm) * opacity;
    if (result.a <= 0.001) discard_fragment();
    return result;
}

// --- GPU Terminal CellGrid Pipeline (single instanced draw call) ---

struct CellVSOut {
    float4 position [[position]];
    float2 cell_local; // logical px inside cell
    float2 logical_pos;
    uint   cell_id;
};

vertex CellVSOut cell_vertex(
    uint vid [[vertex_id]],
    uint iid [[instance_id]],
    constant CellGridUniforms& u [[buffer(1)]]
) {
    uint col = iid % max(u.cols, 1u);
    uint row = iid / max(u.cols, 1u);
    float x0 = u.origin_x + float(col) * u.cell_w;
    float y0 = u.origin_y + float(row) * u.cell_h;
    float lx = (vid & 1u) != 0u ? u.cell_w : 0.0;
    float ly = (vid & 2u) != 0u ? u.cell_h : 0.0;
    float2 pos = float2(x0 + lx, y0 + ly);
    float2 ndc = float2(
        (pos.x / max(u.viewport_w, 1.0)) * 2.0 - 1.0,
        1.0 - (pos.y / max(u.viewport_h, 1.0)) * 2.0
    );
    CellVSOut out;
    out.position = float4(ndc, 0.0, 1.0);
    out.cell_local = float2(lx, ly);
    out.logical_pos = pos;
    out.cell_id = iid;
    return out;
}

fragment float4 cell_fragment(
    CellVSOut in [[stage_in]],
    device const CellGridEntry* cells [[buffer(0)]],
    constant CellGridUniforms& u [[buffer(1)]],
    texture2d<float> glyph_atlas [[texture(0)]],
    sampler linear_samp [[sampler(0)]]
) {
    if (in.logical_pos.x < u.clip_x || in.logical_pos.y < u.clip_y ||
        in.logical_pos.x > u.clip_x + u.clip_w || in.logical_pos.y > u.clip_y + u.clip_h) {
        discard_fragment();
    }

    CellGridEntry c = cells[in.cell_id];
    float4 fg = unpack_rgba8(c.fg_rgba);
    float4 bg = unpack_rgba8(c.bg_rgba);

    if ((c.flags & CELL_FLAG_CURSOR_BLOCK) != 0u) {
        float4 tmp = fg;
        fg = bg;
        bg = tmp;
    }

    float4 out_pm = float4(bg.rgb * bg.a, bg.a);

    // Sample glyph inside cell_local glyph_rect (off_x, off_y, w, h)
    float4 gr = c.glyph_rect;
    if (gr.z > 0.0 && gr.w > 0.0) {
        float2 guv = (in.cell_local - gr.xy) / gr.zw;
        if (guv.x >= 0.0 && guv.x <= 1.0 && guv.y >= 0.0 && guv.y <= 1.0) {
            float2 atlas_uv = mix(c.uv_rect.xy, c.uv_rect.zw, guv);
            float cov = glyph_atlas.sample(linear_samp, atlas_uv).r;
            if ((c.flags & CELL_FLAG_BOLD) != 0u) {
                cov = clamp(cov * 1.25, 0.0, 1.0);
            }
            float ga = cov * fg.a;
            out_pm = blend_over_premul(float4(fg.rgb * ga, ga), out_pm);
        }
    }

    // Decorations & non-block cursors
    if ((c.flags & CELL_FLAG_UNDERLINE) != 0u && in.cell_local.y >= u.cell_h - 2.0 && in.cell_local.y <= u.cell_h - 0.5) {
        out_pm = blend_over_premul(float4(fg.rgb * fg.a, fg.a), out_pm);
    }
    if ((c.flags & CELL_FLAG_STRIKETHROUGH) != 0u && abs(in.cell_local.y - u.cell_h * 0.5) <= 0.75) {
        out_pm = blend_over_premul(float4(fg.rgb * fg.a, fg.a), out_pm);
    }
    if ((c.flags & CELL_FLAG_CURSOR_BAR) != 0u && in.cell_local.x <= 2.0) {
        out_pm = blend_over_premul(float4(fg.rgb * fg.a, fg.a), out_pm);
    }
    if ((c.flags & CELL_FLAG_CURSOR_UNDER) != 0u && in.cell_local.y >= u.cell_h - 2.5) {
        out_pm = blend_over_premul(float4(fg.rgb * fg.a, fg.a), out_pm);
    }

    if (out_pm.a <= 0.001) discard_fragment();
    return out_pm;
}

// --- Compute 5-Mip Dual-Kawase Backdrop Pyramid (DPI-independent Frosted & Liquid Glass) ---

// 1:1 full-res sharp capture (canvas_tex -> backdrop mip 0)
kernel void backdrop_reduce(
    texture2d<float, access::read> src [[texture(0)]],
    texture2d<float, access::write> dst [[texture(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    if (gid.x >= dst.get_width() || gid.y >= dst.get_height()) return;
    uint sx = min(gid.x, src.get_width() - 1u);
    uint sy = min(gid.y, src.get_height() - 1u);
    dst.write(src.read(uint2(sx, sy)), gid);
}

// 13-tap energy-preserving CoD / Dual-Kawase bilinear downsample (mip k -> mip k+1, odd-dimension safe)
kernel void backdrop_blur_h(
    texture2d<float, access::sample> src [[texture(0)]],
    texture2d<float, access::write> dst [[texture(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    uint dw = dst.get_width();
    uint dh = dst.get_height();
    if (gid.x >= dw || gid.y >= dh) return;
    constexpr sampler s(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 uv = (float2(gid) + 0.5) / float2(float(dw), float(dh));
    float2 st = 1.0 / float2(float(max(src.get_width(), 1u)), float(max(src.get_height(), 1u)));

    float4 e = src.sample(s, uv);
    float4 f = src.sample(s, uv + float2(-0.5, -0.5) * st);
    float4 g = src.sample(s, uv + float2( 0.5, -0.5) * st);
    float4 h = src.sample(s, uv + float2(-0.5,  0.5) * st);
    float4 i = src.sample(s, uv + float2( 0.5,  0.5) * st);

    float4 b = src.sample(s, uv + float2( 0.0, -1.0) * st);
    float4 d = src.sample(s, uv + float2(-1.0,  0.0) * st);
    float4 j = src.sample(s, uv + float2( 1.0,  0.0) * st);
    float4 l = src.sample(s, uv + float2( 0.0,  1.0) * st);

    float4 a = src.sample(s, uv + float2(-1.0, -1.0) * st);
    float4 c = src.sample(s, uv + float2( 1.0, -1.0) * st);
    float4 k = src.sample(s, uv + float2(-1.0,  1.0) * st);
    float4 m = src.sample(s, uv + float2( 1.0,  1.0) * st);

    float4 sum = (f + g + h + i) * 0.125
               + e * 0.125
               + (b + d + j + l) * 0.0625
               + (a + c + k + m) * 0.03125;
    dst.write(sum, gid);
}

// 9-tap isotropic Dual-Kawase tent smooth filter (creamy ring-free polish on mip 2 before deep mips)
kernel void backdrop_blur_v(
    texture2d<float, access::sample> src [[texture(0)]],
    texture2d<float, access::write> dst [[texture(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    uint dw = dst.get_width();
    uint dh = dst.get_height();
    if (gid.x >= dw || gid.y >= dh) return;
    constexpr sampler s(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 inv = 1.0 / float2(float(dw), float(dh));
    float2 uv = (float2(gid) + 0.5) * inv;
    float2 r = inv * 1.15;

    float4 sum = src.sample(s, uv) * 0.25
               + (src.sample(s, uv + float2(-r.x, 0.0)) + src.sample(s, uv + float2(r.x, 0.0))
                + src.sample(s, uv + float2(0.0, -r.y)) + src.sample(s, uv + float2(0.0, r.y))) * 0.125
               + (src.sample(s, uv + float2(-r.x, -r.y)) + src.sample(s, uv + float2(r.x, -r.y))
                + src.sample(s, uv + float2(-r.x,  r.y)) + src.sample(s, uv + float2(r.x,  r.y))) * 0.0625;
    dst.write(sum, gid);
}

// --- Fullscreen Present Blit (offscreen canvas -> CAMetalLayer drawable) ---

struct PresentVSOut {
    float4 position [[position]];
    float2 uv;
};

vertex PresentVSOut present_vertex(uint vid [[vertex_id]]) {
    float2 pos[3] = {
        float2(-1.0, -1.0),
        float2( 3.0, -1.0),
        float2(-1.0,  3.0)
    };
    PresentVSOut out;
    out.position = float4(pos[vid], 0.0, 1.0);
    out.uv = pos[vid] * 0.5 + 0.5;
    out.uv.y = 1.0 - out.uv.y;
    return out;
}

fragment float4 present_fragment(
    PresentVSOut in [[stage_in]],
    texture2d<float> canvas_tex [[texture(0)]],
    sampler nearest_samp [[sampler(0)]]
) {
    return canvas_tex.sample(nearest_samp, in.uv);
}
