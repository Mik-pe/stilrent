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
    uint   pad0;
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

// High-precision GPU cubic Bezier distance (20-segment polyline + local refinement)
static inline float sd_cubic_bezier(float2 p, float2 p0, float2 p1, float2 p2, float2 p3) {
    const int STEPS = 20;
    float min_d = 1e9;
    float best_t = 0.0;
    float2 prev = p0;
    for (int i = 1; i <= STEPS; i++) {
        float t = float(i) / float(STEPS);
        float2 cur = eval_cubic_bezier(p0, p1, p2, p3, t);
        float d = sd_segment(p, prev, cur);
        if (d < min_d) {
            min_d = d;
            best_t = (float(i) - 0.5) / float(STEPS);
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
        float d0 = sd_segment(p, a, m);
        float d1 = sd_segment(p, m, b);
        if (d0 < d1) {
            min_d = min(min_d, d0);
            best_t = 0.5 * (t_lo + best_t);
        } else {
            min_d = min(min_d, d1);
            best_t = 0.5 * (best_t + t_hi);
        }
        dt *= 0.5;
    }
    return min_d;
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
            return mix(prev_c, cur_c, clamp((t - prev_t) / span, 0.0, 1.0));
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

    float x0 = b.x - pad_l;
    float y0 = b.y - pad_t;
    float x1 = b.x + b.z + pad_r;
    float y1 = b.y + b.w + pad_b;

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

    // 4. Circle
    if (inst.kind == SDF_KIND_CIRCLE) {
        float2 half_sz = inst.bounds.zw * 0.5;
        float2 p = pos - (inst.bounds.xy + half_sz);
        float rad = min(half_sz.x, half_sz.y);
        float d = length(p) - rad;
        float outer_a = 1.0 - smoothstep(-aa, aa, d);
        if (outer_a <= 0.001) discard_fragment();
        float4 col = inst.fill_color;
        float bw = inst.params.x;
        if (bw > 0.0 && inst.border_color.a > 0.0) {
            float border_t = smoothstep(-bw - aa, -bw + aa, d);
            float4 fill_pm = float4(col.rgb * col.a, col.a);
            float4 bord_pm = float4(inst.border_color.rgb * inst.border_color.a, inst.border_color.a);
            float4 mixed = mix(fill_pm, bord_pm, border_t);
            return mixed * (outer_a * opacity);
        }
        float a = col.a * outer_a * opacity;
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

    // 5b. Smooth anti-aliased vertical-gradient Area Slice trapezoid (seamless across adjacent spline slices)
    if (inst.kind == SDF_KIND_AREA_SLICE) {
        float x0 = inst.radii.x;
        float y_top0 = inst.radii.y;
        float x1 = inst.radii.z;
        float y_top1 = inst.radii.w;
        float y_bottom = inst.uv_or_aux.x;
        // Half-open horizontal bounds eliminate double-blended seams between consecutive slices
        if (pos.x < x0 || pos.x >= x1) discard_fragment();
        float dx = max(x1 - x0, 1e-4);
        float t = clamp((pos.x - x0) / dx, 0.0, 1.0);
        float y_top = mix(y_top0, y_top1, t);
        float slope = (y_top1 - y_top0) / dx;
        float inv_norm = rsqrt(1.0 + slope * slope);

        float cov_top = 0.0;
        float cov_bot = 0.0;
        float grad_t = 0.0;
        if (y_bottom >= y_top) {
            // Standard downward fill (y_top -> y_bottom)
            float d_top = (y_top - pos.y) * inv_norm;
            float d_bot = pos.y - y_bottom;
            cov_top = 1.0 - smoothstep(-aa, aa, d_top);
            cov_bot = 1.0 - smoothstep(-aa, aa, d_bot);
            grad_t = clamp((pos.y - y_top) / max(y_bottom - y_top, 1.0), 0.0, 1.0);
        } else {
            // Upward fill for negative chart regions below baseline (y_bottom -> y_top)
            float d_top = (pos.y - y_top) * inv_norm;
            float d_bot = y_bottom - pos.y;
            cov_top = 1.0 - smoothstep(-aa, aa, d_top);
            cov_bot = 1.0 - smoothstep(-aa, aa, d_bot);
            grad_t = clamp((y_top - pos.y) / max(y_top - y_bottom, 1.0), 0.0, 1.0);
        }
        float mask = cov_top * cov_bot;
        if (mask <= 0.001) discard_fragment();
        float4 col = mix(inst.fill_color, inst.border_color, grad_t);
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

    // 6. GPU Cubic Bezier curve
    if (inst.kind == SDF_KIND_CUBIC_BEZIER) {
        float d = sd_cubic_bezier(pos, inst.radii.xy, inst.radii.zw, inst.uv_or_aux.xy, inst.uv_or_aux.zw) - inst.params.x * 0.5;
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

    // Decode extras in exact ascending flag-bit order (src/scene/types.ddr)
    uint cur = inst.extra_offset;
    if ((inst.flags & SDF_FLAG_LINEAR_GRADIENT) != 0u) {
        float4 hdr = extras[cur++];
        uint cnt = uint(hdr.z);
        float2 dir = hdr.xy;
        float2 uv_c = clamp(in.local_uv, 0.0, 1.0) - float2(0.5);
        float proj = dot(uv_c, dir) + 0.5;
        fill_col = sample_gradient_stops(extras, cur, cnt, clamp(proj, 0.0, 1.0));
        cur += cnt * 2u;
    }
    if ((inst.flags & SDF_FLAG_RADIAL_GRADIENT) != 0u) {
        float4 hdr = extras[cur++];
        uint cnt = uint(hdr.w);
        float2 uv = clamp(in.local_uv, 0.0, 1.0);
        float dist = length(uv - hdr.xy) / max(hdr.z, 1e-4);
        fill_col = sample_gradient_stops(extras, cur, cnt, clamp(dist, 0.0, 1.0));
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
        } else if (pkind >= 2.5) {
            // Grid
            float2 g = abs(fract(pos / pscale + 0.5) - 0.5) * pscale;
            float gd = min(g.x, g.y) - 0.5;
            pat_mask = (1.0 - smoothstep(-aa, aa, gd)) * pint * pat_c.a;
            fill_col.rgb = mix(fill_col.rgb, pat_c.rgb, pat_mask);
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
            float2 base_uv = pos / float2(max(u.viewport_w, 1.0), max(u.viewport_h, 1.0));
            // Estimate inward edge normal from SDF gradient for Fresnel refraction
            float2 n_grad = normalize(p / max(half_sz, float2(1.0)) + float2(1e-5));
            float edge_band = smoothstep(-28.0, 0.0, d);
            float refr_px = glass_p0.z * 14.0 * edge_band;
            float2 uv_off = (n_grad * refr_px) / float2(max(u.viewport_w, 1.0), max(u.viewport_h, 1.0));

            float disp = glass_p0.w * 4.0 * edge_band / max(u.viewport_w, 1.0);
            float3 bg;
            if (disp > 0.0001) {
                bg.r = backdrop_tex.sample(linear_samp, clamp(base_uv - uv_off + n_grad * disp, 0.002, 0.998)).r;
                bg.g = backdrop_tex.sample(linear_samp, clamp(base_uv - uv_off, 0.002, 0.998)).g;
                bg.b = backdrop_tex.sample(linear_samp, clamp(base_uv - uv_off - n_grad * disp, 0.002, 0.998)).b;
            } else {
                bg = backdrop_tex.sample(linear_samp, clamp(base_uv - uv_off, 0.002, 0.998)).rgb;
            }
            // Saturation boost
            float luma = dot(bg, float3(0.2126, 0.7152, 0.0722));
            bg = clamp(mix(float3(luma), bg, glass_p0.y), 0.0, 1.0);

            // Tint & specular Fresnel rim highlight (stronger along top edge)
            float3 tinted = mix(bg, glass_tint.rgb, clamp(glass_tint.a, 0.0, 1.0));
            float rim_band = smoothstep(-2.5, -0.3, d) * (1.0 - smoothstep(-0.3, 0.5, d));
            float top_bias = clamp(0.65 - 0.35 * (p.y / max(half_sz.y, 1.0)), 0.3, 1.0);
            float3 glass_rgb = clamp(tinted + glass_rim.rgb * (glass_rim.a * rim_band * top_bias), 0.0, 1.0);
            body_pm = float4(glass_rgb, 1.0);
        } else {
            body_pm = float4(fill_col.rgb * fill_col.a, fill_col.a);
        }

        // Composite inner shadow inside body
        if (inner_shadow_pm.a > 0.001) {
            body_pm = blend_over_premul(inner_shadow_pm, body_pm);
        }

        // Crisp inner border stroke
        float bw = inst.params.x;
        if (bw > 0.0 && border_col.a > 0.0) {
            float border_t = smoothstep(-bw - aa, -bw + aa, d);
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

// --- Compute Backdrop Reduce & Separable Gaussian Blur (for Frosted / Liquid Glass) ---

kernel void backdrop_reduce(
    texture2d<float, access::read> src [[texture(0)]],
    texture2d<float, access::write> dst [[texture(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    if (gid.x >= dst.get_width() || gid.y >= dst.get_height()) return;
    uint2 s = gid * 2u;
    uint sw = src.get_width() - 1u;
    uint sh = src.get_height() - 1u;
    float4 c0 = src.read(uint2(min(s.x, sw),      min(s.y, sh)));
    float4 c1 = src.read(uint2(min(s.x + 1u, sw), min(s.y, sh)));
    float4 c2 = src.read(uint2(min(s.x, sw),      min(s.y + 1u, sh)));
    float4 c3 = src.read(uint2(min(s.x + 1u, sw), min(s.y + 1u, sh)));
    dst.write((c0 + c1 + c2 + c3) * 0.25, gid);
}

// 9-tap separable Gaussian weights (sigma ~ 3.0 on half-res; 2 passes gives rich macOS blur)
constant float GAUSS_W[5] = { 0.204164, 0.180174, 0.123832, 0.066282, 0.027631 };

kernel void backdrop_blur_h(
    texture2d<float, access::sample> src [[texture(0)]],
    texture2d<float, access::write> dst [[texture(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    uint w = dst.get_width();
    uint h = dst.get_height();
    if (gid.x >= w || gid.y >= h) return;
    constexpr sampler s(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 inv = float2(1.0 / float(w), 1.0 / float(h));
    float2 uv = (float2(gid) + 0.5) * inv;
    float4 sum = src.sample(s, uv) * GAUSS_W[0];
    for (int i = 1; i < 5; i++) {
        float off = float(i) * 1.5 * inv.x;
        sum += src.sample(s, uv + float2(off, 0.0)) * GAUSS_W[i];
        sum += src.sample(s, uv - float2(off, 0.0)) * GAUSS_W[i];
    }
    dst.write(sum, gid);
}

kernel void backdrop_blur_v(
    texture2d<float, access::sample> src [[texture(0)]],
    texture2d<float, access::write> dst [[texture(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    uint w = dst.get_width();
    uint h = dst.get_height();
    if (gid.x >= w || gid.y >= h) return;
    constexpr sampler s(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 inv = float2(1.0 / float(w), 1.0 / float(h));
    float2 uv = (float2(gid) + 0.5) * inv;
    float4 sum = src.sample(s, uv) * GAUSS_W[0];
    for (int i = 1; i < 5; i++) {
        float off = float(i) * 1.5 * inv.y;
        sum += src.sample(s, uv + float2(0.0, off)) * GAUSS_W[i];
        sum += src.sample(s, uv - float2(0.0, off)) * GAUSS_W[i];
    }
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
