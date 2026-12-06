#include <metal_stdlib>
using namespace metal;

struct Particle {
    float2 pos;   // normalized [0..1, 0..1]
    float2 vel;   // normalized units / sec
    float  life;
    float  mass;
    float  hue;
    float  pad;
};

struct SimUniforms {
    float dt;
    float time_s;
    uint  mode;          // 0=Vortex Nebula, 1=Fluid Fountain, 2=Attractor Galaxy, 3=Dipole Flow
    uint  count;
    float gravity;       // -1..2
    float swirl;         // 0..3
    float damping;       // 0.90..0.999
    float glow;          // 0.3..3.0
    float brush_x;       // normalized 0..1
    float brush_y;       // normalized 0..1
    float brush_radius;  // normalized
    float brush_strength;
    uint  brush_mode;    // 0=none, 1=attract, 2=repel, 3=vortex, 4=emit
    uint  obstacle_count;
    uint  tex_w;
    uint  tex_h;
    float4 obstacles[12]; // (cx, cy, radius, kind: 0=circle, 1=box)
};

static inline float3 hsv_palette(float h, uint mode) {
    if (mode == 0u) {
        // Vortex Nebula: electric cyan -> cobalt -> violet -> magenta
        float3 a = float3(0.42, 0.35, 0.62);
        float3 b = float3(0.48, 0.42, 0.38);
        float3 d = float3(0.05, 0.25, 0.58);
        return clamp(a + b * cos(6.28318 * (h + d)), 0.05, 1.0);
    } else if (mode == 1u) {
        // 2D Fluid Fountain: deep azure -> turquoise -> luminous aqua foam
        float t = clamp(h, 0.0, 1.0);
        return mix(float3(0.06, 0.34, 0.95), mix(float3(0.08, 0.82, 0.92), float3(0.85, 0.98, 1.0), smoothstep(0.55, 1.0, t)), smoothstep(0.0, 0.65, t));
    } else if (mode == 2u) {
        // Attractor Galaxy: warm gold core -> rose -> indigo outer arms
        float3 a = float3(0.58, 0.42, 0.48);
        float3 b = float3(0.42, 0.38, 0.46);
        float3 d = float3(0.95, 0.14, 0.42);
        return clamp(a + b * cos(6.28318 * (h + d)), 0.06, 1.0);
    } else {
        // Dipole Flow: emerald -> cyan -> amber highlights
        float3 a = float3(0.32, 0.56, 0.48);
        float3 b = float3(0.42, 0.40, 0.42);
        float3 d = float3(0.28, 0.05, 0.52);
        return clamp(a + b * cos(6.28318 * (h + d)), 0.05, 1.0);
    }
}

static inline float hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}

kernel void fysik_clear_accum(
    device uint* accum [[buffer(0)]],
    constant SimUniforms& u [[buffer(1)]],
    uint gid [[thread_position_in_grid]]
) {
    uint total = u.tex_w * u.tex_h * 3u;
    if (gid < total) {
        accum[gid] = 0u;
    }
}

kernel void fysik_step_and_splat(
    device Particle* particles [[buffer(0)]],
    device atomic_uint* accum [[buffer(1)]],
    constant SimUniforms& u [[buffer(2)]],
    uint gid [[thread_position_in_grid]]
) {
    if (gid >= u.count) return;
    Particle p = particles[gid];
    float dt = clamp(u.dt, 0.001, 0.033);
    float aspect = float(u.tex_w) / max(float(u.tex_h), 1.0);

    float2 acc = float2(0.0);

    if (u.mode == 0u) {
        // Mode 0: Dual-core Vortex Nebula with curl swirl
        float2 c1 = float2(0.43 + 0.05 * cos(u.time_s * 0.45), 0.50 + 0.04 * sin(u.time_s * 0.55));
        float2 c2 = float2(0.60 - 0.04 * cos(u.time_s * 0.35), 0.46 - 0.05 * sin(u.time_s * 0.40));
        float2 d1 = c1 - p.pos;
        d1.x *= aspect;
        float r1 = max(length(d1), 0.04);
        float2 dir1 = d1 / r1;
        float2 tang1 = float2(-dir1.y, dir1.x);
        acc += dir1 * (0.42 / (r1 + 0.12)) + tang1 * (0.65 * u.swirl / (r1 + 0.16));

        float2 d2 = c2 - p.pos;
        d2.x *= aspect;
        float r2 = max(length(d2), 0.05);
        float2 dir2 = d2 / r2;
        float2 tang2 = float2(dir2.y, -dir2.x);
        acc += dir2 * (0.28 / (r2 + 0.18)) + tang2 * (0.48 * u.swirl / (r2 + 0.22));
        acc.y += u.gravity * 0.15;
    } else if (u.mode == 1u) {
        // Mode 1: 2D Fluid Fountain with twin floor jets + gravity
        acc.y += 0.85 * max(u.gravity, 0.25);
        // Gentle curl turbulence
        acc.x += sin(p.pos.y * 14.0 + u.time_s * 2.0) * 0.14 * u.swirl;
        p.life -= dt * 0.22;
        if (p.life <= 0.0) {
            float seed = float(gid) * 0.0137 + u.time_s * 7.13;
            float side = (gid & 1u) == 0u ? 0.34 : 0.62;
            p.pos = float2(side + (hash11(seed) - 0.5) * 0.04, 0.92);
            float spread = (hash11(seed + 19.7) - 0.5) * 0.36;
            p.vel = float2(spread + ((gid & 1u) == 0u ? 0.16 : -0.16), -0.82 - hash11(seed + 41.3) * 0.42);
            p.life = 0.75 + hash11(seed + 7.1) * 0.5;
        }
    } else if (u.mode == 2u) {
        // Mode 2: 3-Body Attractor Galaxy
        float2 wells[3] = {
            float2(0.48, 0.50),
            float2(0.48 + 0.20 * cos(u.time_s * 0.5), 0.50 + 0.20 * sin(u.time_s * 0.5)),
            float2(0.48 - 0.18 * cos(u.time_s * 0.7 + 1.4), 0.50 - 0.18 * sin(u.time_s * 0.7 + 1.4))
        };
        float masses[3] = { 0.55, 0.22, 0.18 };
        for (int wi = 0; wi < 3; wi++) {
            float2 d = wells[wi] - p.pos;
            d.x *= aspect;
            float r = max(length(d), 0.045);
            float2 dir = d / r;
            float2 tang = float2(-dir.y, dir.x);
            acc += dir * (masses[wi] / (r * r + 0.05)) + tang * (0.28 * u.swirl / (r + 0.14));
        }
    } else {
        // Mode 3: Electromagnetic Dipole Curl Flow
        float ang = sin(p.pos.x * 7.5 + u.time_s * 0.8) * 3.14159 + cos(p.pos.y * 6.5 - u.time_s * 0.6) * 2.4;
        acc += float2(cos(ang), sin(ang)) * (0.65 * max(u.swirl, 0.4));
        acc += (float2(0.48, 0.50) - p.pos) * 0.35;
    }

    // Live interactive force brush
    if (u.brush_mode != 0u && u.brush_radius > 0.001) {
        float2 bd = float2(u.brush_x, u.brush_y) - p.pos;
        bd.x *= aspect;
        float br = length(bd);
        if (br < u.brush_radius) {
            float falloff = 1.0 - br / u.brush_radius;
            float2 bdir = bd / max(br, 1e-4);
            if (u.brush_mode == 1u) {
                acc += bdir * (u.brush_strength * 2.4 * falloff);
            } else if (u.brush_mode == 2u) {
                acc -= bdir * (u.brush_strength * 3.2 * falloff);
            } else if (u.brush_mode == 3u) {
                acc += float2(-bdir.y, bdir.x) * (u.brush_strength * 3.0 * falloff);
            }
        }
    }

    // Semi-implicit Euler integration
    p.vel = (p.vel + acc * dt) * pow(u.damping, dt * 60.0);
    float spd = length(p.vel);
    if (spd > 1.8) p.vel *= (1.8 / spd);
    p.pos += p.vel * float2(1.0 / aspect, 1.0) * dt;

    // Soft viewport boundary bounce
    if (p.pos.x < 0.01) { p.pos.x = 0.01; p.vel.x = abs(p.vel.x) * 0.72; }
    if (p.pos.x > 0.99) { p.pos.x = 0.99; p.vel.x = -abs(p.vel.x) * 0.72; }
    if (p.pos.y < 0.02) { p.pos.y = 0.02; p.vel.y = abs(p.vel.y) * 0.72; }
    if (p.pos.y > 0.98) { p.pos.y = 0.98; p.vel.y = -abs(p.vel.y) * 0.65; }

    // Live SDF Obstacle reflection (up to 12 obstacles!)
    uint oc = min(u.obstacle_count, 12u);
    for (uint oi = 0u; oi < oc; oi++) {
        float4 ob = u.obstacles[oi];
        float2 od = p.pos - ob.xy;
        od.x *= aspect;
        float r = max(ob.z, 0.02);
        float dist = length(od);
        if (dist < r) {
            float2 n = od / max(dist, 1e-4);
            float2 pushed = ob.xy + float2(n.x / aspect, n.y) * (r + 0.002);
            p.pos = pushed;
            float vn = dot(p.vel, n);
            if (vn < 0.0) {
                p.vel = p.vel - 1.75 * vn * n;
            }
        }
    }

    particles[gid] = p;

    // HDR atomic RGB splat into accumulation buffer
    int px = int(p.pos.x * float(u.tex_w));
    int py = int(p.pos.y * float(u.tex_h));
    if (px >= 1 && px < int(u.tex_w) - 1 && py >= 1 && py < int(u.tex_h) - 1) {
        float h = fract(p.hue + spd * 0.42);
        float3 col = hsv_palette(h, u.mode);
        float energy = (26.0 + spd * 44.0) * u.glow;
        uint r_add = uint(col.r * energy);
        uint g_add = uint(col.g * energy);
        uint b_add = uint(col.b * energy);
        uint base = (uint(py) * u.tex_w + uint(px)) * 3u;
        atomic_fetch_add_explicit(&accum[base],      r_add, memory_order_relaxed);
        atomic_fetch_add_explicit(&accum[base + 1u], g_add, memory_order_relaxed);
        atomic_fetch_add_explicit(&accum[base + 2u], b_add, memory_order_relaxed);
    }
}

static inline float3 aces_tonemap(float3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

kernel void fysik_resolve_hdr(
    device const uint* accum [[buffer(0)]],
    texture2d<float, access::write> out_tex [[texture(0)]],
    constant SimUniforms& u [[buffer(1)]],
    uint2 gid [[thread_position_in_grid]]
) {
    if (gid.x >= u.tex_w || gid.y >= u.tex_h) return;
    float2 uv = (float2(gid) + 0.5) / float2(float(u.tex_w), float(u.tex_h));

    // Deep cosmic backdrop gradient
    float2 ctr = uv - float2(0.48, 0.50);
    float rad = length(ctr);
    float3 bg = mix(float3(0.035, 0.045, 0.085), float3(0.012, 0.014, 0.028), clamp(rad * 1.4, 0.0, 1.0));

    // 3x3 micro-bloom gather from HDR accumulation buffer for luminous glow
    uint cx = gid.x;
    uint cy = gid.y;
    float3 hdr = float3(0.0);
    for (int dy = -1; dy <= 1; dy++) {
        uint sy = uint(clamp(int(cy) + dy, 0, int(u.tex_h) - 1));
        for (int dx = -1; dx <= 1; dx++) {
            uint sx = uint(clamp(int(cx) + dx, 0, int(u.tex_w) - 1));
            float w = (dx == 0 && dy == 0) ? 1.0 : ((dx == 0 || dy == 0) ? 0.42 : 0.20);
            uint base = (sy * u.tex_w + sx) * 3u;
            hdr += float3(float(accum[base]), float(accum[base + 1u]), float(accum[base + 2u])) * (w / 240.0);
        }
    }

    // Subtle glowing SDF obstacle energy fields
    float aspect = float(u.tex_w) / max(float(u.tex_h), 1.0);
    uint oc = min(u.obstacle_count, 12u);
    for (uint oi = 0u; oi < oc; oi++) {
        float4 ob = u.obstacles[oi];
        float2 od = uv - ob.xy;
        od.x *= aspect;
        float d = length(od) - ob.z;
        float ring = exp(-abs(d) * 95.0);
        float fill = (1.0 - smoothstep(-0.004, 0.004, d)) * 0.35;
        bg += float3(0.18, 0.55, 0.95) * (ring * 0.85) + float3(0.05, 0.12, 0.24) * fill;
    }

    float3 rgb = aces_tonemap(bg + hdr);
    out_tex.write(float4(rgb, 1.0), gid);
}
