import { SHADOW_BOUNCE, SHADOW_MIN, TOP_HEMI_TINT } from './lighting';

/** GLSL ES 3.00 programs for the WebGL2 backend. */

/** Compact 20-byte vertex (see mesh/vertex.ts), decoded once per vertex. */
const COMMON_VS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location = 0) in vec2 aXZ;
layout(location = 1) in uint aYFlags;
layout(location = 2) in vec4 aColor;
layout(location = 3) in vec2 aLight;
layout(location = 4) in float aLayer;
layout(location = 5) in uint aUV;
uniform vec3 uOffset;
uniform sampler2D uAffine;
/** Blocks per packed x/z unit: 1 for superchunks, the span (8 / 16) for merged macro tiles. Y is never scaled. */
uniform float uUnitScale;
vec3 vertexPos() {
  return vec3((aXZ.x / 256.0 - 32.0) * uUnitScale, float(aYFlags & 0xFFFFFu) / 256.0 - 2048.0, (aXZ.y / 256.0 - 32.0) * uUnitScale);
}
int vertexFlags() { return int((aYFlags >> 20u) & 0xFFu); }
float vertexEmission() { return float(aYFlags >> 28u) / 15.0; }
/** Direct sprite uv, or tile (s, t) plus its sprite affine A + fract(s)·B + fract(t)·C. */
vec2 vertexUV(int flags, out vec4 tileAB, out vec2 tileC) {
  if ((flags & 8) != 0) {
    int id = int(aUV >> 22u);
    tileAB = texelFetch(uAffine, ivec2(id * 2, 0), 0) / 32.0;
    tileC = texelFetch(uAffine, ivec2(id * 2 + 1, 0), 0).xy / 32.0;
    return vec2(float(aUV & 2047u), float((aUV >> 11u) & 2047u)) / 16.0;
  }
  tileAB = vec4(0.0);
  tileC = vec2(0.0);
  return vec2(float(aUV & 65535u), float(aUV >> 16u)) / 4096.0 - 8.0;
}
`;

const DIR_NORMAL = /* glsl */ `
vec3 dirNormal(int d) {
  if (d == 0) return vec3(0.0, -1.0, 0.0);
  if (d == 1) return vec3(0.0, 1.0, 0.0);
  if (d == 2) return vec3(0.0, 0.0, -1.0);
  if (d == 3) return vec3(0.0, 0.0, 1.0);
  if (d == 4) return vec3(-1.0, 0.0, 0.0);
  if (d == 5) return vec3(1.0, 0.0, 0.0);
  return vec3(0.0, 1.0, 0.0);
}
`;

export const MAIN_VS =
  COMMON_VS +
  DIR_NORMAL +
  /* glsl */ `
uniform mat4 uViewProj;
uniform mat4 uShadowMat;
/** Shared with the fragment stage: the shadow projection is only worth computing where it is sampled. */
uniform float uShadowOn;
uniform float uMacro;
out vec2 vUV;
flat out vec4 vTileAB;
flat out vec2 vTileC;
flat out float vLayer;
out vec4 vColor;
out vec2 vLight;
flat out float vEmission;
flat out int vFlags;
out vec3 vRel;
out vec4 vShadowPos;
void main() {
  vec3 rel = vertexPos() + uOffset;
  vRel = rel;
  gl_Position = uViewProj * vec4(rel, 1.0);
  vFlags = vertexFlags();
  vUV = vertexUV(vFlags, vTileAB, vTileC);
  vLayer = aLayer;
  vColor = aColor;
  vLight = aLight;
  vEmission = vertexEmission();
  // The fragment stage reads vShadowPos only for shadowed detail geometry (never with shadows off or on macro
  // tiles), so every other vertex skips the normal offset and the 4×4 transform.
  if (uShadowOn > 0.5 && uMacro < 0.5) {
    vec3 n = dirNormal(vFlags & 7);
    vShadowPos = uShadowMat * vec4(rel + n * 0.04, 1.0);
  } else {
    vShadowPos = vec4(0.0, 0.0, 0.0, 1.0);
  }
}
`;

export const MAIN_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp sampler2DShadow;
${DIR_NORMAL}
uniform sampler2DArray uTex;
uniform sampler2DShadow uShadow;
uniform int uPass;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uAmbient;
uniform vec3 uBlockColor;
uniform float uSkyless;
uniform vec3 uFogColor;
uniform vec2 uFog;
uniform float uShadowOn;
uniform float uShadowTexel;
/** Macro pass: discard where a resident detail superchunk (bit set in the 32×32 window) already draws. */
uniform float uMacro;
uniform uint uMask[32];
/** Packed 4-bit detail coverage steps (steps - 1 in 0..15) per mask cell for complementary Bayer crossfades. */
uniform uvec4 uFadeMask[32];
/** Mask window origin relative to the eye (blocks). */
uniform vec2 uMaskOrigin;
/** Screen-space Bayer crossfade window [minStep, maxStep) in 0..16; steady state is (0, 16). */
uniform ivec2 uFadeSteps;
/** Global 3D terrain opacity over the 2D overview, in Bayer steps (16 = opaque). */
uniform int uTerrainSteps;
/** Direction to the viewpoint from an eye-relative point p: normalize(xyz - w · p). Perspective: (0, 0, 0, 1). */
uniform vec4 uViewpoint;
/** Horizon mist emergence factor (0 = horizon mist, 1 = normal fog). */
uniform float uFogEmerge;
in vec2 vUV;
flat in vec4 vTileAB;
flat in vec2 vTileC;
flat in float vLayer;
in vec4 vColor;
in vec2 vLight;
flat in float vEmission;
flat in int vFlags;
in vec3 vRel;
in vec4 vShadowPos;
out vec4 outColor;

float lightCurve(float l) {
  float x = l / (3.2 - 2.2 * l);
  return mix(x, l, 0.38);
}

/** 4×4 Bayer ordered-dither threshold (0..15) in O(1) bit ops — exact integer partition for crossfades. */
int bayer4(ivec2 p) {
  int x = p.x & 3;
  int y = p.y & 3;
  int q = x ^ y;
  return ((q & 1) << 3) | ((y & 1) << 2) | (q & 2) | ((y & 2) >> 1);
}

int detailStepsAt(vec2 p) {
  vec2 c = floor(p / 64.0);
  if (c.x < 0.0 || c.y < 0.0 || c.x > 31.0 || c.y > 31.0) return 0;
  int cx = int(c.x);
  int cy = int(c.y);
  if (((uMask[cy] >> uint(cx)) & 1u) == 0u) return 0;
  uvec4 row = uFadeMask[cy];
  int w = cx >> 3;
  uint word = w == 0 ? row.x : w == 1 ? row.y : w == 2 ? row.z : row.w;
  return int((word >> uint((cx & 7) * 4)) & 15u) + 1;
}

/** Strictly inside the detail area (boundary walls of the macro surface stay to seal the seam). */
int underDetailSteps(vec2 p) {
  const float e = 0.04;
  int s = detailStepsAt(p + vec2(-e, -e));
  if (s == 0) return 0;
  s = min(s, detailStepsAt(p + vec2(e, -e)));
  if (s == 0) return 0;
  s = min(s, detailStepsAt(p + vec2(-e, e)));
  if (s == 0) return 0;
  return min(s, detailStepsAt(p + vec2(e, e)));
}

float shadeOf(int d) {
  if (d == 0) return 0.5;
  if (d == 1) return 1.0;
  if (d == 2 || d == 3) return 0.8;
  if (d == 4 || d == 5) return 0.6;
  return 1.0;
}

float shadowFactor(vec3 n) {
  if (uShadowOn < 0.5) return 1.0;
  vec3 p = vShadowPos.xyz / vShadowPos.w * 0.5 + 0.5;
  if (p.x <= 0.001 || p.x >= 0.999 || p.y <= 0.001 || p.y >= 0.999 || p.z <= 0.0 || p.z >= 1.0) return 1.0;
  float ndl = max(dot(n, uSunDir), 0.0);
  // Depth error grows with the texel footprint: scale the bias by it (exactly 1.0 for the 2048² ultra map,
  // 2.0 for the 1024² fancy map), so the smaller map shows no acne on slopes.
  float bias = (0.00006 + 0.00018 * (1.0 - ndl)) * (uShadowTexel * 2048.0);
  float z = p.z - bias;
  float s = 0.0;
  if (uShadowOn > 1.5) {
    // Ultra: full 3x3 hardware PCF (9 taps).
    float spread = uShadowTexel * 1.25;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        s += texture(uShadow, vec3(p.xy + vec2(float(x), float(y)) * spread, z));
      }
    }
    s /= 9.0;
  } else {
    // Fancy: 4-tap rotated hardware bilinear PCF (55% fewer taps, virtually identical softness).
    float o = uShadowTexel * 0.85;
    s += texture(uShadow, vec3(p.xy + vec2(-o, -o * 0.45), z));
    s += texture(uShadow, vec3(p.xy + vec2( o,  o * 0.45), z));
    s += texture(uShadow, vec3(p.xy + vec2(-o * 0.45,  o), z));
    s += texture(uShadow, vec3(p.xy + vec2( o * 0.45, -o), z));
    s *= 0.25;
  }
  // fade out toward the shadow frustum border
  vec2 e = min(p.xy, 1.0 - p.xy);
  float edge = smoothstep(0.0, 0.06, min(e.x, e.y));
  return mix(1.0, s, edge);
}

void main() {
  int bayer = -1;
  if (uMacro > 0.5) {
    int ds = underDetailSteps(vRel.xz - uMaskOrigin);
    if (ds >= 16) discard;
    if (ds > 0) {
      bayer = bayer4(ivec2(gl_FragCoord.xy));
      if (bayer < ds) discard;
    }
  }
  if (uFadeSteps.x > 0 || uFadeSteps.y < 16) {
    if (bayer < 0) bayer = bayer4(ivec2(gl_FragCoord.xy));
    if (bayer < uFadeSteps.x || bayer >= uFadeSteps.y) discard;
  }
  if (uTerrainSteps < 16) {
    if (bayer < 0) bayer = bayer4(ivec2(gl_FragCoord.xy));
    if (bayer >= uTerrainSteps) discard;
  }
  int flags = vFlags;
  vec2 uv;
  vec2 gx;
  vec2 gy;
  if ((flags & 8) != 0) {
    vec2 st = vUV;
    vec2 A = vTileAB.xy;
    vec2 B = vTileAB.zw;
    vec2 C = vTileC;
    uv = A + fract(st.x) * B + fract(st.y) * C;
    vec2 sx = dFdx(st);
    vec2 sy = dFdy(st);
    gx = sx.x * B + sx.y * C;
    gy = sy.x * B + sy.y * C;
  } else {
    uv = vUV;
    gx = dFdx(uv);
    gy = dFdy(uv);
  }
  vec4 tex = textureGrad(uTex, vec3(uv, vLayer), gx, gy);
  bool water = (flags & 16) != 0;
  if ((flags & 64) != 0 || uPass == 0) tex.a = 1.0;
  if (uPass == 1 && tex.a < 0.4) discard;
  vec3 albedo = tex.rgb * vColor.rgb;
  float ao = vColor.a;
  int dir = flags & 7;
  vec3 n = dirNormal(dir);
  float shade = ((flags & 128) != 0) ? 1.0 : shadeOf(dir);

  float sky = mix(lightCurve(vLight.x), 1.0, uSkyless);
  float blk = lightCurve(vLight.y);
  float ndl = (dir == 7) ? 0.6 : max(dot(n, uSunDir), 0.0);
  // Macro tiles sit outside the near shadow caster frustum: skip shadow projection & PCF completely.
  float sh = (ndl > 0.0 && uMacro < 0.5) ? shadowFactor(n) : 1.0;
  // Hemisphere fill: cool sky bounce on top faces, subtle warm ground bounce on sides/undersides.
  vec3 hemiTint = mix(vec3(1.03, 0.99, 0.94), vec3(${TOP_HEMI_TINT.join(', ')}), n.y * 0.5 + 0.5);
  float dirShade = mix(0.68, 1.0, shade);
  vec3 amb = uAmbient * hemiTint * dirShade;
  vec3 sunDirect = uSunColor * ndl * sh * smoothstep(0.3, 0.88, vLight.x + uSkyless);
  // Keep deep/overhang shadows readable like in-game brightness + shader bounce, never crushed pure black.
  vec3 shadowFloor = max(amb * ${SHADOW_BOUNCE}, vec3(${SHADOW_MIN.join(', ')}));
  vec3 skyLight = max(sky * amb, shadowFloor) + sky * sunDirect;
  // Torches / lamps / windows: warm, slightly boosted so lit buildings read clearly at night.
  vec3 blockLight = blk * uBlockColor * (0.68 + 0.32 * shade) * 1.15;
  vec3 lighting = skyLight + blockLight * (1.0 - 0.5 * clamp(length(skyLight) * 0.65, 0.0, 1.0));
  float softAo = mix(1.0, ao, 0.62);
  vec3 color = albedo * lighting * softAo;
  if ((flags & 32) != 0 || vEmission > 0.0) color = max(color, albedo * max(vEmission, 0.85));
  // Gentle highlight roll-off so sunlit snow/white blocks stay crisp without washing out.
  color = color / (1.0 + max(color - vec3(0.85), vec3(0.0)) * 0.38);

  float alpha = tex.a;
  if (uPass == 2 && water) {
    alpha = mix(0.50, 0.78, clamp(tex.a, 0.0, 1.0));
    // subtle fresnel sky reflection (keeps a gentle sky sheen even in shaded water under bridges/stadiums)
    vec3 v = normalize(uViewpoint.xyz - uViewpoint.w * vRel);
    float fres = pow(1.0 - max(dot(v, n), 0.0), 3.0);
    vec3 refl = mix(uAmbient * 0.55, uFogColor, sky);
    color = mix(color, refl, fres * 0.38);
    alpha = mix(alpha, 0.92, fres);
  }

  float dist = length(vRel);
  float fog = smoothstep(uFog.x, uFog.y, dist);
  fog *= fog;
  if (uFogEmerge < 0.999) fog = max(fog, (1.0 - uFogEmerge) * 0.72);
  color = mix(color, uFogColor, fog);
  outColor = vec4(color, uPass == 2 ? alpha : 1.0);
}
`;

export const SHADOW_VS =
  COMMON_VS +
  /* glsl */ `
uniform mat4 uShadowMat;
/** Shared with the fragment stage: 0 = solid casters (depth only), 1 = cut-out casters (alpha tested). */
uniform int uPass;
out vec2 vUV;
flat out vec4 vTileAB;
flat out vec2 vTileC;
flat out float vLayer;
flat out int vFlags;
void main() {
  gl_Position = uShadowMat * vec4(vertexPos() + uOffset, 1.0);
  vFlags = vertexFlags();
  if (uPass == 1) {
    vUV = vertexUV(vFlags, vTileAB, vTileC);
    vLayer = aLayer;
  } else {
    // Solid casters never sample a texture: skip the uv decode and its two affine-table fetches per vertex.
    vUV = vec2(0.0);
    vTileAB = vec4(0.0);
    vTileC = vec2(0.0);
    vLayer = 0.0;
  }
}
`;

export const SHADOW_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
uniform sampler2DArray uTex;
uniform int uPass;
in vec2 vUV;
flat in vec4 vTileAB;
flat in vec2 vTileC;
flat in float vLayer;
flat in int vFlags;
out vec4 outColor;
void main() {
  // Solid casters (uPass 0) never touch a texture; only cut-out casters test alpha.
  if (uPass == 1) {
    vec2 uv = ((vFlags & 8) != 0) ? vTileAB.xy + fract(vUV.x) * vTileAB.zw + fract(vUV.y) * vTileC : vUV;
    if (textureLod(uTex, vec3(uv, vLayer), 0.0).a < 0.4) discard;
  }
  outColor = vec4(1.0);
}
`;

export const SKY_VS = /* glsl */ `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 0.9999, 1.0);
}
`;

export const SKY_FS = /* glsl */ `#version 300 es
precision highp float;
uniform mat4 uInvViewProj;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uSunDir;
uniform vec3 uSunGlow;
uniform float uNight;
uniform float uClearSky;
uniform float uSkyless;
in vec2 vNdc;
out vec4 outColor;
float hash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 45.164))) * 43758.5453); }
void main() {
  vec4 far = uInvViewProj * vec4(vNdc, 1.0, 1.0);
  vec3 d = normalize(far.xyz / far.w);
  float h = d.y;
  vec3 col = mix(uHorizon, uZenith, smoothstep(-0.05, 0.55, h));
  if (uSkyless < 0.5) {
    float s = max(dot(d, uSunDir), 0.0);
    col += uSunGlow * (pow(s, 6.0) * 0.35 + pow(s, 64.0) * 0.6);
    float disc = smoothstep(0.9993, 0.9996, s);
    col = mix(col, vec3(1.0, 0.97, 0.88), disc * (1.0 - uNight) * uClearSky);
    vec3 moon = -uSunDir;
    float m = max(dot(d, moon), 0.0);
    col = mix(col, vec3(0.86, 0.9, 1.0), smoothstep(0.9994, 0.9997, m) * uNight * uClearSky);
    if (uNight > 0.0 && h > 0.0) {
      vec3 cell = floor(d * 380.0);
      float star = step(0.9965, hash(cell)) * smoothstep(0.0, 0.25, h);
      col += vec3(star) * uNight * uClearSky * 0.85;
    }
    col = mix(col, uHorizon * 0.7, smoothstep(0.0, 0.35, -h));
  }
  outColor = vec4(col, 1.0);
}
`;

/** 2D overview tile: one flat quad (triangle strip from gl_VertexID) at the ground plane, eye-relative. */
export const OVERVIEW_VS = /* glsl */ `#version 300 es
precision highp float;
uniform mat4 uViewProj;
/** x0, z0 (eye-relative), edge length, plane y (eye-relative). */
uniform vec4 uRect;
out vec2 vUV;
out vec3 vRel;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec3 p = vec3(uRect.x + c.x * uRect.z, uRect.w, uRect.y + c.y * uRect.z);
  vUV = c;
  vRel = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}
`;

/** Pre-shaded tile colour lit like a top face (day/night), fogged like the terrain; unmapped pixels show the sky. */
export const OVERVIEW_FS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uMap;
uniform vec3 uLight;
uniform vec3 uBlockColor;
uniform float uNight;
uniform float uSkyless;
uniform vec3 uFogColor;
uniform vec2 uFog;
in vec2 vUV;
in vec3 vRel;
out vec4 outColor;
void main() {
  vec4 t = texture(uMap, vUV);
  if (t.a < 0.5) discard;
  // v2 alpha is data, not opacity. Filtering unlit terrain against a hole cannot create light.
  float bl = clamp((t.a - 140.0 / 255.0) / (115.0 / 255.0), 0.0, 1.0);
  float lamps = uSkyless > 0.5 ? 0.72 : smoothstep(0.0, 0.8, uNight);
  float peak = smoothstep(0.80, 1.0, bl);
  // Preserve the surface albedo under lamps; add amber radiance so even dark roads read from orbit.
  vec3 color = t.rgb * (uLight + uBlockColor * (bl * lamps + 0.025 * peak));
  color += vec3(0.58, 0.32, 0.09) * bl * bl * lamps;
  color = color / (1.0 + max(color - vec3(0.85), vec3(0.0)) * 0.38);
  float fog = smoothstep(uFog.x, uFog.y, length(vRel));
  outColor = vec4(mix(color, uFogColor, fog * fog), 1.0);
}
`;
