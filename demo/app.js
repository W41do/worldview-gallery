/*
 * WorldView, the map in the browser.
 * Plain WebGL2 and DOM, no libraries, no build step. Everything is in this one
 * file except the sky (sky.js) and the tile and patch decoders (the worker).
 */

import { createSky } from './sky.js';

// world.js has the list of dimensions. Up to 3 tries with a short nap in between
for (let i = 0; i < 3 && !window.WORLDS; i++) {
  await new Promise((res) => {
    const s = document.createElement('script');
    s.src = 'world.js?r=' + Date.now();
    s.onload = s.onerror = res;
    document.head.appendChild(s);
  });
  if (!window.WORLDS && i < 2) await new Promise((res) => setTimeout(res, 400 * (i + 1)));
}
// Still nothing. No guessing the world here: with a wrong size every tile after this is wrong until a reload
if (!window.WORLDS && !window.WORLD) {
  document.body.innerHTML =
    '<p style="padding:24px;color:#fff">The map server does not answer. Trying again in a moment.</p>';
  setTimeout(() => location.reload(), 5000);
  throw new Error('No world.js');
}

const WORLDS = window.WORLDS || { overworld: window.WORLD || { rx: 512, rz: 256, maxL: 8, id: 'minecraft:overworld' } };
// rim = color of the glow around the planet, warp = tint of the travel tunnel
const DIMS = {
  overworld: { n: 0, name: 'Overworld', rim: [0.32, 0.58, 1.0], warp: [0.55, 0.78, 1.0] },
  nether: { n: 1, name: 'Nether', rim: [1.0, 0.36, 0.12], warp: [1.0, 0.45, 0.2] },
  end: { n: 2, name: 'End', rim: [0.66, 0.42, 1.0], warp: [0.78, 0.6, 1.0] },
};
// Radius of a world thats 196608 blocks around
const R_REF = 196608 / (2 * Math.PI);
// sizes of the dimension on screen right now (setWorld() fills them in)
let dimKey = 'overworld',
  RX,
  RZ,
  W,
  H,
  R,
  MAXL,
  bigTop,
  SC,
  SCC,
  SCG,
  API,
  CYL;
function setWorld(key) {
  const w = WORLDS[key];
  dimKey = key;
  RX = w.rx;
  RZ = w.rz;
  // cylinder (Exotic Worlds) loops west to east only. Its z has two ends and they are the poles, z never wraps
  CYL = !!w.cylinder;
  // rx, rz are in steps of 512 blocks. W, H in blocks
  W = RX * 512;
  H = RZ * 512;
  R = w.free && w.planet > 0 ? w.planet / Math.PI : W / (2 * Math.PI);
  MAXL = w.maxL;
  // A world whose size doesnt halve nicely has a huge coarsest level (100352 blocks around = 98 x 49 = 4802
  // tiles, my 196608 one has 18). Past 64 tiles that level is culled, queued and evicted like all the others
  bigTop = !w.free && (RX >> MAXL) * (RZ >> MAXL) > 64;
  // SC = size relative to the reference world. SCC (clouds), SCG (ground stuff) dont go as low
  SC = R / R_REF;
  SCC = Math.max(SC, (192 - 63) / 700);
  SCG = Math.max(SC, 1 / 8);
  API = key === 'overworld' ? '' : 'd/' + key + '/';
}
setWorld('overworld');
const TILE = 512,
  SEA = 63;

// how much night glow and moonlight is left when looking from space
const NIGHT_SPACE_K = 0.2,
  MOON_SPACE_K = 0.35;

// Wraps flat map around the globe
const GLOBE_GLSL = `
uniform mat3 uGM; uniform vec4 uGlobe; uniform vec2 uGlobeR;
vec3 globeDir(vec2 q) {
  float re = uGlobeR.x;
  if (uGlobe.z > 1.5) {
    vec2 u = q / re; float m = max(abs(u.x), abs(u.y));
    if (m <= 1.0) return normalize(vec3(u, 1.0));
    bool xd = abs(u.x) >= abs(u.y); float sg = sign(xd ? u.x : u.y), lt = (xd ? u.y : u.x) / m;
    vec3 c = m <= 7.389056 ? vec3(sg, lt, 1.0 - log(m)) : vec3(vec2(sg, lt) * (7.389056 / m), -1.0);
    if (!xd) c = vec3(c.y, c.x, c.z);
    return normalize(c);
  }
  float r = length(q), a = min(r / re, 3.14159265);
  return r > 1e-6 ? vec3(sin(a) / r * q, cos(a)) : vec3(0.0, 0.0, 1.0);
}
vec2 globePlace(vec3 g) {
  float re = uGlobeR.x, hd = length(g.xy), al = acos(clamp(g.z / max(length(g), 1e-12), -1.0, 1.0));
  vec2 dh = hd > 1e-9 ? g.xy / hd : vec2(1.0, 0.0);
  if (uGlobe.z > 1.5) {
    vec3 a3 = abs(g); float mx = max(a3.x, max(a3.y, a3.z)); vec3 c = g / mx;
    if (a3.z >= a3.x && a3.z >= a3.y) {
      if (c.z > 0.0) return c.xy * re;
      float w = max(max(abs(c.x), abs(c.y)), 1e-4); return c.xy / w * min(7.389056 / w, 1e4) * re;
    }
    float m = exp(1.0 - c.z); return (a3.x >= a3.y ? vec2(sign(c.x), c.y) : vec2(c.x, sign(c.y))) * m * re;
  }
  return dh * al * re;
}
vec3 globeFace(vec3 g) {
  vec3 q = abs(g);
  return q.x >= q.y && q.x >= q.z ? vec3(sign(g.x), 0.0, 0.0) : (q.y >= q.z
      ? vec3(0.0, sign(g.y), 0.0) : vec3(0.0, 0.0, sign(g.z)));
}
vec3 globePos(vec3 fp) {
  vec3 g = globeDir(fp.xy + uGlobe.xy); float re = uGlobeR.x;
  if (uGlobe.z > 1.5) {
    vec3 q = abs(g);
    return uGM * (g * (re / max(q.x, max(q.y, q.z))) + globeFace(g) * fp.z) - vec3(0.0, 0.0, uGlobeR.y);
  }
  return uGM * (g * (re + fp.z)) - vec3(0.0, 0.0, uGlobeR.y);
}
vec3 globeUp(vec2 en) {
  vec3 g = globeDir(en + uGlobe.xy);
  if (uGlobe.z > 1.5) g = normalize(mix(globeFace(g), g, 0.22));
  return uGM * g;
}
float boxMid(float re) {
  if (uGlobe.w <= 0.0) return re;
  vec3 z3 = abs(vec3(uCubeM[0].z, uCubeM[1].z, uCubeM[2].z));
  return re / max(z3.x, max(z3.y, z3.z));
}
vec2 fixedXZ(vec3 gT, vec2 tXZ) {
  vec2 q = globePlace(transpose(uGM) * gT);
  return tXZ + vec2(q.x - uGlobe.x, uGlobe.y - q.y);
}
`;

// Bends the ground below the horizon when standing on it
const BEND_GLSL = `
uniform mat3 uCubeM;
${GLOBE_GLSL}

vec3 bendMap0(vec3 fp, float K0) {
  if (K0 == 0.0) return fp;
  float K = abs(K0), r = length(fp.xy), a = r * K, s = a > 1e-4 ? sin(a) / a : 1.0, hs = a > 2e-4 ? sin(a * 0.5)
      / (a * 0.5) : 1.0;
  if (K0 > 0.0) return vec3(fp.xy * (s * (1.0 + fp.z * K)), fp.z * cos(a) - 0.5 * r * r * K * hs * hs);
  float re = 1.0 / K;
  vec3 g = vec3(fp.xy * s, re - 0.5 * r * r * K * hs * hs), gp = transpose(uCubeM) * g, q = abs(gp);
  float m = max(q.x, max(q.y, q.z));
  vec3 n = uCubeM * globeFace(gp);
  return g * (re / m) + n * fp.z - vec3(0.0, 0.0, re);
}
vec3 bendMap(vec3 fp, float K0) {
  if (uGlobe.w <= 0.0 || K0 == 0.0) return bendMap0(fp, K0);
  if (K0 > 0.0) return mix(bendMap0(fp, K0), globePos(fp), uGlobe.w);
  float K = -K0, re = 1.0 / K, a = length(fp.xy) * K, s = a > 1e-4 ? sin(a) / a : 1.0;
  vec3 d = normalize(mix(vec3(fp.xy * (s * K), cos(a)), uGM * globeDir(fp.xy + uGlobe.xy), uGlobe.w)),
      dp = transpose(uCubeM) * d, q = abs(dp);
  vec3 z3 = abs(vec3(uCubeM[0].z, uCubeM[1].z, uCubeM[2].z));
  return d * (re / max(q.x, max(q.y, q.z))) + uCubeM * globeFace(dp) * fp.z
      - vec3(0.0, 0.0, re / max(z3.x, max(z3.y, z3.z)));
}`;
// vertical FOV. 40 degrees for the map, free flight gets a wide 90
const PI = Math.PI,
  FOVY = (40 * PI) / 180,
  TAN0 = Math.tan(FOVY / 2),
  TAN_FLY = Math.tan((45 * PI) / 180);
let TANY = TAN0;
const $ = (id) => document.getElementById(id);

// potato mode is remembered in localStorage. ?potato=1 or ?potato=0 in the address wins
let potato = false;
try {
  potato = localStorage.getItem('potato') === '1';
} catch (e) {}
{
  const m = /[?&]potato=([01])/.exec(location.search);
  if (m) potato = m[1] === '1';
}

/*
 * UI text is not HTML text. Its painted pixel by pixel onto small canvases,
 * thats the only way the Minecraft font stays sharp at any scale.
 */
const PX = { glyphs: new Map(), els: new Set(), S: 2, dpr: 1, ready: false, ctx: null };
function pxGlyph(ch) {
  let g = PX.glyphs.get(ch);
  if (g) return g;
  if (ch.codePointAt(0) > 255) ch = '?';
  // draw the char big (72px = 8 px per font pixel) and read a 9x9 grid out of it
  const c = PX.ctx;
  c.clearRect(0, 0, 96, 96);
  c.fillText(ch, 8, 64);
  const d = c.getImageData(0, 0, 96, 96).data,
    rows = new Uint16Array(9);
  let w = 0;
  for (let r = 0; r < 9; r++)
    for (let p = 0; p < 9; p++)
      if (d[((64 + (r - 6) * 8 - 4) * 96 + 12 + p * 8 + 4) * 4 + 3] > 127) {
        rows[r] |= 1 << p;
        w = Math.max(w, p + 1);
      }
  g = { w: w ? w + 1 : Math.round(c.measureText(ch).width / 8), rows };
  PX.glyphs.set(ch, g);
  return g;
}
function pxPaint(el) {
  const col = getComputedStyle(el).color,
    key = el._txt + '|' + col + '|' + PX.S;
  if (el._key === key) return;
  el._key = key;
  let cv = el._cv;
  if (!cv || cv.parentNode !== el) {
    el.textContent = '';
    cv = el._cv = document.createElement('canvas');
    cv.className = 'px';
    cv.setAttribute('aria-hidden', 'true');
    el.appendChild(cv);
  }
  const gs = [...el._txt].map(pxGlyph),
    k = PX.S,
    m = (col.match(/[\d.]+/g) || [255, 255, 255]).map(Number);
  let w = 1;
  for (const g of gs) w += g.w;
  cv.width = w * k;
  cv.height = 9 * k;
  cv.style.width = (w * k) / PX.dpr + 'px';
  cv.style.height = (9 * k) / PX.dpr + 'px';
  const c = cv.getContext('2d');
  // 2 passes. Shadow first (1 px down and right, quarter brightness), then the text
  for (const [o, f] of [
    [1, `rgb(${m[0] >> 2},${m[1] >> 2},${m[2] >> 2})`],
    [0, `rgb(${m[0]},${m[1]},${m[2]})`],
  ]) {
    c.fillStyle = f;
    let x = 0;
    for (const g of gs) {
      for (let r = 0; r < 9 - o; r++)
        for (let p = 0, b = g.rows[r]; b; p++, b >>= 1) if (b & 1) c.fillRect((x + p + o) * k, (r + o) * k, k, k);
      x += g.w;
    }
  }
}

function txt(el, t, again) {
  t = String(t);
  if (el._txt === t && !again) return;
  el._txt = t;
  el.setAttribute('aria-label', t);
  PX.els.add(el);
  if (PX.ready) pxPaint(el);
  else el.textContent = t;
}

// one font pixel = about 2 css px, snapped to whole screen pixels so nothing blurs
function pxScale() {
  const dpr = window.devicePixelRatio || 1,
    k = Math.max(1, matchMedia('(pointer: coarse)').matches ? Math.ceil(2 * dpr - 0.01) : Math.round(2 * dpr));
  if (k === PX.S && dpr === PX.dpr) return;
  PX.S = k;
  PX.dpr = dpr;
  const st = document.documentElement.style;
  st.setProperty('--u', k / dpr + 'px');
  st.setProperty('--tu', Math.round(1.5 * k) / dpr + 'px');
  for (const el of PX.els) {
    if (!el.isConnected) {
      PX.els.delete(el);
      continue;
    }
    if (PX.ready) pxPaint(el);
  }
}
pxScale();
addEventListener('resize', pxScale);
for (const el of document.querySelectorAll('[data-t]')) txt(el, el.dataset.t);
document.fonts.load('72px PixelText').then(
  () => {
    if (!document.fonts.check('72px PixelText')) return;
    const c = document.createElement('canvas');
    c.width = c.height = 96;
    PX.ctx = c.getContext('2d', { willReadFrequently: true });
    PX.ctx.font = '72px PixelText';
    PX.ctx.textBaseline = 'alphabetic';
    PX.ctx.fillStyle = '#fff';
    PX.ready = true;
    for (const el of PX.els) pxPaint(el);
  },
  () => {},
);
const canvas = $('gl');
const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
if (!gl) {
  document.body.innerHTML =
    '<p style="padding:24px;color:#fff">This browser has no WebGL 2, the map cannot be shown.</p>';
  throw new Error('No WebGL2');
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => mul(a, 1 / (len(a) || 1));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// Turns unit vector a toward b by k (0 to 1). If they point opposite ways it goes around via
function turnTo(a, b, k, via) {
  if (k <= 0) return a;
  if (k >= 1) return b;
  const c = clamp(dot(a, b), -1, 1),
    w = Math.acos(c);
  if (w < 1e-3) return a;
  if (w > PI - 0.2) {
    const p = norm(sub(via, mul(a, dot(via, a))));
    return add(mul(a, Math.cos(k * w)), mul(p, Math.sin(k * w)));
  }
  const sw = Math.sin(w);
  return norm(add(mul(a, Math.sin((1 - k) * w) / sw), mul(b, Math.sin(k * w) / sw)));
}
let skyRoll = null;
let spaceNow = null,
  spaceAt = 0;
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// east, north and up at a place on the globe (lon, lat in radians)
function enu(lon, lat) {
  const sl = Math.sin(lon),
    cl = Math.cos(lon),
    sp = Math.sin(lat),
    cp = Math.cos(lat);
  return { E: [cl, 0, -sl], N: [-sp * sl, cp, -sp * cl], U: [cp * sl, sp, cp * cl] };
}

// ZEQ = the map z thats on the equator.
// Follows the camera below 30000 blocks up, stays put above 70000
let ZEQ = WORLDS.overworld.zeq ?? 24576,
  ZEQ0 = ZEQ,
  eqS = null;
const EQ_NEAR = 30000,
  EQ_FAR = 70000;
const wrapZ = (z) => (CYL ? z : ((((z + H / 2) % H) + H) % H) - H / 2);
const lonOf = (x) => (x / W) * 2 * PI,
  latOf = (z) => (-wrapZ(z - ZEQ) / H) * PI;
const xOf = (lon) => (lon / (2 * PI)) * W,
  zOf = (lat) => wrapZ((-lat / PI) * H + ZEQ);

// a place that keeps its z in blocks (so it doesnt wander off when the equator slides)
const held = (lon, lat) => ({
  lon,
  z: zOf(lat),
  get lat() {
    return latOf(this.z);
  },
});

function eqSlide(alt) {
  const zt = zOf(cam.lat);
  let z1 = ZEQ;
  // on a cylinder the equator stays in the middle, or the poles would leave the ends of the world
  if (shape === 'flat' || CYL) {
    z1 = ZEQ0;
    eqS = null;
  } else {
    const k = 1 - smooth(Math.log(EQ_NEAR * SC), Math.log(EQ_FAR * SC), Math.log(Math.max(alt, 1)));
    if (k >= 1) z1 = zt;
    else if (k <= 0) z1 = ZEQ0;
    else if (eqS === null) z1 = ZEQ0 + k * wrapZ(zt - ZEQ0);
    else if (k > eqS) z1 = ZEQ + (wrapZ(zt - ZEQ) * (k - eqS)) / (1 - eqS);
    else if (k < eqS) z1 = ZEQ + (wrapZ(ZEQ0 - ZEQ) * (eqS - k)) / eqS;
    eqS = k;
  }
  z1 = wrapZ(z1);
  // the camera has to stay above the same block, so its lat is worked out again
  if (z1 !== ZEQ) {
    ZEQ = z1;
    cam.lat = clamp(latOf(zt), -PI / 2 + 1e-5, PI / 2 - 1e-5);
  }
}
const wrapX = (x) => ((((x + W / 2) % W) + W) % W) - W / 2;

// GLSL. Noise that wraps around + the dark cracked rock with glowing seams made from it
const CRUST_GLSL = `
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }

float hq21(vec2 p) {
  ivec2 q = ivec2(floor(p));
  uint h = uint(q.x) * 0x9E3779B1u ^ (uint(q.y) + 0x632BE5ABu) * 0x85EBCA77u;
  h ^= h >> 15;
  h *= 0x2C1B3C6Du;
  h ^= h >> 12;
  h *= 0x297A2D39u;
  h ^= h >> 15;
  return float(h >> 8) * (1.0 / 16777216.0);
}
float wnoise(vec2 p, float px) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, px), x1 = mod(i.x + 1.0, px);
  return mix(mix(h21(vec2(x0, i.y)), h21(vec2(x1, i.y)), f.x),
      mix(h21(vec2(x0, i.y + 1.0)), h21(vec2(x1, i.y + 1.0)), f.x), f.y);
}

float wnoise2(vec2 p, vec2 per) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  vec2 a = mod(i, per), b = mod(i + 1.0, per);
  return mix(mix(hq21(a), hq21(vec2(b.x, a.y)), f.x), mix(hq21(vec2(a.x, b.y)), hq21(b), f.x), f.y);
}

vec2 wobAt(vec2 t, vec2 per) {
  vec2 w = vec2(wnoise2(t * 2.0, per * 2.0), wnoise2(t * 2.0 + 37.0, per * 2.0)) - 0.5;
  return w + 0.45 * (vec2(wnoise2(t * 6.0 + 11.0, per * 6.0), wnoise2(t * 6.0 + 53.0, per * 6.0)) - 0.5);
}
vec4 crust(vec2 uv, float k, float t, out vec3 glow) {
  vec2 q = uv;
  float big = wnoise(q * vec2(24.0, 12.0), 24.0), mid = wnoise(q * vec2(96.0, 48.0), 96.0);
  float fine = wnoise(q * vec2(384.0, 192.0), 384.0), grain = wnoise(q * vec2(1536.0, 768.0), 1536.0);
  float d = big * 0.52 + mid * 0.30 + fine * 0.13 + grain * 0.05;
  float rock = 0.17 + 0.10 * grain + 0.06 * fine + 0.12 * mid;
  float ridge = abs(wnoise(q * vec2(48.0, 24.0) + 3.1, 48.0) - 0.5) * 2.0,
      ridge2 = abs(wnoise(q * vec2(192.0, 96.0) + 7.3, 192.0) - 0.5) * 2.0;
  float crack = smoothstep(0.075, 0.0, ridge) + 0.55 * smoothstep(0.05, 0.0, ridge2);
  float pulse = 0.72 + 0.28 * sin(t * 0.9 + big * 23.0);
  float thr = k * 1.12 - 0.06, w = 0.004 + 1.2 * fwidth(d), a = smoothstep(thr + w, thr - w, d);
  float edge = smoothstep(0.07, 0.0, abs(thr - d)) * step(k, 0.995) * (0.4 + 0.6 * a);
  glow = vec3(1.0, 0.36, 0.05) * min(crack, 1.0) * pulse * 1.5 + vec3(1.0, 0.5, 0.1) * edge * 1.6;
  return vec4(vec3(rock, rock, rock * 1.03) * (1.0 - 0.7 * min(crack, 1.0)), a);
}`;
// ---------- terrain tiles (the map from above) ----------
const TILE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform sampler2D uS;
uniform vec4 uTex;
uniform vec4 uGeo;
uniform float uLat0, uR, uSkirt;
uniform mat3 uRot;
uniform vec3 uCenter;
uniform mat4 uProj;
uniform float uFlat;
uniform float uBendK;
uniform float uBendH;
uniform vec3 uTV;
uniform mat3 uRotT;
uniform vec3 uFlatC;
uniform float uCube;
uniform mat3 uEnuG;
uniform mat3 uViewRot; uniform vec3 uEyeV;
out vec2 vUV; out vec3 vDir; out vec3 vView; out vec2 vFlat; out float vSk; out float vFor;
uniform vec2 uPole;
uniform vec2 uDpLim;
float S(ivec2 i) {
  vec4 s = texelFetch(uS, clamp(i, ivec2(0), textureSize(uS, 0) - 1), 0);
  return (floor(s.r * 255.0 + 0.5) + floor(s.g * 255.0 + 0.5) * 256.0) * 0.25 - 64.0;
}
float heightAt(vec2 uv) {
  vec2 p = (uTex.xy + uv * uTex.zw) * 64.0 - 0.5, f = fract(p); ivec2 i = ivec2(floor(p));
  return mix(mix(S(i), S(i + ivec2(1, 0)), f.x), mix(S(i + ivec2(0, 1)), S(i + ivec2(1, 1)), f.x), f.y);
}
${BEND_GLSL}

void main() {
  vec2 uv = aPos.xy;
  float dl = (uv.x - 0.5) * uGeo.x, dp = clamp(-(uv.y - 0.5) * uGeo.y, uDpLim.x, uDpLim.y);
  float cp = cos(uLat0 + dp);
  float s2l = sin(dl * 0.5); s2l = 2.0 * s2l * s2l;
  float s2p = sin(dp * 0.5); s2p = 2.0 * s2p * s2p;
  vec3 d = vec3(cp * sin(dl), sin(dp) + cp * uGeo.z * s2l, -s2p - cp * uGeo.w * s2l);
  float h = heightAt(uv) - 63.0 - aPos.z * uSkirt;
  vec3 dir = d + vec3(0.0, 0.0, 1.0);
  vec3 view = uCenter + uRot * (uR * d + h * dir);
  if (uCube > 0.0) {
    vec3 dg = uEnuG * normalize(dir);
    float m = max(abs(dg.x), max(abs(dg.y), abs(dg.z)));
    view = uViewRot * (dg * (uR * mix(1.0, 0.8 / m, uCube) + h)) - uEyeV;
  }
  if (uFlat > 0.0) {
    vFlat = vec2(uFlatC.x + (uv.x - 0.5) * uFlatC.z, uFlatC.y + (uv.y - 0.5) * uFlatC.z);
    vec3 flatPos = uTV + uRotT * bendMap(vec3(vFlat.x, -vFlat.y, h), uBendK);
    float wf = uFlat;
    if (uFlat < 1.0 && uBendK != 0.0) wf *= 1.0 - smoothstep(0.7 * uBendH, 1.2 * uBendH, length(vFlat));
    float nb = -vFlat.y; vFor = nb > uPole.x || nb < -uPole.y ? 1.0 : 0.0;
    if (vFor > 0.5) wf = 1.0;
    view = mix(view, flatPos, wf);
  } else { vFlat = vec2(0.0); vFor = 0.0; }
  vUV = uv; vDir = dir; vView = view; vSk = aPos.z;
  gl_Position = uProj * vec4(view, 1.0);
}`;

// GLSL. Cloud cover out of noise. Wraps around the world, drifts with the wind, slowly morphs
const CLOUD_GEN_GLSL = `
uniform vec2 uCWH; uniform float uSC, uDrift, uOct, uZeqC, uEvo;
float ch2(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float cvn(vec2 p, vec2 per) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  vec2 a = mod(i, per), b = mod(i + 1.0, per);
  return mix(mix(ch2(a), ch2(vec2(b.x, a.y)), f.x), mix(ch2(vec2(a.x, b.y)), ch2(b), f.x), f.y);
}
float cfbm(vec2 p, vec2 per, float oct) {
  float n = 0.0, amp = 0.5, tot = 0.0;
  for (int k = 0; k < 6; k++) {
    if (float(k) >= oct) break;
    n += amp * cvn(p + float(k) * 17.3, per);
    tot += amp;
    p *= 2.0;
    per *= 2.0;
    amp *= 0.55;
  }
  return n / tot;
}
float cloudGen(vec2 xz) {
  float cell = 6144.0 * uSC;
  vec2 per = floor(uCWH / vec2(cell * 1.5, cell) + 0.5), sc = uCWH / per, p = (xz + vec2(uDrift, 0.0)) / sc;
  vec2 ev = mod(vec2(0.085, 0.052) * uEvo, per);
  vec2 q = p + 1.05 * (vec2(cfbm(p + 3.1 + ev, per, 3.0), cfbm(p + 8.7 - ev.yx, per, 3.0)) - 0.5);
  vec2 r = q + 0.32 * (vec2(cfbm(q * 2.0 + 1.3, per * 2.0, 3.0), cfbm(q * 2.0 + 6.1, per * 2.0, 3.0)) - 0.5);
  float n = cfbm(r * 2.0, per * 2.0, uOct);
  float lat = (uZeqC - xz.y) / uCWH.y * 3.14159265, belt = 0.04 * cos(6.0 * lat) - 0.05
      * smoothstep(1.15, 1.5, abs(lat));
  vec2 wper = uCWH / (cell * 4.0);
  float weather = mix(cvn((xz + vec2(uDrift * 0.5, 0.0)) / (cell * 4.0) + 5.7 + mod(vec2(0.11, 0.05) * uEvo, wper),
      wper), cvn((xz + vec2(uDrift * 0.7, 0.0)) / (cell * 4.0) + 1.3 - mod(vec2(0.07, 0.09) * uEvo, wper), wper), 0.5);
  float c0 = mix(0.44, 0.56, weather) - belt;
  vec2 fine = (xz + vec2(uDrift, 0.0)) / (cell / 16.0) + mod(vec2(0.6, 0.4) * uEvo, uCWH / (cell / 16.0));
  float billow = 0.5 * cvn(fine, uCWH / (cell / 16.0)) + 0.3 * cvn(fine * 2.0 + 9.2, uCWH / (cell / 32.0)) + 0.2
      * cvn(fine * 6.0 + 4.4, uCWH / (cell / 96.0));
  float th = smoothstep(c0 - 0.10, c0 + 0.30, n + 0.15 * (billow - 0.5));
  vec2 cq = (xz + vec2(uDrift, 0.0)) / (cell * 0.5) + vec2(3.3 + mod(0.2 * uEvo, uCWH.x / (cell * 0.5)), 7.7);
  float clu = cvn(cq, uCWH / (cell * 0.5));
  return th * (0.72 + 0.50 * billow) * (0.65 + 0.70 * clu);
}`;

// GLSL. Lookup into the baked cloud map (blurred wider near the poles, the globe squeezes it)
const CLOUD_GLSL = `

uniform sampler2D uCloudTex;
uniform vec2 uWH, uCWH, uCloudShift;
uniform float uSC, uCloudLod, uCloudF;
uniform vec3 uChA, uChB;
uniform vec2 uPoleLine;

float poleSqueeze(float z, float len) {
  if (uPoleLine.y <= 0.0) return 1.0;
  float d = (z - uPoleLine.x) / len;
  d = abs(d - floor(d + 0.5));
  return mix(1.0, 1.0 / max(sin(3.14159265 * d), 0.002), uPoleLine.y);
}
float cloudAtL(vec2 xz, float lod) {
  vec2 uv = (xz + uCloudShift) / uCWH + 0.5; float st = poleSqueeze(xz.y, uCWH.y); vec3 s;
  if (st > 1.3) {
    vec2 ts = vec2(textureSize(uCloudTex, 0));
    float e = exp2(lod);
    s = textureGrad(uCloudTex, uv, vec2(max(e, st - 1.0) / ts.x, 0.0), vec2(0.0, e / ts.y)).rgb;
  }
  else s = textureLod(uCloudTex, uv, lod).rgb;
  return mix(dot(s, uChA), dot(s, uChB), uCloudF) * 1.25;
}
float cloudAt(vec2 xz) { return cloudAtL(xz, uCloudLod); }`;
// bakes cloudGen into a texture. Way too slow to run per pixel per frame
const CLOUD_BAKE_FS = `#version 300 es
precision highp float;
in vec2 vNdc; out vec4 o;
${CLOUD_GEN_GLSL}
void main() { o = vec4(cloudGen(vNdc * 0.5 * uCWH - vec2(uDrift, 0.0)) / 1.25); }`;

// noise textures for the clouds
const NOISE_FS = `#version 300 es
precision highp float; precision highp int;
uniform float uZ, uN; uniform int uKind;
out vec4 o;
uvec3 pcg(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}
vec3 lh(vec3 c, float per) { return vec3(pcg(uvec3(ivec3(mod(c, per)))) >> 8u) / 16777216.0; }
float wor(vec3 p, float per) {
  vec3 i = floor(p), f = p - i; float d = 9.0;
  for (int k = 0; k < 27; k++) {
    vec3 c = vec3(float(k % 3), float((k / 3) % 3), float(k / 9)) - 1.0, r = c + lh(i + c, per) - f;
    d = min(d, dot(r, r));
  }
  return clamp(1.0 - sqrt(d), 0.0, 1.0);
}
float per3(vec3 p, float per) {
  vec3 i = floor(p), f = p - i, u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0); float r[8];
  for (int k = 0; k < 8; k++) {
    vec3 c = vec3(float(k & 1), float((k >> 1) & 1), float(k >> 2));
    r[k] = dot(lh(i + c, per) * 2.0 - 1.0, f - c);
  }
  return mix(mix(mix(r[0], r[1], u.x), mix(r[2], r[3], u.x), u.y), mix(mix(r[4], r[5], u.x), mix(r[6], r[7], u.x), u.y),
      u.z);
}
void main() {
  vec3 p = vec3(gl_FragCoord.xy, uZ + 0.5) / uN;
  if (uKind == 0) {
    float n = 0.0, a = 1.0, s = 8.0; for (int k = 0; k < 4; k++) { n += a * per3(p * s, s); a *= 0.5; s *= 2.0; }
    float w1 = wor(p * 8.0, 8.0), w2 = wor(p * 16.0, 16.0), w3 = wor(p * 32.0, 32.0);
    float perl = clamp(0.5 + n * 0.75, 0.0, 1.0), wf = w1 * 0.625 + w2 * 0.25 + w3 * 0.125, pw = wf + perl * (1.0 - wf);
    o = vec4(clamp(((pw - wf + 1.0) / (2.0 - wf) - 0.66) / 0.305, 0.0, 1.0), clamp((perl - 0.1) / 0.78, 0.0, 1.0), 0.0,
        1.0);
  } else o = vec4(clamp((wor(p * 2.0, 2.0) * 0.625 + wor(p * 4.0, 4.0) * 0.25 + wor(p * 8.0, 8.0) * 0.125 - 0.24) / 0.5,
      0.0, 1.0));
}`;

// 3D noise, turns the flat cloud cover into heaps with a round top
const CLOUD3_GLSL = `
uniform highp sampler3D uNoiseS, uNoiseD; uniform vec4 uNoiseK, uNoiseO; uniform float uNoiseOn, uHeapV;
vec2 heapN(vec2 xz, float h, float lod) {
  return textureLod(uNoiseS, vec3(xz.x * uNoiseK.x - uNoiseO.x, h * uNoiseK.x * uHeapV + uNoiseO.y, xz.y * uNoiseK.y),
      lod).rg;
}
float billowN(vec2 xz, float h, float lod) {
  return textureLod(uNoiseD, vec3(xz.x * uNoiseK.z - uNoiseO.z, h * uNoiseK.z + uNoiseO.w, xz.y * uNoiseK.w), lod).r;
}
float coverOf(float c) { return clamp(c * 1.8 - 0.05, 0.0, 1.0); }

float heapProfile(float cov, float hf) {
  float top = mix(0.42, 1.0, cov), u = clamp((hf - top * 0.3) / (top * 0.7), 0.0, 1.0);
  return smoothstep(0.0, 0.06, hf) * sqrt(1.0 - u * u);
}

float heapBody(float cov, float hf, float s) {
  return cov <= 0.005 ? -1.0 : (s * heapProfile(cov, hf) - 1.0 + cov) / cov * sqrt(cov);
}

float cloudShade(vec2 xz, float lod) {
  float c = cloudAtL(xz, lod); if (c <= 0.02) return 0.0;
  float cov = coverOf(c), far = uNoiseOn > 0.5 ? smoothstep(1.0, 2.5, lod) : 1.0;
  float s = far < 1.0 ? smoothstep(0.0, 0.12, heapBody(cov, 0.25, heapN(xz, 850.0, lod + 1.0).r)) : 0.0;
  return mix(s, cov * 0.9, far);
}`;

// GLSL. Light color by sun height (from a small table texture), fog color by sun direction
const LIGHT_GLSL = `
uniform highp sampler2D uLight;
vec3 lightAt(float row, float mus) {
  float s = sign(mus) * sqrt(abs(mus));
  return texture(uLight, vec2(((0.5 + 0.5 * s) * 127.0 + 0.5) / 128.0, (row + 0.5) / 4.0)).rgb;
}
uniform vec3 uFogAz[5]; uniform vec3 uFogUpV, uFogSunV;
vec3 fogDir(vec3 v) {
  vec3 r = normalize(v), h = r - uFogUpV * dot(r, uFogUpV);
  float a = acos(clamp(dot(h, uFogSunV) * inversesqrt(max(dot(h, h), 1e-10)), -1.0, 1.0)) * (4.0 / 3.14159265);
  int i = int(min(floor(a), 3.0)); return mix(uFogAz[i], uFogAz[i + 1], a - float(i));
}
// bright colors get squeezed under 1 instead of burning out to white, the hue stays
vec3 softTop(vec3 c) {
  float m = max(c.r, max(c.g, c.b));
  return m > 0.82 ? c * (1.0 - 0.18 * exp((0.82 - m) * 1.5)) / m : c;
}`;

// GLSL. Water surface
const WATER_GLSL = `
uniform vec3 uSkyHor[5], uSkyMid[5]; uniform vec3 uSkyZen;

uniform vec3 uMoonV; uniform float uMoonK;

vec3 skyRefl(vec3 r) {
  float e = dot(r, uFogUpV); vec3 h = r - uFogUpV * e;
  float a = acos(clamp(dot(h, uFogSunV) * inversesqrt(max(dot(h, h), 1e-10)), -1.0, 1.0)) * (4.0 / 3.14159265);
  int i = int(min(floor(a), 3.0)); float f = a - float(i);
  vec3 lo = mix(uSkyHor[i], uSkyHor[i + 1], f), mid = mix(uSkyMid[i], uSkyMid[i + 1], f);
  return e < 0.5 ? mix(lo, mid, smoothstep(0.05, 0.5, e)) : mix(mid, uSkyZen, smoothstep(0.5, 1.0, e));
}
uniform float uCloudR, uCloudY;

vec3 skyClouds(vec3 sky, vec3 r, vec2 p, float y, vec3 base) {
  if (uCloudR <= 0.0 || r.z <= 0.0) return sky;
  float c = cloudAt(p + vec2(r.x, -r.y) * ((uCloudY - y) / max(r.z, 0.035)));
  return mix(sky, base * (0.25 + 0.75 * exp(-2.2 * c)), smoothstep(0.03, 0.35, c) * smoothstep(0.015, 0.1, r.z)
      * uCloudR);
}

float fresnel(float c, float f0) {
  float m = 1.0 - clamp(c, 0.0, 1.0), m2 = m * m;
  return f0 + (1.0 - f0) * m2 * m2 * m;
}

float ggx(vec3 n, vec3 v, vec3 l, float a2, float f0) {
  vec3 h = normalize(v + l); float nh = max(dot(n, h), 0.0), nl = max(dot(n, l), 0.0), nv = max(dot(n, v), 0.02);
  float d = nh * nh * (a2 - 1.0) + 1.0, k = sqrt(a2) * 0.5;
  return a2 / (3.14159265 * d * d) * fresnel(dot(v, h), f0) * nl / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k) * 4.0);
}

vec3 moonGlint(vec3 n, vec3 v, vec3 dir, vec3 up, float a2, float f0, float night) {
  float k = uMoonK * night * smoothstep(-0.01, 0.06, dot(dir, up));
  return k > 0.0 ? vec3(0.5, 0.6, 0.9) * 0.3 * k * min(ggx(n, v, dir, a2, f0) * 1.16, 1.1) : vec3(0.0);
}
float wh(vec2 i) { vec3 q = fract(vec3(i.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

vec2 wvn(vec2 p, float n) {
  vec2 i = floor(p), f = p - i, u = f * f * (3.0 - 2.0 * f), du = 6.0 * f * (1.0 - f), a = mod(i, n),
      b = mod(i + 1.0, n);
  float k0 = wh(a), k1 = wh(vec2(b.x, a.y)), k2 = wh(vec2(a.x, b.y)), k3 = wh(b), kk = k0 - k1 - k2 + k3;
  return du * vec2(k1 - k0 + kk * u.y, k2 - k0 + kk * u.x);
}

float wval(vec2 p, float n) {
  vec2 i = floor(p), f = p - i, u = f * f * (3.0 - 2.0 * f), a = mod(i, n), b = mod(i + 1.0, n);
  return mix(mix(wh(a), wh(vec2(b.x, a.y)), u.x), mix(wh(vec2(a.x, b.y)), wh(b), u.x), u.y);
}

vec3 ripple(vec2 p, float n, float s, float px) {
  float c = 256.0 / n, fade = 1.0 - smoothstep(0.25 * c, 0.7 * c, px);
  vec3 r = vec3(0.0, 0.0, s * s * 0.3 * (1.0 - fade));
  if (fade > 0.0) r.xy = wvn(p / c, n) * (s * fade);
  return r;
}

vec2 waves(vec2 p, float px, out float lost) {
  vec3 w = ripple(p, 48.0, 0.085, px) + ripple(p + vec2(91.7, 13.3), 120.0, 0.06, px)
      + ripple(p + vec2(37.1, 171.9), 288.0, 0.04, px);
  lost = w.z; return w.xy;
}`;
/*
 * Fragment shader of a tile, and its a monster. Sun, shadows, water, the border,
 * fog, night lights, all in here.
 */
const TILE_FS = `#version 300 es
precision highp float;
in vec2 vUV; in vec3 vDir; in vec3 vView; in vec2 vFlat; in float vSk; in float vFor;
uniform vec3 uDis;
uniform float uSkirt;
uniform sampler2D uA, uB, uBase, uCov;
uniform vec4 uBord;
uniform vec2 uBord2;
uniform vec2 uPoly[10]; uniform float uPolyN;

float bordDist(vec2 q) {
  vec2 h = vec2(uBord.z, uBord2.x);
  if (uBord2.y < 0.5) return max(abs(q.x) - h.x, abs(q.y) - h.y);
  if (uBord2.y < 1.5) { float k = length(q / h); return (k - 1.0) * k / max(length(q / (h * h)), 1e-9); }
  if (uBord2.y < 2.5) return (abs(q.x) / h.x + abs(q.y) / h.y - 1.0) / length(1.0 / h);
  float dm = 1e30; bool inside = false; int n = int(uPolyN + 0.5);
  for (int i = 0; i < 10; i++) {
    if (i >= n) break;
    vec2 a = uPoly[i], b = uPoly[i + 1 < n ? i + 1 : 0], e = b - a, w = q - a;
    dm = min(dm, length(w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0)));
    if ((a.y > q.y) != (b.y > q.y) && q.x < e.x * (q.y - a.y) / e.y + a.x) inside = !inside;
  }
  return inside ? -dm : dm;
}
uniform vec4 uTileF;
uniform sampler2D uLights;
uniform vec2 uLightK;
uniform float uAirK;
uniform vec4 uBaseTN;
uniform vec2 uBaseStep;
uniform vec4 uBaseT;
uniform vec2 uTileP;
uniform vec4 uBaseWin;
uniform vec3 uCovO;
uniform mat3 uCubeM; uniform vec3 uPush; uniform float uAzi, uBendK;
${GLOBE_GLSL}

uniform vec4 uTex, uGeo, uWorld;
uniform float uLat0, uTexel;
uniform mat3 uRot;
uniform vec3 uSunTile;
uniform float uTheta, uSpace, uFog, uRim, uCube, uFlat;
uniform float uCloudSh; uniform vec2 uCloudOff;
uniform mat3 uEnuG;
uniform vec3 uUpT, uEastT;
uniform vec3 uFogCol, uRimCol;
uniform float uDim, uCrust, uTime, uCut, uHasTile;
#ifdef POTATO
uniform sampler2D uLM;
#endif
out vec4 o;
const float PI = 3.14159265;
${CRUST_GLSL}
vec3 voidCol(vec2 q) {
  float tw = hq21(floor(q / 6.0));
  return vec3(0.020, 0.010, 0.045) + vec3(0.30, 0.16, 0.50) * step(0.9965, tw) * (0.5 + 0.5 * sin(uTime * 1.7 + tw * 90.0));
}
float hgt(ivec2 t) {
  vec4 b = texelFetch(uB, clamp(t, ivec2(0), ivec2(511)), 0);
  float hi = floor(b.g * 255.0 + 0.5);
  return floor(b.r * 255.0 + 0.5) + mod(hi, 4.0) * 256.0;
}
${CLOUD_GLSL}
${CLOUD3_GLSL}
${LIGHT_GLSL}
${WATER_GLSL}
void main() {
  if (uDis.x > 0.5) {
    float hsh = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (uDis.x < 1.5) { if (vFor > 0.5 || hsh < uDis.y) discard; } else if (hsh >= uDis.y) discard;
  }
  gl_FragDepth = gl_FragCoord.z;
  bool genHere = mod(floor(floor(texelFetch(uB, clamp(ivec2((uTex.xy + vUV * uTex.zw) * 512.0), ivec2(0), ivec2(511)),
      0).g * 255.0 + 0.5) / 4.0), 2.0) > 0.5;
  // the End is mostly void. Under the blocks its dark ground goes behind everything, or you look through it into the sky
  bool endBack = false;
  if (uCovO.z > 0.5 && genHere) {
    vec2 rim = (vUV - 0.5) * 0.6;
    ivec2 c = ivec2(floor((vFlat - rim + uCovO.xy) / 64.0));
    if (c.x >= 0 && c.y >= 0 && c.x < 128 && c.y < 128) {
      vec4 cv = texelFetch(uCov, c, 0);
      if (cv.r > 0.5) {
        bool one = cv.g * 255.0 < 1.5;
        endBack = uDim > 1.5;
        if (uPush.z <= 0.0 && !endBack) discard;
        if (one && !endBack) {
          if (vSk < 1e-4) discard;
          ivec2 c2 = ivec2(floor((vFlat + rim + uCovO.xy) / 64.0));
          if (c2.x >= 0 && c2.y >= 0 && c2.x < 128 && c2.y < 128) {
            vec4 cw = texelFetch(uCov, c2, 0);
            if (cw.r > 0.5 && cw.g * 255.0 < 1.5) discard;
          }
        }
        float zv = one ? vView.z - 1.0 : vView.z * uPush.z - 48.0; 
        gl_FragDepth = endBack ? 0.999999 : clamp(((uPush.x * zv + uPush.y) / -zv) * 0.5 + 0.5, 0.0, 1.0);
      }
    }
  }
  vec3 U = normalize(vDir);
  vec3 pole = vec3(0.0, uGeo.w, uGeo.z);
  vec3 E = normalize(cross(pole, U)), N = cross(U, E);
  vec3 V = transpose(uRot) * normalize(-vView);
  vec3 Us = U;
  if (uCube > 0.0) {
    vec3 dg = uEnuG * U, a = abs(dg);
    vec3 fn = a.x >= a.y && a.x >= a.z ? vec3(sign(dg.x), 0.0, 0.0) : (a.y >= a.z
        ? vec3(0.0, sign(dg.y), 0.0) : vec3(0.0, 0.0, sign(dg.z)));
    Us = normalize(mix(mix(U, transpose(uEnuG) * fn, uCube * 0.85), uUpT, uFlat));
    E = normalize(E - Us * dot(E, Us));
  }
  vec3 sunLocal = cos(uTheta) * E + sin(uTheta) * Us;
  if (uFlat > 0.0) {
    vec3 Ut = normalize(mix(Us, uUpT, uFlat)), Et = normalize(mix(E, uEastT, uFlat));
    sunLocal = normalize(cos(uTheta) * Et + sin(uTheta) * Ut);
    Us = Ut;
  }
  vec3 sunTileX = uSunTile;
  if (uAzi > 0.5 && uBendK != 0.0) {
    vec2 en = vec2(vFlat.x, -vFlat.y); float rr = length(en), aa = rr * abs(uBendK);
    vec3 Et2 = normalize(uEastT - Us * dot(uEastT, Us)), Nt2 = cross(Us, Et2);
    vec3 nb = cos(aa) * Us + (rr > 1e-3 ? sin(aa) / rr : 0.0) * (en.x * Et2 + en.y * Nt2);
    if (uGlobe.w > 0.0) {
      vec3 gd = uGM * globeDir(en + uGlobe.xy);
      nb = normalize(mix(nb, gd.x * Et2 + gd.y * Nt2 + gd.z * Us, uGlobe.w));
    }
    if (uAzi > 1.5) {
      vec3 l = transpose(uCubeM) * vec3(dot(nb, Et2), dot(nb, Nt2), dot(nb, Us)), q = abs(l);
      vec3 fl = uCubeM * globeFace(l);
      nb = normalize(mix(fl.x * Et2 + fl.y * Nt2 + fl.z * Us, nb, 0.22));
    }
    Us = normalize(nb); E = normalize(Et2 - Us * dot(Et2, Us)); N = cross(Us, E);
  }
  if (endBack && dot(V, Us) < 0.0) discard;
  vec3 L = normalize(mix(sunLocal, sunTileX, uSpace) + Us * 1e-4);
  float elevL = dot(sunLocal, Us), elevS = dot(sunTileX, Us);
  if (uCube > 0.0 && uSpace > 0.0) {
    vec3 dg2 = uEnuG * U, a2 = abs(dg2);
    vec3 fn2 = a2.x >= a2.y && a2.x >= a2.z ? vec3(sign(dg2.x), 0.0, 0.0) : (a2.y >= a2.z
        ? vec3(0.0, sign(dg2.y), 0.0) : vec3(0.0, 0.0, sign(dg2.z)));
    float e2 = dot(sunTileX, normalize(mix(transpose(uEnuG) * fn2, U, 0.22)));
    elevS = e2;
  }
  float dayL = smoothstep(-0.10, 0.12, elevL), nightL = 1.0 - smoothstep(-0.22, 0.0, elevL);
  float dayS = smoothstep(mix(-0.10, -0.30, uCube), mix(0.12, 0.50, uCube), elevS), nightS = 1.0
      - smoothstep(mix(-0.22, -0.40, uCube), mix(0.0, 0.10, uCube), elevS);
  float elev = mix(elevL, elevS, uSpace), day = mix(dayL, dayS, uSpace), night = mix(nightL, nightS, uSpace);
  vec2 tuv = uTex.xy + vUV * uTex.zw;
  ivec2 t = clamp(ivec2(tuv * 512.0), ivec2(0), ivec2(511));
  vec4 b = texelFetch(uB, t, 0);
  float hi = floor(b.g * 255.0 + 0.5);
  bool present = mod(floor(hi / 4.0), 2.0) > 0.5;
  bool freeW = uTileF.z > 0.5; vec2 tileB = vUV * uWorld.zw * uWH;
  vec2 bq0 = freeW ? uTileF.xy + tileB : (uWorld.xy + vUV * uWorld.zw - 0.5) * uWH;
  vec2 dq0 = freeW ? tileB : bq0;
  float bpx0 = max(length(dFdx(dq0)), length(dFdy(dq0)));
  vec2 nWH = freeW ? vec2(16128.0) : uWH;
  vec2 puv = freeW ? uTileP + tileB / vec2(uTileF.w, uTileF.w * 0.5) : uWorld.xy + vUV * uWorld.zw;
  vec3 albedo, nrm = Us, nl = vec3(0.0, 0.0, 1.0); float shadow = 1.0, water = 0.0, light = 0.0;
  float voidK = 0.0; vec3 voidAlb = vec3(0.0);
  float endA = 1.0;
  float wDepth = 0.0;
  if (present) {
    vec4 a = texture(uA, tuv);
    albedo = a.rgb; water = step(0.002, a.a); wDepth = a.a * 255.0; light = floor(hi / 16.0) / 15.0;
    if (!freeW) { float stG = poleSqueeze(bq0.y, uWH.y); if (stG > 3.0) {
      vec2 bsG = vec2(textureSize(uBase, 0)), bu = (uWorld.xy + vUV * uWorld.zw - uBaseWin.xy) * uBaseWin.zw;
      vec4 pb = textureGrad(uBase, bu, dFdx(bu) + vec2((stG - 1.0) / bsG.x, 0.0), dFdy(bu));
      float gb = dot(pb.rgb, vec3(0.3, 0.55, 0.15));
      float kG = smoothstep(3.0, 12.0, stG);
      albedo = mix(albedo, mix(pb.rgb, vec3(gb), 0.18) * 0.92, kG);
      water = mix(water, 1.0 - smoothstep(0.9, 0.97, pb.a), kG);
      light *= 1.0 - kG;
    } }
    if (water < 0.5) {
      vec2 k = 0.55 / (uTexel * vec2(t.x == 0 || t.x == 511 ? 1.0 : 2.0, t.y == 0 || t.y == 511 ? 1.0 : 2.0));
      float de = (hgt(t + ivec2(1, 0)) - hgt(t - ivec2(1, 0))) * k.x, ds = (hgt(t + ivec2(0, 1)) - hgt(t - ivec2(0, 1)))
          * k.y;
      vec3 n = normalize(vec3(-de, ds, 1.0));
      nrm = n.x * E + n.y * N + n.z * Us; nl = n;
    }
#ifndef POTATO
    float th = mod(uTheta, 2.0 * PI); if (th > PI) th -= PI;
    float ang = th <= PI * 0.5 ? th : PI - th;
    float hor = (th <= PI * 0.5 ? b.b : b.a) * (PI * 0.5);
    shadow = mix(smoothstep(hor - 0.012, hor + 0.05, ang), 1.0, uSpace);
#endif
  } else {
    vec2 bs = vec2(textureSize(uBase, 0)), ws = freeW ? vec2(bs.y) : bs;
    vec2 buv = freeW ? uBaseT.xy + vUV * uBaseT.zw : (uWorld.xy + vUV * uWorld.zw - uBaseWin.xy) * uBaseWin.zw,
        buvN = uBaseTN.xy + vUV * uBaseTN.z;
    float kN = 0.0;
    if (freeW && uBaseTN.z > 0.0) {
      vec2 e = min(buvN, 1.0 - buvN);
      kN = smoothstep(0.02, 0.08, min(e.x, e.y)) * uBaseTN.w;
    }
    vec2 btM = buv * ws, btN = buvN * ws, wob = wobAt(btM, ws), wobN = wobAt(btN, ws);
    float lodW = freeW ? max(0.0, log2(max(length(dFdx(btM)), length(dFdy(btM))))) : 0.0,
        lodN = max(0.0, log2(max(length(dFdx(btN)), length(dFdy(btN)))));
    vec2 uM = buv + wob * 0.9 / ws, uN = buvN + wobN * 0.9 / ws, hx = vec2(0.5 / ws.x, 1.0 - 0.5 / ws.x);
    float tbM = freeW ? uBaseStep.x : uWH.x / bs.x, tbN = uBaseStep.y;
    if (uDim > 1.5) {
      vec2 dq = (vec2(wnoise2(bq0 / 40.0, nWH / 40.0), wnoise2(bq0 / 40.0 + 19.0, nWH / 40.0)) - 0.5) * 22.0
              + (vec2(wnoise2(bq0 / 11.0 + 5.0, nWH / 11.0), wnoise2(bq0 / 11.0 + 41.0, nWH / 11.0)) - 0.5) * 7.0;
      uM = buv + dq / (max(tbM, 1.0) * ws); uN = buvN + dq / (max(tbN, 1.0) * ws);
    }
    float stP = freeW ? 1.0 : poleSqueeze(bq0.y, uWH.y);
    vec4 c4 = stP > 1.3 ? textureGrad(uBase, uM, dFdx(uM) + vec2((stP - 1.0) / bs.x, 0.0), dFdy(uM)) : textureLod(uBase,
        freeW ? vec2(clamp(uM.x, hx.x, hx.y) * 0.5, uM.y) : uM, lodW);
    if (kN > 0.0) c4 = mix(c4, textureLod(uBase, vec2(0.5 + clamp(uN.x, hx.x, hx.y) * 0.5, uN.y), lodN), kN);
    vec3 c = c4.rgb;
    float sE = 1.0;
    if (uDim > 1.5) { sE = clamp((c4.a * 255.0 - 1.5) / 252.0, 0.0, 1.0); c = c4.rgb / max(sE, 0.004); }
    float g = dot(c, vec3(0.3, 0.55, 0.15));
    albedo = mix(c, vec3(g), 0.18) * 0.92;
    if (uDim < 0.5) water = 1.0 - smoothstep(0.9, 0.97, c4.a);
    if (uDim > 1.5) {
      float tpp = mix(max(length(dFdx(btM)), length(dFdy(btM))), max(length(dFdx(btN)), length(dFdy(btN))), kN);
      float aw = clamp(0.5 * tpp, 0.03, 0.5);
      endA = clamp((sE - 0.5) / (2.0 * aw) + 0.5, 0.0, 1.0);
      voidK = 1.0 - endA;
      voidAlb = voidCol(bq0);
    }
    if (uDim > 1.5 && endA > 0.0) {
      albedo = c;
      vec4 cn = freeW ? texelFetch(uBase, kN > 0.5 ? ivec2(clamp(floor(uN * ws), vec2(0.0), ws - 1.0))
          + ivec2(int(ws.x), 0) : ivec2(clamp(floor(uM * ws), vec2(0.0), ws - 1.0)), 0) : texelFetch(uBase,
          ivec2(mod(floor(uM * bs), bs)), 0);
      float gm = float(int(floor(cn.a * 255.0 + 0.5)) & 3) * (0.5 / 3.0), sh = min(gm / 0.27, 0.95);
      float f1 = 1.0 - smoothstep(0.6, 1.6, bpx0), f2 = 1.0 - smoothstep(3.0, 12.0, bpx0);
      float pt = smoothstep(0.3, 0.7, wnoise2(bq0 / 7.0 + 5.0, nWH / 7.0)) - 0.5;
      albedo *= 1.0 + (hq21(floor(bq0)) - 0.5) * 0.22 * f1 + (wnoise2(bq0 * 0.33, nWH * 0.33) - 0.5) * 0.22 * f2 + pt
          * 0.42 * (1.0 - smoothstep(6.0, 24.0, bpx0));
      float u = smoothstep(0.18, 0.82, 0.62 * wnoise2(bq0 / 9.0, nWH / 9.0) + 0.38
          * wnoise2(bq0 / 3.5 + 17.0, nWH / 3.5));
      float lNear = sh > 0.0 ? 0.9 * clamp((u - (1.0 - sh)) / sh, 0.0, 1.0) : 0.0;
      float pAny = 1.0 - pow(1.0 - sh, max(bpx0 * bpx0 / 30.0, 1.0));
      light = sqrt(mix(lNear * lNear, 0.81 * 0.75 * pAny, smoothstep(1.0, 6.0, bpx0)));
    }
  }
  if (endBack) { voidK = 1.0; voidAlb = voidCol(bq0); }
  float bDimK = 0.0, bLineK = 0.0;
  if (uBord.w > 0.0) {
    vec2 bq = vUV * uWorld.zw * uWH - uBord.xy;
    if (uBord.w > 1.5) bq = mod(bq + 0.5 * uWH, uWH) - 0.5 * uWH;
    float bd = bordDist(bq), bp = max(bpx0, 0.25);
    bDimK = smoothstep(0.0, max(1500.0, 60.0 * bp), bd); albedo *= 1.0 - 0.55 * bDimK;
    float bw = max(fwidth(bd), 0.02);
    bLineK = 0.85 * smoothstep(0.6, 3.0, bp) * (1.0 - smoothstep(bw * 0.7, bw * 1.8, abs(bd)));
    albedo = mix(albedo, vec3(0.13, 0.63, 1.0), bLineK);
  }
#ifndef POTATO
  float dCl = smoothstep(0.02, 0.2, elev);
  if (uCloudSh > 0.0 && dCl > 0.0) {
    vec2 off = uCloudOff;
    if (uFlat < 1.0) {
      vec2 en = vec2(dot(L, E), dot(L, N));
      off = mix(850.0 * vec2(en.x, -en.y) * min(4.0 / max(length(en), 1e-4), 1.0 / max(dot(L, Us), 0.05)), off, uFlat);
    }
    float lodS = uAzi > 0.5 ? max(uCloudLod, log2(max(bpx0 * float(textureSize(uCloudTex, 0).x) / uCWH.x,
        1.0))) : uCloudLod;
    shadow *= 1.0 - uCloudSh * dCl * cloudShade((uWorld.xy + vUV * uWorld.zw - 0.5) * uWH + off, lodS);
  }
#endif
  vec3 sunG = vec3(0.0), sunS = vec3(0.0), ambG = vec3(0.0), ambS = vec3(0.0);
#ifdef POTATO
  if (uSpace > 0.0)
#endif
  {
    if (uSpace < 1.0) { sunG = lightAt(0.0, elevL); ambG = lightAt(1.0, elevL); }
    if (uSpace <= 0.0) {} else if (uCube > 0.0) {
      vec3 sunColS = mix(vec3(1.0, 0.52, 0.26), vec3(1.0, 0.96, 0.88), smoothstep(0.0, 0.42, elevS));
      sunS = sunColS * dayS * 0.37; ambS = mix(vec3(0.085, 0.105, 0.18), vec3(0.62, 0.65, 0.71), dayS);
    } else { sunS = lightAt(2.0, elevS); ambS = lightAt(3.0, elevS); }
  }
  vec3 sunCol = mix(sunG, sunS, uSpace) / 0.37;
  vec3 col = vec3(0.0);
  if (!freeW) {
    float kF = smoothstep(1.5, 8.0, poleSqueeze(bq0.y, uWH.y));
    if (kF > 0.0) {
      nrm = normalize(mix(nrm, Us, kF));
      nl = normalize(mix(nl, vec3(0.0, 0.0, 1.0), kF));
      shadow = mix(shadow, 1.0, kF);
    }
  }
  float farL = uLightK.x > 0.0 ? smoothstep(3.0, 6.0, bpx0)
      * smoothstep(0.02, 0.06, bpx0 / uLightK.y) : smoothstep(4.0, 32.0, bpx0);
  float mAir = 1.0 / max(dot(Us, V), 0.03), airL = exp(-0.2 * (mAir - 1.0) - 0.3 * uAirK * mAir);
#ifdef POTATO
  if (uSpace < 1.0) {
    float shadeMC = min(nl.x * nl.x * 0.6 + nl.y * nl.y * 0.8 + nl.z * nl.z * (3.0 + nl.z) * 0.25, 1.0);
    col = albedo * shadeMC * texture(uLM, vec2(max(light, 0.0) * 15.0 + 0.5, 15.5) / 16.0).rgb;
  }
  if (uSpace > 0.0) {
#endif
  float dMoon = mix(pow(max(dot(nrm, -sunLocal), 0.0), 0.65) * nightL, pow(max(dot(nrm, -sunTileX), 0.0), 0.65)
      * nightS, uSpace);
  vec3 sunT = mix(sunG * (0.55 + 0.45 * pow(max(dot(nrm, sunLocal), 0.0), 0.65)), sunS
      * (0.55 + 0.45 * pow(max(dot(nrm, sunTileX), 0.0), 0.65)), uSpace);
  vec3 ambient = mix(ambG, ambS, uSpace);
  vec3 litS = albedo * min(ambient + sunT * shadow
      + vec3(0.42, 0.55, 0.85) * dMoon * shadow * 0.22 * mix(1.0, ${MOON_SPACE_K}, uSpace), vec3(1.0));
  float lampK = uDim < 0.5 ? 1.0 - farL : 1.0;
  if (water > 0.5 && uDim < 0.5) lampK *= 0.35 * exp(-wDepth / 3.0);
  lampK *= airL;
  float blkL = light / (4.0 - 3.0 * light);
  litS += albedo * vec3(1.0, 0.80, 0.55) * min(blkL * (0.15 + 2.45 * night), 1.0) * lampK;
#ifdef POTATO
  col = mix(col, litS, uSpace);
  }
#else
  col = litS;
#endif
  if (uDim > 0.5 && uDim < 1.5) {
    float relief = 0.74 + 0.26 * max(dot(nrm, normalize(Us + 0.7 * E + 0.25 * N)), 0.0);
    float sliced = present && hgt(t) - 64.0 >= uCut - 1.5 ? 1.0 : 0.0;
    vec3 lit = albedo * (vec3(0.50, 0.37, 0.34) * relief + vec3(1.0, 0.66, 0.36) * light * light * 0.75)
        + vec3(1.0, 0.42, 0.12) * pow(max(light, 0.0), 3.0) * 0.12;
    float lava = present ? smoothstep(0.55, 0.8, albedo.r) * smoothstep(0.75, 0.45, albedo.b) * step(0.7, light) : 0.0;
    if (lava > 0.0) {
      vec2 wp = freeW ? bq0 * 0.25 : (uWorld.xy + vUV * uWorld.zw) * vec2(6144.0, 3072.0);
      float lp = freeW ? 4032.0 : 6144.0;
      float m = wnoise(wp + uTime * 0.03, lp) * 0.6 + wnoise(wp * 3.0 - uTime * 0.05, lp * 3.0) * 0.4;
      lit = mix(lit, vec3(0.86, 0.30, 0.04) + vec3(0.14, 0.42, 0.20) * m, lava);
    }
    col = mix(lit, mix(albedo, vec3(dot(albedo, vec3(0.33))), 0.5) * 0.26, sliced);
    if (!present) {
      float lv = smoothstep(0.62, 0.8, albedo.r) * smoothstep(0.30, 0.12, albedo.b) * step(albedo.g, 0.55);
      col = mix(albedo * 0.62, albedo * 1.25 + vec3(0.10, 0.03, 0.0), lv);
    }
    if (uCrust > 0.0) {
      vec3 glow; vec4 cr = crust(puv, uCrust, uTime, glow);
      col = mix(col, cr.rgb * (0.10 + 0.90 * day) + glow, cr.a) + glow * (1.0 - cr.a) * 0.35;
    }
    col *= 1.0 - 0.45 * bDimK * uCrust;
  } else if (uDim > 1.5) {
    float relief = 0.70 + 0.30 * max(dot(nrm, normalize(Us + 0.7 * E + 0.3 * N)), 0.0);
#ifdef POTATO
    float far = 1.0;
#else
    float far = uSpace;
#endif
    // near the ground its the light of the voxels (with an average sun), so no seam between the two
    col = softTop(albedo * (mix(vec3(0.564, 0.488, 0.754), vec3(0.84, 0.82, 0.90), far) * relief
        + mix(vec3(1.0, 0.90, 0.80), vec3(0.45, 0.35, 0.50), far) * light * light));
    if (voidK > 0.0) col = mix(col, voidAlb, voidK);
    col *= mix(1.0, 0.22 + 0.78 * day, uSpace);
  }
  col = mix(col, max(col, vec3(0.10, 0.50, 0.85)), bLineK);
  vec2 wq = bq0; float wpx = bpx0;
  if (water > 0.0 && uDim < 0.5) {
#ifdef POTATO
    if (uSpace > 0.0 && elev > 0.0) {
      vec3 Hh = normalize(L + V);
      col += sunCol * pow(max(dot(Us, Hh), 0.0), 160.0) * 0.3 * uSpace * water;
    }
    float Fw = fresnel(dot(Us, V), 0.02) * water;
    col = mix(col, mix(skyRefl(uRot * reflect(-V, Us)), vec3(0.25, 0.4, 0.6) * day, uSpace), Fw);
#else
    float wv; vec2 sl = waves(mod(wq, 256.0), wpx, wv);
    vec3 nw = normalize(Us - sl.x * E + sl.y * N); if (dot(nw, V) < 0.02) nw = Us;
    float Fw = fresnel(max(dot(Us, V), 0.06), 0.02), a2 = 0.0016 + 2.0 * wv + 0.07 * smoothstep(40.0, 4000.0, wpx);
    vec3 rw = reflect(-V, Us); rw = normalize(rw + Us * max(0.06 - dot(rw, Us), 0.0));
    vec3 sky = mix(skyClouds(skyRefl(uRot * rw), vec3(dot(rw, E), dot(rw, N), dot(rw, Us)), wq, 63.0,
        lightAt(1.0, elevL) + lightAt(0.0, elevL) * 0.35), vec3(0.25, 0.4, 0.6) * day, uSpace);
    vec3 glint = elev > 0.0 ? sunCol * min(ggx(nw, V, L, a2, 0.02) * mix(1.16, 3.0, uSpace), 6.0)
        * shadow : moonGlint(nw, V, normalize(uMoonV * uRot), Us, a2, 0.02, night) * (1.0 - uSpace);
    col = mix(col, col * (1.0 - Fw) + sky * Fw + glint, water);
#endif
  }
  if (vSk > 0.0)
    col = mix(col, dot(col, vec3(0.3, 0.5, 0.2)) * vec3(1.05, 0.8, 0.62), smoothstep(1.5, 6.0, vSk * uSkirt));
  if (uLightK.x > 0.0 && night > 0.0) {
    float lf = uLightK.x * night * farL * airL;
    if (lf > 0.0) {
      vec2 luv = freeW ? uBaseT.xy + vUV * uBaseT.zw : uWorld.xy + vUV * uWorld.zw;
      vec4 lt = texture(uLights, luv);
      float cover = max(bpx0 / uLightK.y, 1.0), lv = 1.0
          - exp(-13.2 * (0.2 + 1.4 * smoothstep(0.1, 0.9, uSpace)) * (lt.r * pow(cover, 0.6) + lt.g));
      col += vec3(1.0, 0.72, 0.36) * lv * lf;
    }
  }
  float fres = pow(1.0 - max(dot(Us, V), 0.0), 3.0);
  col = mix(col, uRimCol * day, fres * 0.18 * uRim);
  float fog = 1.0 - exp(-length(vView) * uFog);
#ifdef POTATO
  col = mix(col, uFogCol, fog);
#else
  col = mix(col, fogDir(vView), fog);
#endif
  o = vec4(col, 1.0);
}`;

// ---------- voxel patches (real 3D blocks near the camera) ----------
const VOX_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform float uPosK;
layout(location=1) in vec2 aUV;
layout(location=2) in float aTex;
layout(location=3) in vec3 aCol;
layout(location=4) in float aFlags;
layout(location=5) in float aN;
layout(location=6) in float aLight;
uniform mat4 uProj; uniform vec3 uTV; uniform mat3 uRotT; uniform float uBendK;
uniform vec3 uOrigin;
uniform float uOvl;
out vec2 vUV;
out float vLayer;
out vec3 vCol;
out vec3 vN;
out vec3 vView;
out vec4 vF;
out vec3 vBlock;
out vec2 vLight;
out float vFlow;
flat out float vTier;
const vec3 NRM[7] = vec3[7](vec3(0,-1,0), vec3(0,1,0), vec3(0,0,-1), vec3(0,0,1), vec3(-1,0,0), vec3(1,0,0),
    vec3(0,1,0));
${BEND_GLSL}

void main() {
  vec3 b = aPos / uPosK;
  vec3 w = b + uOrigin;
  vec3 view = uTV + uRotT * bendMap(vec3(w.x, -w.z, w.y), uBendK);
  int ni = int(aN + 0.5);
  vec3 n = NRM[ni & 7];
  vN = vec3(n.x, -n.z, n.y);
  float f = aFlags;
  vF = vec4(mod(f, 4.0) / 3.0, mod(floor(f / 4.0), 2.0), mod(floor(f / 8.0), 2.0), mod(floor(f / 16.0), 2.0));
  if ((ni & 8) != 0) vF.x = 1.0 - (1.0 - vF.x) * 0.5;
  vTier = floor(aTex / 2048.0);
  vUV = aUV / 128.0;
  vLayer = aTex - vTier * 2048.0;
  vCol = aCol;
  vView = view;
  vBlock = b;
  vFlow = mod(floor(f / 64.0), 2.0);
  vLight = vec2(mod(aLight, 16.0), floor(aLight / 16.0)) / 15.0;
  float lay = float((ni / 16) & 3);
  if (lay > 0.0) view *= 1.0 - lay * 0.012 / max(length(view), 0.25);
  gl_Position = uProj * vec4(view, 1.0);
  if (mod(floor(f / 32.0), 2.0) > 0.5) gl_Position.z -= uOvl * gl_Position.w;
}`;
// fragment shader of a voxel. Texture arrays, shadow maps, water with depth, same fog as tiles
const VOX_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 vUV;
in float vLayer;
in vec3 vCol;
in vec3 vN;
in vec3 vView;
in vec4 vF;
in vec3 vBlock;
in vec2 vLight;
in float vFlow;
flat in float vTier;
uniform sampler2DArray uArr1, uArr2;
uniform highp sampler2DShadow uShadow, uShadowB;
uniform vec4 uShL, uShLB;
uniform vec4 uShO;
uniform vec4 uShK;
uniform highp sampler2DShadow uShadow2, uShadow2B; uniform vec4 uShL2, uShL2B, uShO2; uniform vec4 uShK2;
uniform float uFlowT;
uniform sampler2DArray uArr; uniform sampler2D uB;
uniform vec4 uH;
uniform float uY0;
uniform float uBorder;
uniform float uTheta, uFog; uniform vec3 uFogCol; uniform mat3 uRotT;
uniform float uSpace; uniform vec3 uSunS;
uniform sampler2D uCov; uniform vec3 uCovP;
uniform float uDim, uCut;
uniform float uCloudSh; uniform vec2 uCloudOff, uT; uniform vec3 uOrigin;
uniform sampler2D uTA, uSolidZ; uniform vec2 uWaveT; uniform float uDepthOnly, uUnder;
#ifdef POTATO
uniform sampler2D uLM;
#endif
out vec4 o;
const float PI = 3.14159265;
${CLOUD_GLSL}
${CLOUD3_GLSL}
${LIGHT_GLSL}
${WATER_GLSL}

float waterDepth(vec2 q, float y) {
  vec2 p = (uH.xy + q * uH.z) * 512.0 - 0.5, f = fract(p);
  ivec2 i = ivec2(floor(p)), oc = clamp(ivec2(floor(p + 0.5)), ivec2(0), ivec2(511));
  vec4 b = texelFetch(uB, oc, 0);
  float hi = floor(b.g * 255.0 + 0.5), top = floor(b.r * 255.0 + 0.5) + mod(hi, 4.0) * 256.0 - 64.0;
  if (texelFetch(uTA, oc, 0).a < 0.002 || abs(y - top - 0.875) > 1.2 + 1.0 / max(uH.z * 512.0, 0.05)) return -1.0;
  float a00 = texelFetch(uTA, clamp(i, ivec2(0), ivec2(511)), 0)
      .a, a10 = texelFetch(uTA, clamp(i + ivec2(1, 0), ivec2(0), ivec2(511)), 0).a;
  float a01 = texelFetch(uTA, clamp(i + ivec2(0, 1), ivec2(0), ivec2(511)), 0)
      .a, a11 = texelFetch(uTA, clamp(i + ivec2(1, 1), ivec2(0), ivec2(511)), 0).a;
  return mix(mix(a00, a10, f.x), mix(a01, a11, f.x), f.y) * 255.0;
}

vec3 shAt(vec3 w, vec4 L, float iz) { return vec3((w.x - w.y * L.x / L.y) * L.z, -w.z * iz, -w.y * L.w) * 0.5 + 0.5; }

float shOff(vec3 n, float facing, float tx, float c) {
  return n.z > 0.5 ? 0.03 : mix(0.55, tx * 1.4 + c, smoothstep(0.1, 0.5, facing));
}

float shBias(vec4 L, float tx, float c) { return (tx * 0.5 * min(L.y / max(abs(L.x), 0.05), 2.0) + c) * L.w * 0.5; }
float shEdge(vec3 s, float r) {
  return s.x > 0.004 && s.x < 0.996 && s.y > 0.004 && s.y < 0.996 && s.z > 0.0 && s.z < 1.0
      ? smoothstep(0.0, r, min(min(s.x, 1.0 - s.x), min(s.y, 1.0 - s.y))) : 0.0;
}
float shPcf(highp sampler2DShadow m, vec3 s, float t, float bias) {
  float lit = 0.0;
  for (int i = 0; i < 4; i++)
    lit += texture(m, vec3(s.xy + vec2(i < 2 ? -t : t, i == 0 || i == 2 ? -t : t), s.z - bias));
  return lit * 0.25;
}
void main() {
  vec3 tc = vec3(vUV, vLayer); vec2 gx = dFdx(vUV), gy = dFdy(vUV);
  vec2 wq = uWaveT + (vBlock + uOrigin).xz; float wpx = max(length(dFdx(wq)), length(dFdy(wq)));
  vec4 t = vTier < 0.5 ? textureGrad(uArr, tc, gx, gy) : (vTier < 1.5
      ? textureGrad(uArr1, tc, gx, gy) : textureGrad(uArr2, tc, gx, gy));
  if (vF.y > 0.5 && t.a < 0.4) discard;
  vec3 albedo = t.rgb * vCol;
#ifndef POTATO
  vec3 L = vec3(cos(uTheta), 0.0, sin(uTheta));
  float dayL = smoothstep(-0.10, 0.12, L.z), nightL = 1.0 - smoothstep(-0.22, 0.0, L.z),
      dayS = smoothstep(-0.10, 0.12, uSunS.z), nightS = 1.0 - smoothstep(-0.22, 0.0, uSunS.z);
  float elev = mix(L.z, uSunS.z, uSpace), day = mix(dayL, dayS, uSpace), night = mix(nightL, nightS, uSpace);
#endif
  vec3 n = normalize(vN);
  if (uCovP.z > 1.5) {
    ivec2 cc = ivec2(floor((uCovP.xy + vec2(vBlock.x - n.x * 0.02, vBlock.z + n.y * 0.02)) / 64.0));
    if (cc.x >= 0 && cc.y >= 0 && cc.x < 128 && cc.y < 128) {
      float g = texelFetch(uCov, cc, 0).g * 255.0;
      if (g > 0.5 && g < uCovP.z - 0.5) discard;
    }
  }
  if (uUnder > 0.5 && gl_FragCoord.z >= texelFetch(uSolidZ, ivec2(gl_FragCoord.xy), 0).r) discard; 
  if (uDepthOnly > 0.5) { if (vFlow > 0.5 && t.a < 0.02) discard; o = vec4(0.0); return; }
  float wA = 0.74;
  if (vF.z > 0.5 && uDim < 0.5) {
    float d = uH.w > 0.0 && n.z > 0.5 ? waterDepth(vec2(vBlock.x - uBorder, vBlock.z - uBorder), uY0 + vBlock.y) : -1.0;
    if (d < 0.0) d = 4.0;
    albedo = mix(albedo, (vec3(0.25, 0.45, 0.75) * vCol + vec3(0.10, 0.12, 0.10))
        * (1.0 - 0.55 * (1.0 - exp(-d / 22.0))), smoothstep(4.0, 20.0, d));
    float cv = abs(dot(normalize(-vView), uRotT * n));
    wA = min(0.94, 1.0 - exp(-0.25 - 0.17 * inversesqrt(max(1.0 - (1.0 - cv * cv) / 1.78, 0.3)) * d));
  }
#ifndef POTATO
  float shadow = 1.0, cov = 0.0;
  if (uH.w > 0.0) {
    vec2 q = vec2(vBlock.x - uBorder + n.x * 0.02, vBlock.z - uBorder - n.y * 0.02);
    ivec2 c = clamp(ivec2((uH.xy + q * uH.z) * 512.0), ivec2(0), ivec2(511));
    vec4 b = texelFetch(uB, c, 0);
    float hi = floor(b.g * 255.0 + 0.5);
    if (mod(floor(hi / 4.0), 2.0) > 0.5) {
      float top = floor(b.r * 255.0 + 0.5) + mod(hi, 4.0) * 256.0 - 64.0, y = uY0 + vBlock.y;
      float th = mod(uTheta, 2.0 * PI); if (th > PI) th -= PI;
      float ang = th <= PI * 0.5 ? th : PI - th, hor = (th <= PI * 0.5 ? b.b : b.a) * (PI * 0.5);
      shadow = smoothstep(hor - 0.012, hor + 0.05, ang);
    }
  }
  // the baked horizon above is only good for the overworld
  if (uDim > 0.5) shadow = 1.0;
  if (uShK.x > 0.0) {
    float facing = n.x * uShL.x + n.z * uShL.y;
    vec3 nb = vec3(n.x, n.z, -n.y), w = vBlock + uShO.xyz, wa = w + nb * shOff(n, facing, uShK.y, 0.05), wb = w + nb
        * shOff(n, facing, uShK.w, 0.05);
    vec3 sa = shAt(wa, uShL, uShO.w), sb = shAt(wb, uShLB, uShO.w);
    float ea = shEdge(sa, 0.06) * uShK.x, eb = uShK.z > 0.0 ? shEdge(sb, 0.06) * uShK.x : 0.0;
    if (ea + eb > 0.0) {
      float t = 0.5 / float(textureSize(uShadow, 0).x);
      float la = ea > 0.0 ? shPcf(uShadow, sa, t, shBias(uShL, uShK.y, 0.02)) : 1.0, lb = eb > 0.0
          ? shPcf(uShadowB, sb, t, shBias(uShLB, uShK.w, 0.02)) : 1.0;
      shadow = mix(mix(shadow, la, ea), mix(shadow, lb, eb), uShK.z); cov = mix(ea, eb, uShK.z);
    }
    if (uShK2.x > 0.0) {
      float facing2 = n.x * uShL2.x + n.z * uShL2.y;
      vec3 w2 = vBlock + uShO2.xyz, s2a = shAt(w2 + nb * shOff(n, facing2, uShK2.y, 0.03), uShL2, uShO2.w),
          s2b = shAt(w2 + nb * shOff(n, facing2, uShK2.w, 0.03), uShL2B, uShO2.w);
      float fa = shEdge(s2a, 0.12) * uShK2.x, fb = uShK2.z > 0.0 ? shEdge(s2b, 0.12) * uShK2.x : 0.0;
      if (fa + fb > 0.0) {
        float t2 = 0.5 / float(textureSize(uShadow2, 0).x);
        float la2 = fa > 0.0 ? shPcf(uShadow2, s2a, t2, shBias(uShL2, uShK2.y, 0.01)) : 1.0, lb2 = fb > 0.0
            ? shPcf(uShadow2B, s2b, t2, shBias(uShL2B, uShK2.w, 0.01)) : 1.0;
        shadow = mix(mix(shadow, la2, fa), mix(shadow, lb2, fb), uShK2.z); cov = max(cov, mix(fa, fb, uShK2.z));
      }
    }
  }
#endif
  float sky = vLight.y, blk = vLight.x / (4.0 - 3.0 * vLight.x);
#ifndef POTATO
  float shDim = mix(1.0, shadow, cov);
  shadow *= mix(smoothstep(0.70, 1.0, sky), 1.0, cov);
  vec3 sunG = lightAt(0.0, L.z), sunS = uSpace > 0.0 ? lightAt(2.0, uSunS.z) : vec3(0.0),
      sunCol = mix(sunG, sunS, uSpace) / 0.37;
  vec3 sunT = mix(sunG * (0.55 + 0.45 * pow(max(dot(n, L), 0.0), 0.65)), sunS
      * (0.55 + 0.45 * pow(max(dot(n, uSunS), 0.0), 0.65)), uSpace);
  if (uCloudSh > 0.0 && elev > 0.02)
    shadow *= 1.0 - uCloudSh * smoothstep(0.02, 0.2, elev) * cloudShade(uT + (vBlock + uOrigin)
        .xz + uCloudOff, uCloudLod);
  float dMoon = mix(pow(max(dot(n, -L), 0.0), 0.65) * nightL, pow(max(dot(n, -uSunS), 0.0), 0.65) * nightS, uSpace);
#endif
  float face = n.z > 0.5 ? 1.0 : (n.z < -0.5 ? 0.55 : (abs(n.y) > 0.5 ? 0.86 : 0.74));
  float ao = mix(0.52, 1.0, vF.x);
#ifdef POTATO
  float faceMC = n.z > 0.5 ? 1.0 : (n.z < -0.5 ? 0.5 : (abs(n.y) > 0.5 ? 0.8 : 0.6));
  vec3 col = albedo * mix(0.4, 1.0, vF.x) * faceMC * texture(uLM, (vLight * 15.0 + 0.5) / 16.0).rgb;
#else
  float skyL = sky / (4.0 - 3.0 * sky);
  vec3 ambient = mix(lightAt(1.0, L.z), uSpace > 0.0 ? lightAt(3.0, uSunS.z) : vec3(0.0), uSpace) * face
      * (0.06 + 0.94 * skyL);
  vec3 col = albedo * ao * min(ambient + sunT * face * shadow + vec3(0.42, 0.55, 0.85) * dMoon * shadow * 0.22
    + vec3(1.0, 0.80, 0.55) * blk * face * (1.0 - 0.85 * day * skyL), vec3(1.0));
#endif
  if (uDim > 0.5) {
#ifdef POTATO
    vec3 amb = uDim < 1.5 ? vec3(0.50, 0.37, 0.34) : vec3(0.84, 0.82, 0.90);
    col = albedo * ao * min(amb * face + vec3(1.0, 0.80, 0.55) * blk * face * (uDim < 1.5 ? 1.25 : 0.5), vec3(1.0));
#else
    // no sun in the nether, just lava and fire. In the end the bright spot of the sky makes the shadows
    vec3 amb = vec3(0.36, 0.27, 0.25), lamp = vec3(1.50, 1.15, 0.80) * pow(vLight.x, 1.35);
    if (uDim > 1.5) {
      amb = vec3(0.27, 0.235, 0.39) + vec3(0.50, 0.43, 0.62) * (0.25 + 0.75 * max(dot(n, L), 0.0)) * shDim;
      lamp = vec3(1.25, 1.13, 1.0) * pow(vLight.x, 1.5);
    }
    // the last part is for blocks that glow, they are bright themselves and not only around them
    col = softTop(albedo * ((amb * face + lamp * (0.5 + 0.5 * face)) * ao + smoothstep(0.74, 1.0, vLight.x) * 0.35));
#endif
    if (uDim < 1.5 && n.z > 0.5 && uY0 + vBlock.y >= uCut - 0.02)
      col = mix(albedo, vec3(dot(albedo, vec3(0.33))), 0.5) * 0.20;
  }
  float alpha = 1.0;
  if (vF.z > 0.5) {
    vec3 V = transpose(uRotT) * normalize(-vView);
    alpha = wA;
    if (uDim < 0.5) {
#ifndef POTATO
      float wv = 0.0; vec2 sl = n.z > 0.5 ? waves(mod(wq, 256.0), wpx, wv) : vec2(0.0);
      vec3 nw = n.z > 0.5 ? normalize(vec3(-sl.x, sl.y, 1.0)) : n; if (dot(nw, V) < 0.02) nw = n;
      vec3 Ls = normalize(mix(L, uSunS, uSpace)); float a2 = 0.0016 + 2.0 * wv + 0.07 * smoothstep(40.0, 4000.0, wpx);
      vec3 glint = (elev > 0.0 ? sunCol * ggx(nw, V, Ls, a2, 0.02) * shadow
          * 1.16 : moonGlint(nw, V, normalize(uMoonV * uRotT), vec3(0.0, 0.0, 1.0), a2, 0.02, night) * (1.0 - uSpace))
          * step(0.5, n.z);
#else
      vec3 nw = n, glint = vec3(0.0);
#endif
      vec3 rw = reflect(-V, n); if (n.z > 0.5) rw = normalize(vec3(rw.xy, max(rw.z, 0.06)));
      vec3 skyC = skyRefl(uRotT * rw);
#ifndef POTATO
      skyC = skyClouds(skyC, rw, uT + (vBlock + uOrigin)
          .xz, uY0 + vBlock.y, lightAt(1.0, L.z) + lightAt(0.0, L.z) * 0.35);
#endif
      float Fw = n.z > 0.5 ? fresnel(max(dot(n, V), 0.06), 0.02) : 0.0;
      vec3 prem = col * wA * (1.0 - Fw) + skyC * (Fw * smoothstep(0.4, 0.95, sky)) + glint;
      alpha = 1.0 - (1.0 - wA) * (1.0 - Fw); col = prem / alpha;
    }
#ifndef POTATO
    else {
      vec3 Hh = normalize((elev > 0.0 ? L : -L) + V);
      col += (elev > 0.0 ? mix(vec3(1.0, 0.52, 0.26), vec3(1.0, 0.96, 0.88), smoothstep(0.0, 0.42, elev))
          * day : vec3(0.5, 0.6, 0.9) * night * 0.35) * pow(max(dot(n, Hh), 0.0), 160.0) * shadow * 0.12;
    }
#endif
  }
  if (vFlow > 0.5) { alpha = t.a; if (alpha < 0.02) discard;
#ifndef POTATO
    if (uDim < 0.5) {
      vec3 Vg = transpose(uRotT) * normalize(-vView), ng = dot(n, Vg) < 0.0 ? -n : n, rg = reflect(-Vg, ng),
          Ls = normalize(mix(L, uSunS, uSpace));
      float Fg = fresnel(dot(ng, Vg), 0.04);
      vec3 prem = col * alpha * (1.0 - Fg) + skyRefl(uRotT * rg)
          * (Fg * smoothstep(0.4, 0.95, sky) * mix(0.3, 1.0, smoothstep(-0.3, 0.05, rg.z)))
        + (elev > 0.0 ? sunCol * ggx(ng, Vg, Ls, 0.004, 0.04) * shadow
            * 1.16 : moonGlint(ng, Vg, normalize(uMoonV * uRotT), vec3(0.0, 0.0, 1.0), 0.004, 0.04, night)
            * (1.0 - uSpace));
      alpha = 1.0 - (1.0 - alpha) * (1.0 - Fg); col = prem / alpha;
    }
#endif
  }
  if (vF.w > 0.5) {
    vec2 lp = mod(wq, 256.0); float m = 0.6 * wval(lp / 8.0, 32.0) + 0.4 * wval(lp / 3.2, 80.0);
    col = albedo * vec3(1.12, 1.06, 1.0) * (0.84 + 0.32 * m) + vec3(0.22, 0.13, 0.03) * smoothstep(0.42, 0.8, albedo.g)
        + vec3(0.30, 0.15, 0.02) * smoothstep(0.62, 0.85, m);
  }
  float fog = 1.0 - exp(-length(vView) * uFog);
#ifdef POTATO
  o = vec4(mix(col, uFogCol, fog) * alpha, alpha);
#else
  o = vec4(mix(col, fogDir(vView), fog) * alpha, alpha);
#endif
}`;

const SKY_VS = `#version 300 es
layout(location=0) in vec2 aPos; out vec2 vNdc;
void main() { vNdc = aPos; gl_Position = vec4(aPos, 0.999, 1.0); }`;

// ---------- sky and atmosphere ----------
const SKY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform mat3 uV2G; uniform vec2 uTan; uniform vec3 uEye, uSun, uSunSpace, uUp;
uniform float uR, uSkyMix, uDay, uDusk, uSunSize, uRim, uCube, uDim, uPart;
uniform float uAirRe, uAirAlt, uAirFlat, uSunTan; uniform vec3 uAirUp; float uJit, gSee = 1.0;
uniform float uAtmH, uAtmM, uAtmSun, uAtmExp; uniform vec3 uAtmR, uAtmGlow, uAtmA;
uniform float uAtmPK, uAtmMS, uAtmPC, uSunLow;
uniform vec3 uRimCol;
uniform mat3 uG2S;
uniform vec4 uSunPhys, uSunB, uGlare; uniform mat3 uSunM; uniform float uSunCube, uAtmFW; uniform vec3 uTwi;
uniform sampler2D uSunTex, uMoonTex; uniform float uHasTex;
out vec4 o;
float hash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x),
      f.y),
             mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x),
                 mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
vec3 sprite(vec3 d, vec3 c, float size, sampler2D tex, vec3 flat_, out float cover) {
  cover = 0.0; float sd = dot(d, c); if (sd <= 0.0) return vec3(0.0);
  vec3 sx = normalize(cross(c, vec3(0.0, 1.0, 0.0013))), sy = cross(sx, c);
  vec2 p = vec2(dot(d, sx), dot(d, sy)) / sd;
  if (max(abs(p.x), abs(p.y)) > size) return vec3(0.0);
  vec2 uv = p / size * 0.5 + 0.5;
  if (uHasTex > 0.5) { vec4 t = texture(tex, vec2(uv.x, 1.0 - uv.y)); cover = t.a; return t.rgb; }
  cover = 1.0; return flat_;
}

float airH(float re, float a, float mu, float t) {
  float ra = re + a, q = 2.0 * t * ra * mu + t * t;
  return a + q / (sqrt(max(ra * ra + q, 0.0)) + ra);
}

float airOut(float re, float a, float mu, float top) {
  float ra = re + a, x = (top - a) * (2.0 * re + top + a), bm = ra * mu, sq = sqrt(max(bm * bm + x, 0.0));
  return bm > 0.0 ? x / (bm + sq) : sq - bm;
}
float boxSdA(vec3 p, float b) {
  vec3 q = abs(p) - vec3(b);
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}
bool hitsBox(vec3 o, vec3 d, float b, out float t) {
  vec3 inv = 1.0 / d, t0 = (-b - o) * inv, t1 = (b - o) * inv, tn = min(t0, t1), tf = max(t0, t1);
  float tN = max(tn.x, max(tn.y, tn.z)), tF = min(tf.x, min(tf.y, tf.z)); t = tN;
  return tN < tF && tN > 0.0;
}

uniform mat3 uAirM; uniform vec3 uAirO; uniform float uCubeB;

vec4 airCube(vec3 o, vec3 d, vec3 sunC) {
  float b = uCubeB, top = 7.0 * uAtmH, Rb = b * 1.7321 + top;
  vec4 none = vec4(0.0, 0.0, 0.0, 1.0);
  float bb = dot(o, d), c = dot(o, o) - Rb * Rb, disc = bb * bb - c;
  if (disc <= 0.0) return none;
  float sq = sqrt(disc), t0 = max(-bb - sq, 0.0), t1 = -bb + sq, th;
  if (t1 <= t0) return none;
  if (hitsBox(o, d, b, th)) { if (th < 4.0 * uAtmH) return none; t1 = min(t1, th); }
  float tc = t0, dmin = 1e12, tt = t0;
  for (int i = 0; i < 14; i++) {
    float sd = boxSdA(o + d * tt, b);
    if (sd < dmin) { dmin = sd; tc = tt; } if (sd < 4.0 || tt > t1) break;
    tt += max(sd, 8.0);
  }
  tc = clamp(tc, t0, t1); float la = tc - t0, lb = t1 - tc;
  la = min(la, 14.0 * uAtmH); lb = min(lb, 14.0 * uAtmH);
  float cs = dot(d, sunC), pR = 0.75 * (1.0 + cs * cs), pM = 0.75 + 0.25 * 0.4224 / pow(1.5776 - 1.52 * cs, 1.5);
  vec3 bR = uAtmR / uAtmH; float bM = uAtmM / uAtmH;
  vec3 tau = vec3(0.0), L = vec3(0.0);
  for (int i = 0; i < 10; i++) {
    float u = (float(i) + uJit) / 10.0 * 2.0 - 1.0, w = abs(u), side = u < 0.0 ? la : lb;
    float t = tc + sign(u) * side * w * sqrt(w), dt = side * 1.5 * sqrt(w) * 0.2;
    vec3 p = o + d * t; float rho = exp(-max(boxSdA(p, b), 0.0) / uAtmH);
    vec3 dtau = (bR + bM + uAtmA / uAtmH) * (rho * dt);
    vec3 lit = vec3(0.0); float ts;
    if (uAtmSun > 0.5 && !hitsBox(p, sunC, b, ts)) {
      float pb = dot(p, sunC), ls = -pb + sqrt(max(pb * pb - dot(p, p) + Rb * Rb, 0.0)), sum = 0.0;
      for (int j = 0; j < 3; j++) {
        float v = (float(j) + 0.5) / 3.0;
        sum += exp(-max(boxSdA(p + sunC * (ls * v * v), b), 0.0) / uAtmH) * (ls * 2.0 * v / 3.0);
      }
      lit = exp(-(bR + bM + uAtmA / uAtmH) * sum);
    }
    L += exp(-(tau + dtau * 0.5)) * (rho * dt) * ((bR * pR + bM * pM) * lit + (bR + bM) * uAtmGlow);
    tau += dtau;
  }
  float top3 = max(L.r, max(L.g, L.b));
  L = mix(1.0 - exp(-L * uAtmExp), L * ((1.0 - exp(-top3 * uAtmExp)) / max(top3, 1e-6)), 0.5);
  float lum = dot(L, vec3(0.30, 0.55, 0.15));
  gSee = exp(-tau.g * 0.5); return vec4(L, gSee * (1.0 - smoothstep(0.03, 0.42, lum)));
}

vec4 air(float a, float mu, float cs, float mus) {
  float re = uAirRe, top = 7.0 * uAtmH, ra = re + a, bm = ra * mu, t0 = 0.0, t1;
  vec4 none = vec4(0.0, 0.0, 0.0, 1.0);
  if (a >= top) {
    float x = (a - top) * (2.0 * re + top + a), disc = bm * bm - x;
    if (mu >= 0.0 || disc <= 0.0) return none;
    float sq = sqrt(disc); t0 = x / (sq - bm); t1 = sq - bm;
  } else t1 = airOut(re, a, mu, top);
  if (mu < 0.0 && a > 0.0) {
    float c = a * (2.0 * re + a), dg = bm * bm - c;
    if (dg > 0.0) { float tg = c / (sqrt(dg) - bm); if (tg < 4.0 * uAtmH) return none; t1 = min(t1, tg); }
  }
  float tc = clamp(-bm, t0, t1), la = tc - t0, lb = t1 - tc;
  float pR = 0.75 * (1.0 + cs * cs), pM = 0.75 + 0.25 * 0.4224 / pow(1.5776 - 1.52 * cs, 1.5) + uAtmFW * 0.19
      / pow(1.81 - 1.8 * cs, 1.5);
  vec3 bR = uAtmR / uAtmH; float bM = uAtmM / uAtmH;
  vec3 tau = vec3(0.0), L = vec3(0.0);
  for (int i = 0; i < 10; i++) {
    float u = (float(i) + uJit) / 10.0 * 2.0 - 1.0, w = abs(u), side = u < 0.0 ? la : lb;
    float t = tc + sign(u) * side * w * sqrt(w), dt = side * 1.5 * sqrt(w) * 0.2;
    float h = airH(re, a, mu, t), rho = exp(-max(h, 0.0) / uAtmH);
    vec3 dtau = (bR + bM + uAtmA / uAtmH) * (rho * dt);
    vec3 lit = vec3(0.0), msL = vec3(0.0);
    if (uAtmSun > 0.5) {
      float ms = clamp((ra * mus + t * cs) / (re + h), -1.0, 1.0), q = h / (uR + h);
      if (!(ms < 0.0 && ms * ms > 2.0 * q - q * q)) {
        float Rp = uR * uAtmPK, ls = airOut(Rp, h, ms, top), sum = 0.0;
        for (int j = 0; j < 3; j++) {
          float v = (float(j) + 0.5) / 3.0;
          sum += exp(-max(airH(Rp, h, ms, ls * v * v), 0.0) / uAtmH) * (ls * 2.0 * v / 3.0);
        }
        lit = exp(-(bR + bM + uAtmA / uAtmH) * sum);
      }
      msL = (uAtmMS * 0.5 * clamp((ms + 0.35) / 0.45, 0.0, 1.0) / bR.b) * bR;
    }
    L += exp(-(tau + dtau * 0.5)) * (rho * dt) * ((bR * pR + bM * pM) * lit + (bR + bM) * (uAtmGlow + msL));
    tau += dtau;
  }
  float top3 = max(L.r, max(L.g, L.b));
  L = mix(1.0 - exp(-L * uAtmExp), L * ((1.0 - exp(-top3 * uAtmExp)) / max(top3, 1e-6)), 1.0 - uAtmPC);
  float lum = dot(L, vec3(0.30, 0.55, 0.15));
  gSee = exp(-tau.g * 0.5); return vec4(L, gSee * (1.0 - smoothstep(0.03, 0.42, lum)));
}
void main() {
  vec3 d = normalize(uV2G * normalize(vec3(vNdc * uTan, -1.0)));
  if (uPart > 0.5) {
    uJit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    vec4 a;
    if (uCube > 0.5 && uAirFlat < 1.0) {
      a = airCube(uAirM * uEye + uAirO, uAirM * d, uAirM * uSun);
      if (uAirFlat > 0.0) a = mix(a, air(uAirAlt, dot(d, uAirUp), dot(d, uSun), dot(uAirUp, uSun)), uAirFlat);
    }
    else a = air(uAirAlt, dot(d, uAirUp), dot(d, uSun), dot(uAirUp, uSun));
    vec4 a0 = a;
    { float cd = dot(d, uSun), tn = cd > 0.0 ? sqrt(max(1.0 - cd * cd, 0.0)) / cd : 1e9, dm = 1.0
        - smoothstep(uSunTan * 1.05, uSunTan * 1.5, tn); a.a = mix(a.a, gSee, dm);
      float lowD = dm * uSunLow; a.a = mix(a.a, 1.0, lowD); a.rgb *= 1.0 - 0.85 * lowD; }
    if (uSunPhys.w > 0.0) {
      vec3 ds = uG2S * d, c = uSunB.xyz; float cd = dot(ds, c), sn = length(ds - c * cd), on = 0.0, th0;
      if (cd > 0.0)
        on = uSunCube > 0.5 ? (hitsBox(uSunM * (-c), uSunM * ds, uSunB.w * 0.8, th0) ? 1.0 : 0.0) : step(sn, uSunB.w);
      on *= 1.0 - exp(-17.0 * max(uSunPhys.r, max(uSunPhys.g, uSunPhys.b)));
      vec4 b = a0;
      float th = max(atan(sn, cd) - uSunB.w * (uSunCube > 0.5 ? 0.9 : 1.0), 0.0) / uSunB.w;
      vec3 g = 14.0 * uSunPhys.rgb * (uGlare.x / (1.0 + th * th / (uGlare.y * uGlare.y)) + uGlare.z
          / (1.0 + th * th / (uGlare.w * uGlare.w))) * step(0.0, cd);
      b.rgb = 1.0 - (1.0 - b.rgb) * exp(-g); b.a *= exp(-g.g);
      b.a = mix(b.a, 1.0, on); b.rgb *= 1.0 - on;
      a = mix(a, b, uSunPhys.w);
    }
    o = a; return;
  }
  vec3 col = vec3(0.0);
  float inAir = uDim > 0.5 && uDim < 1.5 ? 1.0 - uSkyMix : 1.0;
  col *= inAir;
  vec3 sx = d - uSun * dot(d, uSun);
  col += vec3(1.0, 0.82, 0.55) * exp(-length(sx) / (uSunSize * 2.2)) * step(0.0, dot(d, uSun)) * 0.55 * inAir;
  o = vec4(col, 1.0);
}`;

// GLSL. Colors of the light that falls on clouds (sun through the air, sky, night glow, moon)
const CLOUD_LIGHT_GLSL = `
uniform float uNightK;

vec3 cloudSunT(float sc) {
  float e = clamp(sc, 0.0, 1.0), m = 1.0 / (e + 0.50572 * pow(asin(e) * 57.29578 + 6.07995, -1.6364));
  return exp(-vec3(0.022, 0.060, 0.140) * (m - 1.0)) * smoothstep(-0.04, 0.05, sc);
}

float cloudMs(float tau) { return 1.0 / (1.0 + 0.28 * tau); }

vec3 cloudSky(float sc) {
  return mix(vec3(0.62, 0.52, 0.58), vec3(0.58, 0.68, 0.90), smoothstep(0.02, 0.35, sc)) * smoothstep(-0.20, 0.10, sc);
}

vec3 cloudNight(float sc) {
  return (vec3(0.085, 0.105, 0.18) * mix(${NIGHT_SPACE_K}, 1.0, uNightK)
      + vec3(0.42, 0.55, 0.85) * 0.22 * pow(clamp(-sc, 0.0, 1.0), 0.65) * mix(${MOON_SPACE_K}, 1.0, uNightK))
      * (1.0 - smoothstep(-0.22, 0.02, sc)) * 0.9;
}

vec3 cloudNightAmb(float sc) {
  return vec3(0.085, 0.105, 0.18) * (1.0 - smoothstep(-0.22, 0.02, sc)) * 0.9 * mix(${NIGHT_SPACE_K}, 1.0, uNightK);
}
vec3 cloudMoon(float sc) {
  return vec3(0.42, 0.55, 0.85) * 0.22 * pow(clamp(-sc, 0.0, 1.0), 0.65) * (1.0 - smoothstep(-0.22, 0.02, sc)) * 0.9
      * mix(${MOON_SPACE_K}, 1.0, uNightK);
}

const vec3 CLOUD_GROUND = vec3(0.30, 0.34, 0.22);

vec3 cloudKnee(vec3 L) { return min(L, vec3(0.72)) + 0.24 * (1.0 - exp(-max(L - 0.72, 0.0) / 0.24)); }`;

// GLSL. Clouds around a cube world, finds the map spot and sun angle for a point on the box
const CUBE_CLOUD_GLSL = `
float gBl = 0.0; bool gAziBox = false; vec3 gBo = vec3(0.0), gBd = vec3(0.0);
float boxH(vec3 p) { vec3 q = abs(p); return max(q.x, max(q.y, q.z)) - gBl; }
bool crossBox(vec3 o, vec3 d, float B, out float tIn, out float tOut) {
  vec3 inv = 1.0 / d, t0 = (-B - o) * inv, t1 = (B - o) * inv, tn = min(t0, t1), tf = max(t0, t1);
  tIn = max(max(tn.x, max(tn.y, tn.z)), 0.0); tOut = min(tf.x, min(tf.y, tf.z));
  return tIn < tOut && tOut > 0.0;
}
vec2 globeXZ(vec3 ng) {
  return vec2(atan(ng.x, ng.z) / (2.0 * PI) * uWH.x, uZeq - asin(clamp(ng.y, -1.0, 1.0)) / PI * uWH.y);
}
void cubeBox(vec3 ee, vec3 de, vec3 dg, float re) {
  gAziBox = uAzi > 1.5; gBl = gAziBox ? re : uR * 0.8;
  gBo = gAziBox ? transpose(uCubeM) * (ee + vec3(0.0, 0.0, boxMid(re))) : uEye;
  gBd = gAziBox ? transpose(uCubeM) * de : dg;
}

struct CubePt { vec2 xz; float sunC, gs, r; vec3 ng; };
CubePt cubePlace(vec3 p, vec3 pe, float re) {
  CubePt c; c.r = 0.0; c.ng = vec3(0.0); c.gs = 0.0;
  if (gAziBox) {
    vec3 dir = normalize(uCubeM * p), nf = uCubeM * globeFace(p);
    float hd = length(dir.xy); c.r = acos(clamp(dir.z, -1.0, 1.0)) * re;
    vec2 fl = hd > 1e-6 ? dir.xy / hd * c.r : vec2(0.0); c.xz = vec2(uT.x + fl.x, uT.y - fl.y);
    if (uGlobe.w > 0.0) c.xz = mix(c.xz, fixedXZ(dir, uT), uGlobe.w);
    c.sunC = dot(normalize(mix(nf, dir, 0.22)), vec3(uSunEN, dot(uUpF, uSun)));
  } else {
    vec3 ng = normalize(p);
    c.ng = ng;
    c.xz = globeXZ(ng);
    c.sunC = dot(normalize(mix(globeFace(p), ng, 0.22)), uSun);
    c.gs = 1.0 - uFlat;
    if (uFlat > 0.0) {
      float wf = uFlat * (1.0 - smoothstep(0.7 * uMixD, 1.2 * uMixD, length(pe.xy)));
      vec2 dl = mod(vec2(uT.x + pe.x, uT.y - pe.y) - c.xz + uWH * 0.5, uWH) - uWH * 0.5;
      c.xz += dl * wf; c.sunC = mix(c.sunC, dot(uUpF, uSun), wf); c.gs = 1.0 - wf;
    }
  }
  return c;
}
`;
// simple flat clouds. Potato mode, and while the volumetric shader is still compiling
const CLOUD_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
${CLOUD_LIGHT_GLSL}
uniform mat3 uV2G, uRotT; uniform vec2 uTan, uT, uSunEN, uP; uniform vec3 uEye, uTV, uSun, uUpF, uFogCol;
uniform mat3 uCubeM; uniform float uR, uRe, uHc, uFlat, uZeq, uFogK, uFogD, uVis, uBendH, uCube, uMixD, uAzi;
${GLOBE_GLSL}

out vec4 o;
const float PI = 3.14159265;
${CLOUD_GLSL}
${CLOUD3_GLSL}
${CUBE_CLOUD_GLSL}
float airH(float re, float a, float mu, float t) {
  float ra = re + a, q = 2.0 * t * ra * mu + t * t;
  return a + q / (sqrt(max(ra * ra + q, 0.0)) + ra);
}
void main() {
  vec3 dv = normalize(vec3(vNdc * uTan, -1.0));
  mat3 v2e = transpose(uRotT);
  vec3 de = v2e * dv, ee = -(v2e * uTV);
  float re = uRe, hz2 = dot(ee.xy, ee.xy);
  float a = (hz2 + ee.z * ee.z + 2.0 * ee.z * re) / (sqrt(hz2 + (ee.z + re) * (ee.z + re)) + re);
  vec3 upE = normalize(vec3(ee.xy, ee.z + re));
  float mu = dot(de, upE), ra = re + a, bm = ra * mu, t, graze = 1.0;
  vec2 xz; float sunC, r = 0.0, muL = abs(mu), gs = 1.0 - uFlat; bool below = a < uHc;
  if ((uCube > 0.5 && uFlat < 1.0) || uAzi > 1.5) {
    cubeBox(ee, de, uV2G * dv, re); float tN, tF, lN, lF;
    if (!crossBox(gBo, gBd, gBl + uHc, tN, tF)) discard;
    bool land = crossBox(gBo, gBd, gBl, lN, lF), inside = tN <= 0.0;
    if (inside) { if (land && lN > 0.0) discard; t = tF; } else { if (!land) discard; t = tN; }
    vec3 p = gBo + gBd * t; CubePt c = cubePlace(p, ee + de * t, re);
    xz = c.xz; sunC = c.sunC; gs = c.gs; r = c.r; muL = abs(dot(gBd, globeFace(p))); below = inside;
  } else {
  if (a < uHc) {
    if (mu < 0.0 && a > 0.0 && bm * bm - a * (2.0 * re + a) > 0.0) discard;
    float x = (uHc - a) * (2.0 * re + uHc + a), sq = sqrt(max(bm * bm + x, 0.0));
    t = bm > 0.0 ? x / (bm + sq) : sq - bm;
  } else {
    float x = (a - uHc) * (2.0 * re + uHc + a), disc = bm * bm - x;
    if (mu >= 0.0 || disc <= 0.0) discard;
    t = x / (sqrt(disc) - bm);
    graze = mix(1.0, smoothstep(-0.003, 0.0004, (bm * bm - a * (2.0 * re + a)) / (ra * ra)),
        smoothstep(3000.0 * uSC, 14000.0 * uSC, a - uHc));
  }
  vec3 pe = ee + de * t; float hz = length(pe.xy); r = atan(hz, re + pe.z) * re;
  vec2 fl = hz > 1e-6 ? pe.xy / hz * r : vec2(0.0); xz = vec2(uT.x + fl.x, uT.y - fl.y);
  if (uGlobe.w > 0.0) xz = mix(xz, fixedXZ(normalize(vec3(pe.xy, pe.z + re)), uT), uGlobe.w);
  vec3 pg = uEye + (uV2G * dv) * t; sunC = dot(uUpF, uSun);
  if (uAzi > 0.5) sunC = dot(normalize(vec3(pe.xy, pe.z + re)), vec3(uSunEN, dot(uUpF, uSun)));
  if (uFlat < 1.0) {
    vec3 ng = normalize(pg);
    vec2 g = vec2(atan(ng.x, ng.z) / (2.0 * PI) * uWH.x, uZeq - asin(clamp(ng.y, -1.0, 1.0)) / PI * uWH.y);
    vec2 dlt = mod(xz - g + uWH * 0.5, uWH) - uWH * 0.5;
    xz = g + dlt * uFlat; sunC = mix(dot(ng, uSun), sunC, uFlat);
  }
  }
  float lodC = uCloudLod + gs * log2(1.0 / max(cos((uZeq - xz.y) / uWH.y * PI), 0.03));
  if (uAzi > 0.5)
    lodC = max(uCloudLod, log2(max(length(fwidth(xz)) * float(textureSize(uCloudTex, 0).x) / uCWH.x, 1.0)));
  float th = cloudAtL(xz, lodC);
  if (th <= 0.001) discard;
  if (uNoiseOn > 0.5) {
    float cov = coverOf(th), lodH = log2(max(length(fwidth(xz)) / 48.0, 1.0)), far = smoothstep(1.5, 3.0, lodH);
    float b = far < 1.0 ? heapBody(cov, 0.3, heapN(xz, uHc + 180.0, lodH).r) : 0.0;
    th = mix(th * smoothstep(-0.02, 0.3, b) * 1.3, th * (0.4 + 0.6 * cov), far); if (th <= 0.01) discard;
  }
  float tau = 9.0 * th, Td = cloudMs(tau), sc = sunC + 0.5 * sqrt(2.0 * uHc / uR), mus = clamp(sc, 0.0, 1.0);
  float cs = dot(normalize(uV2G * dv), uSun);
  vec3 sunT = cloudSunT(sc), L;
  if (below)
    L = sunT * ((0.25 + 0.75 * sqrt(mus)) * (0.10 + 0.80 * Td) + 1.2 * pow(max(cs, 0.0), 8.0) * exp(-tau * 0.5))
        + cloudSky(sc) * (0.20 + 0.26 * Td) + CLOUD_GROUND * sunT * mus * 0.25;
  else L = sunT * (0.30 + 0.70 * mus) * (0.90 - 0.22 * Td) + cloudSky(sc) * 0.28;
  L += cloudNight(sunC) * (0.55 + 0.45 * Td);
  vec3 col = cloudKnee(L);
  float alpha = (1.0 - exp(-th * 5.0 / max(muL, 0.2))) * 0.96 * uVis * graze;
  float haze = uFogK * (1.0 - exp(-t / uFogD));
  float fogLum = smoothstep(0.02, 0.3, dot(uFogCol, vec3(0.30, 0.55, 0.15)));
  col = mix(col, uFogCol, haze * fogLum); alpha *= mix(1.0 - haze, 1.0 - 0.75 * haze * haze, fogLum);
  float zv = dv.z * t, depth = ((uP.x * zv + uP.y) / -zv) * 0.5 + 0.5;
  gl_FragDepth = clamp(depth, 0.0, 0.9999999);
  o = vec4(col, alpha);
}`;
// ---------- volumetric clouds ----------
const CLOUDV_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
${CLOUD_LIGHT_GLSL}
uniform mat3 uV2G, uRotT; uniform vec2 uTan, uT, uSunEN, uP; uniform vec3 uEye, uTV, uSun, uUpF, uFogCol;
uniform vec3 uZenCol;
uniform mat3 uCubeM;
uniform float uR, uRe, uHc, uFlat, uZeq, uFogK, uFogD, uVis, uBendH, uCube, uMixD, uVolT, uPxA, uAzi;
${GLOBE_GLSL}

uniform vec2 uWindCS;
uniform vec4 uCi;

layout(location = 0) out vec4 o; layout(location = 1) out vec4 oD;
vec3 packDepth(float d) {
  float a = floor(d * 255.0), r = d * 255.0 - a, b = floor(r * 255.0);
  return vec3(a / 255.0, b / 255.0, r * 255.0 - b);
}
const float PI = 3.14159265;
${CLOUD_GLSL}
${CLOUD3_GLSL}

float hBall(float re, float a, float mu, float t) {
  float ra = re + a, q = 2.0 * t * ra * mu + t * t;
  return a + q / (sqrt(max(ra * ra + q, 0.0)) + ra);
}

bool crossBall(float re, float a, float mu, float H, out float tIn, out float tOut) {
  float ra = re + a, bm = ra * mu;
  if (a <= H) {
    float x = (H - a) * (2.0 * re + H + a), sq = sqrt(max(bm * bm + x, 0.0));
    tIn = 0.0;
    tOut = bm > 0.0 ? x / (bm + sq) : sq - bm;
    return true;
  }
  float x = (a - H) * (2.0 * re + H + a), disc = bm * bm - x;
  if (mu >= 0.0 || disc <= 0.0) return false;
  float sq = sqrt(disc); tIn = x / (sq - bm); tOut = sq - bm; return true;
}
${CUBE_CLOUD_GLSL}

struct Smp { vec2 xz; float h, sunC, r, gs; vec3 ng; };
Smp at(float t, bool box, float re, float a, float mu, vec3 ee, vec3 de, vec3 dg) {
  Smp s; s.r = 0.0; s.ng = vec3(0.0); s.gs = 1.0 - uFlat;
  if (box) { vec3 p = gBo + gBd * t; s.h = boxH(p); CubePt c = cubePlace(p, ee + de * t,
      re); s.xz = c.xz; s.sunC = c.sunC; s.gs = c.gs; s.r = c.r; s.ng = c.ng;
  } else {
    s.h = hBall(re, a, mu, t);
    vec3 pe = ee + de * t; float hz = length(pe.xy); s.r = atan(hz, re + pe.z) * re;
    vec2 fl = hz > 1e-6 ? pe.xy / hz * s.r : vec2(0.0); s.xz = vec2(uT.x + fl.x, uT.y - fl.y);
    if (uGlobe.w > 0.0) s.xz = mix(s.xz, fixedXZ(normalize(vec3(pe.xy, pe.z + re)), uT), uGlobe.w);
    s.sunC = uAzi > 0.5 ? dot(normalize(vec3(pe.xy, pe.z + re)), vec3(uSunEN, dot(uUpF, uSun))) : dot(uUpF, uSun);
    if (uFlat < 1.0) {
      vec3 ng = normalize(uEye + dg * t);
      vec2 g = globeXZ(ng);
      vec2 dl = mod(s.xz - g + uWH * 0.5, uWH) - uWH * 0.5;
      s.xz = g + dl * uFlat;
      s.sunC = mix(dot(ng, uSun), s.sunC, uFlat);
      s.ng = ng;
    }
  }
  return s;
}

float gWarp = 0.5;
float heapAt(Smp p, float hf, float lod) {
  vec2 n = heapN(p.xz + vec2(hf * 160.0, 0.0), p.h, lod); float s = n.r; gWarp = n.g;
  float wp = p.gs * smoothstep(0.75, 0.9, abs(p.ng.y));
  if (wp > 0.0) {
    vec3 g = p.ng; g.xz = vec2(g.x * uWindCS.x - g.z * uWindCS.y, g.x * uWindCS.y + g.z * uWindCS.x);
    s = mix(s, textureLod(uNoiseS, g * (uR + p.h) * uNoiseK.x + vec3(0.0, uNoiseO.y, 0.0), lod).r, wp);
  }
  return s;
}
float gFar = 0.0;

float bodyAt(Smp p, float cov, float hf, float lod) {
  if (hf <= 0.0 || hf >= 1.0 || cov <= 0.005) return -1.0;
  float near = gFar < 0.99 ? heapBody(cov, hf, uNoiseOn > 0.5 ? heapAt(p, hf, lod) : 0.75) : 0.0;
  return mix(near, sqrt(cov) * heapProfile(cov, hf) * 0.55 - 0.02, gFar);
}

float billowsAt(float b, Smp p, float hf, float lod) {
  if (b <= 0.0) return 0.0;
  float n = lod < 2.0 && uNoiseOn > 0.5 ? mix(billowN(p.xz + (gWarp - 0.5) * vec2(650.0, 500.0), p.h, lod), 0.5,
      smoothstep(1.0, 2.0, lod)) : 0.5, m = mix(n, 1.0 - n, clamp(hf * 4.0, 0.0, 1.0)) * 0.35;
  return clamp((b - m) / (1.0 - m), 0.0, 1.0);
}
float densAt(Smp p, float lod, float lodH, float lodB) {
  float hf = (p.h - uHc) / uVolT;
  return billowsAt(bodyAt(p, coverOf(cloudAtL(p.xz, lod)), hf, lodH), p, hf, lodB);
}
float phase(float c, float g) { return (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, 1.5); }

const float LS[6] = float[6](0.035, 0.11, 0.215, 0.38, 0.61, 0.87),
    LW[6] = float[6](0.07, 0.08, 0.13, 0.20, 0.26, 0.26);

vec4 hazed(vec3 col, float alpha, float t, float mu) {
  vec3 hz3 = uFogK * (1.0 - exp(-t / uFogD * vec3(0.80, 0.92, 1.12))); float haze = dot(hz3, vec3(0.30, 0.55, 0.15));
  float fogLum = smoothstep(0.02, 0.3, dot(uFogCol, vec3(0.30, 0.55, 0.15)));
  vec3 skyC = mix(uFogCol, uZenCol, sqrt(clamp(mu, 0.0, 1.0)));
  col = mix(col, skyC, hz3 * fogLum); alpha *= mix(1.0 - haze, 1.0 - 0.75 * haze * haze, fogLum);
  return vec4(col * alpha, alpha);
}

float limbK(float over) { return smoothstep(3000.0 * uSC, 14000.0 * uSC, over); }
void main() {
  vec3 dv = normalize(vec3(vNdc * uTan, -1.0)), dg = uV2G * dv;
  mat3 v2e = transpose(uRotT);
  vec3 de = v2e * dv, ee = -(v2e * uTV);
  float re = uRe, hz2 = dot(ee.xy, ee.xy);
  float a = (hz2 + ee.z * ee.z + 2.0 * ee.z * re) / (sqrt(hz2 + (ee.z + re) * (ee.z + re)) + re);
  vec3 upE = normalize(vec3(ee.xy, ee.z + re));
  float mu = dot(de, upE), ra = re + a, bm = ra * mu;
  cubeBox(ee, de, dg, re);
  bool box = (uCube > 0.5 && uFlat < 1.0) || gAziBox, slab, gHit = mu < 0.0 && bm * bm - a * (2.0 * re + a) > 0.0;
  float H0 = uHc, H1 = uHc + uVolT, t0 = 0.0, t1 = -1.0, u0, u1, cs = dot(dg, uSun);
  float gz = smoothstep(-0.003, 0.0004, (bm * bm - a * (2.0 * re + a)) / (ra * ra));
  if (box) {
    vec3 bo = gBo, bd = gBd;
    float Bl = gBl, l0, l1; if (!crossBox(bo, bd, Bl, l0, l1)) discard;
    slab = crossBox(bo, bd, Bl + H1, t0, t1);
    if (slab && crossBox(bo, bd, Bl + H0, u0, u1) && u0 > t0) t1 = min(t1, u0);
    a = boxH(bo); gz = 1.0; gHit = l0 > 0.0;
    if (gAziBox && a < H0 && gHit) discard;
    if (gAziBox && a < H0 && slab) { float v0, v1; if (crossBox(bo, bd, Bl + H0, v0, v1)) t0 = max(t0, v1); }
  } else {
    if (mu < 0.0 && a > 0.0 && bm * bm - a * (2.0 * re + a) > 0.0 && a < H0) discard;
    slab = crossBall(re, a, mu, H1, t0, t1);
    if (slab) {
      if (a > H0) { if (crossBall(re, a, mu, H0, u0, u1)) t1 = min(t1, u0); }
      else {
        float x = (H0 - a) * (2.0 * re + H0 + a), sq = sqrt(max(bm * bm + x, 0.0));
        t0 = max(t0, bm > 0.0 ? x / (bm + sq) : sq - bm);
      }
    }
  }
  vec4 cu = vec4(0.0); float tHit = -1.0;
  if (slab && t1 > t0) {
    vec2 sd = normalize(vec2(uSunEN.x, -uSunEN.y) + 1e-5);
    float texel = uCWH.x / 2048.0, sig = 1.0 / (uVolT * 0.045);
    float phS = min(mix(phase(cs, -0.25), phase(cs, 0.65), 0.7), 7.0),
        phM = min(mix(phase(-cs, -0.25), phase(-cs, 0.65), 0.7), 7.0);
    vec3 col = vec3(0.0);
    float alpha = 0.0, rHit = 0.0, t = t0 + min(uVolT * 0.02, (t1 - t0) * 0.02), tPrev = t0;
    bool hit = false;
    gFar = smoothstep(64.0, 256.0, t0 * uPxA);
    for (int i = 0; i < 128; i++) {
      if (t > t1 || alpha > 0.985) break;
      float dsB = min(max(uVolT * 0.10, t * 0.035), (t1 - t0) / 10.0),
          ds = min(max(uVolT * 0.045, t * 0.012), (t1 - t0) / 16.0);
      float px = max(t * uPxA, ds * 0.5), lodH = log2(max(px / 48.0, 1.0)), lodB = log2(max(px / 12.0, 1.0));
      Smp p = at(t, box, re, a, mu, ee, de, dg);
      float lod = clamp(log2(max(t * uPxA / texel, 1.0)) + p.gs
          * log2(1.0 / max(cos((uZeq - p.xz.y) / uWH.y * PI), 0.03)), 0.0, 7.0);
      float hf = (p.h - uHc) / uVolT, cov = coverOf(cloudAtL(p.xz, lod)), bd = bodyAt(p, cov, hf, lodH);
      if (bd <= -0.2) { tPrev = t; t += dsB; continue; }
      float d = billowsAt(bd, p, hf, lodB);
      if (d <= 0.0) { tPrev = t; t += ds; continue; }
      if (!hit) {
        float a0 = tPrev, a1 = t;
        for (int k = 0; k < 5; k++) {
          float m = 0.5 * (a0 + a1);
          if (densAt(at(m, box, re, a, mu, ee, de, dg), lod, lodH, lodB) > 0.0) a1 = m;
          else a0 = m;
        }
        t = a1 + 0.25 * ds; hit = true; tHit = a1; p = at(t, box, re, a, mu, ee, de, dg); rHit = p.r;
        hf = (p.h - uHc) / uVolT;
        cov = coverOf(cloudAtL(p.xz, lod));
        d = max(billowsAt(bodyAt(p, cov, hf, lodH), p, hf, lodB), 0.04);
      }
      float topH = mix(0.42, 1.0, cov), sc = p.sunC + 0.5 * sqrt(2.0 * max(p.h, 0.0) / uR), tauS = 0.0;
      vec3 sunT = cloudSunT(sc);
      bool moon = sunT.r <= 0.002 && p.sunC < -0.06;
      if (sunT.r > 0.002 || moon) {
        float sv = clamp(moon ? -p.sunC : p.sunC, -0.4, 1.0), sh = sqrt(max(1.0 - sv * sv, 0.0)), Ld = uVolT * 2.5;
        vec2 sdl = moon ? -sd : sd;
        if (sv > 0.02) Ld = min((H1 - p.h) / sv, Ld); else if (sv < -0.02) Ld = min((p.h - H0) / -sv, Ld);
        for (int j = 0; j < 6; j++) {
          float s = LS[j] * Ld; Smp q = p; q.xz = p.xz + sdl * (sh * s); q.h = p.h + sv * s;
          float hq = (q.h - uHc) / uVolT, bq = bodyAt(q, coverOf(cloudAtL(q.xz, lod + 1.0)), hq, lodH + 1.0);
          tauS += (j < 2 ? billowsAt(bq, q, hq, lodB + 1.0) : clamp(bq, 0.0, 1.0)) * LW[j];
        }
        tauS *= Ld * sig;
      }
      float tauA = max(topH - hf, 0.0) * uVolT * sig * 0.5, tauB = hf * uVolT * sig * 0.5;
      vec3 L = sunT * (phS * exp(-tauS) * 0.50 + cloudMs(tauS) * 0.72)
             + cloudSky(sc) * (0.14 + 0.30 / (1.0 + 0.15 * tauA))
             + CLOUD_GROUND * sunT * max(p.sunC, 0.0) * (0.12 + 0.30 / (1.0 + 0.10 * tauB))
             + cloudNightAmb(p.sunC) * (0.45 + 0.55 / (1.0 + 0.15 * tauA))
             + cloudMoon(p.sunC) * (moon ? (phM * exp(-tauS) * 0.50 + cloudMs(tauS) * 0.72) * 1.3 : 0.45 + 0.55
                 / (1.0 + 0.15 * tauA));
      L = cloudKnee(L);
      L *= mix(vec3(1.0), vec3(0.84, 0.86, 0.90) + vec3(0.08, 0.07, 0.05) * smoothstep(0.25, 0.95, cov), gFar);
      float aStep = 1.0 - exp(-d * ds * sig);
      col += (1.0 - alpha) * aStep * L; alpha += (1.0 - alpha) * aStep;
      tPrev = t; t += ds;
    }
    if (alpha > 0.003 && tHit >= 0.0) cu = hazed(col / alpha, alpha * uVis * mix(1.0, gz, limbK(a - H1)), tHit, mu);
  }
  vec4 ci = vec4(0.0); float tC = -1.0, Hi = uCi.x;
  if (uCi.z > 0.0) {
    float cIn, cOut; bool okC;
    if (box) { okC = crossBox(gBo, gBd, gBl + Hi, cIn, cOut); tC = cIn > 0.0 ? cIn : cOut; }
    else { okC = crossBall(re, a, mu, Hi, cIn, cOut); tC = a <= Hi ? cOut : cIn; }
    if (okC && tC > 0.0 && !(gHit && a < Hi)) {
      Smp q = at(tC, box, re, a, mu, ee, de, dg);
      vec2 cx = q.xz * uNoiseK.xy;
      float lodC = log2(max(tC * uPxA * uNoiseK.y * 128.0, 1.0)), lw = max(lodC - 2.0, 0.0),
          far = smoothstep(1.0, 3.0, lodC);
      float wv = textureLod(uNoiseS, vec3(cx.x * 0.25 - uCi.y * 4.0, 0.71 + uCi.w, cx.y * 0.25), lw).g;
      float g = textureLod(uNoiseS, vec3(cx.x / 16.0 - uCi.y, 0.3 + uCi.w * 2.0, cx.y + (wv - 0.5) * 0.25), lodC).g;
      float amt = smoothstep(0.45, 0.85, textureLod(uNoiseS,
          vec3(cx.x * 0.125 - uCi.y * 2.0, 0.37 + uCi.w, cx.y * 0.25), lw).r);
      float aC = amt * mix(smoothstep(0.55, 0.85, g), 0.12, far) * uCi.z
          * (1.0 - q.gs * smoothstep(0.75, 0.92, abs(q.ng.y)));
      if (aC > 0.002) {
        float scI = q.sunC + 0.5 * sqrt(2.0 * max(q.h, 0.0) / uR);
        vec3 Li = cloudKnee(cloudSunT(scI) * (0.72 + 1.5 * pow(max(cs, 0.0), 10.0)) + cloudSky(scI) * 0.32
            + cloudNight(q.sunC) * 0.8);
        ci = hazed(Li, aC * uVis * mix(1.0, gz, limbK(a - Hi)), tC, mu);
      }
    }
  }
  if (cu.a <= 0.003 && ci.a <= 0.003) discard;
  vec4 r = a < Hi ? cu + (1.0 - cu.a) * ci : ci + (1.0 - ci.a) * cu;
  float tD = cu.a > 0.003 ? tHit : tC, zv = dv.z * tD, depth = ((uP.x * zv + uP.y) / -zv) * 0.5 + 0.5;
  o = r; oD = vec4(packDepth(clamp(depth, 0.0, 0.9999999)), 1.0);
}`;

// puts the volumetric clouds on screen (their depth comes packed in a second texture)
const CLOUDC_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform sampler2D uCC, uCD; uniform vec2 uCSize;
out vec4 o;
void main() {
  vec2 uv = vNdc * 0.5 + 0.5; vec4 c = texture(uCC, uv);
  if (c.a <= 0.002) discard;
  vec2 p = uv * uCSize - 0.5; ivec2 i = ivec2(floor(p)), hi = ivec2(uCSize) - 1; float d = 1.0;
  for (int k = 0; k < 4; k++) {
    vec4 e = texelFetch(uCD, clamp(i + ivec2(k & 1, k >> 1), ivec2(0), hi), 0);
    if (e.a > 0.5) { vec3 q = floor(e.rgb * 255.0 + 0.5); d = min(d, (q.x + (q.y + q.z / 255.0) / 255.0) / 255.0); }
  }
  gl_FragDepth = d; o = c;
}`;
// ---------- the other dimensions, as planets in the sky ----------
const BODY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform mat3 uV2G, uG2S; uniform vec2 uTan; uniform float uTime, uCube; uniform vec4 uVeil;
uniform vec4 uBC[4];
uniform vec4 uBDist;
uniform vec4 uBK[4];
uniform vec4 uBFree[4];
uniform vec3 uAirW;
uniform mat3 uBM[4];
uniform vec3 uBSun[4];
uniform vec3 uBRim[4];
uniform sampler2D uBTex0, uBTex1;
uniform sampler2D uBLights; uniform float uBLightK;
float gNdcPx;

vec4 seedTex(int i, vec2 uv) {
  float w = float(i == 0 ? textureSize(uBTex0, 0).x : textureSize(uBTex1, 0).x);
  float lod = max(log2(w * gNdcPx * uTan.y / (6.2832 * max(uBC[i].w, 1e-6))) + 0.5, 0.0);
  return i == 0 ? textureLod(uBTex0, uv, lod) : textureLod(uBTex1, uv, lod);
}
out vec4 o;
const float PI = 3.14159265;
${CRUST_GLSL}
${CLOUD_GLSL}
${CLOUD_LIGHT_GLSL}
${LIGHT_GLSL}
uniform float uBClouds;
uniform vec3 uSunTint;
uniform vec4 uSunPhys;
float boxSd(vec3 p, float b) {
  vec3 q = abs(p) - vec3(b);
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}
vec4 body(int i, vec3 ds) {
  vec4 bc = uBC[i], bk = uBK[i]; if (bc.w <= 0.0 || bk.w <= 0.0) return vec4(0.0);
  vec3 c = bc.xyz; float r = bc.w, kind = bk.x; if (dot(ds, c) <= 0.0) return vec4(0.0);
  mat3 M = uBM[i];
  vec3 ro = M * (-c), rd = M * ds, Ls = M * uBSun[i], rim = uBRim[i];
  float t = -1.0, b = r * 0.8; vec3 n = vec3(0.0);
  if (uCube > 0.5) {
    vec3 inv = 1.0 / rd, t0 = (-b - ro) * inv, t1 = (b - ro) * inv, tn = min(t0, t1), tf = max(t0, t1);
    float tN = max(tn.x, max(tn.y, tn.z)), tF = min(tf.x, min(tf.y, tf.z));
    if (tN < tF && tN > 0.0) {
      t = tN;
      n = tn.x >= tn.y && tn.x >= tn.z ? vec3(-sign(rd.x), 0.0, 0.0) : (tn.y >= tn.z
          ? vec3(0.0, -sign(rd.y), 0.0) : vec3(0.0, 0.0, -sign(rd.z)));
    }
  } else {
    float bb = dot(ro, rd), cc = dot(ro, ro) - r * r, disc = bb * bb - cc;
    if (disc > 0.0 && bb < 0.0) { t = -bb - sqrt(disc); n = normalize(ro + rd * t); }
  }
  if (t < 0.0) {
    float dmin;
    if (uCube > 0.5) {
      float tt = max(-dot(ro, rd) - r * 1.7, 0.0); dmin = 1e9;
      for (int k = 0; k < 14; k++) {
        float sd = boxSd(ro + rd * tt, b);
        dmin = min(dmin, sd);
        if (sd < r * 0.002) break;
        tt += sd;
      }
    } else dmin = max(length(ro + rd * max(-dot(ro, rd), 0.0)) - r, 0.0);
    float litA = smoothstep(-0.2, 0.35, dot(normalize(ro + rd * max(-dot(ro, rd), 0.0)), Ls));
    if (uAirW.z > 0.0) {
      vec3 Pn = ro + rd * max(-dot(ro, rd), 0.0); float al = dot(Pn, Ls), pe = length(Pn - Ls * al);
      float sh = al > 0.0 ? 1.0 : smoothstep(r * 0.985, r * 1.03, pe);
      litA = mix(litA, sh * mix(0.5, 1.0, smoothstep(-0.25, 0.6, dot(normalize(Pn), Ls))), uAirW.z);
    }
    float g = kind > 3.5 ? 0.16 * exp(-dmin / (r * 0.7))
        * mix(1.0, 0.1 + 0.45 * (1.0 + dot(ro, Ls)), uSunPhys.w) : (kind > 2.5 ? 0.7 * exp(-dmin / (r * 0.9))
      : (0.85 * exp(-dmin / (r * 0.022 * uAirW.x)) + 0.22 * exp(-dmin / (r * 0.07 * uAirW.x))) * uAirW.y
          * (0.04 + 0.96 * litA) + exp(-dmin / (r * 0.18)) * (0.20 * smoothstep(0.08, 0.02, r) + 1.1 * bk.y));
    return vec4(rim * g * bk.w * (kind > 2.5 && kind < 3.5 ? uSunTint : vec3(1.0)), 0.0);
  }
  vec3 hit = ro + rd * t, p = normalize(hit), V = -rd;
  vec2 uv = vec2(fract(atan(p.x, p.z) / (2.0 * PI) + 0.5), clamp(0.5 - asin(clamp(p.y, -1.0, 1.0)) / PI, 0.001, 0.999));
  uv.y = fract(uv.y + bk.z);
  vec2 uvL = uv;
  vec4 bf = uBFree[i];
  if (bf.w > 0.5) {
    vec3 fw = normalize(ro), ax = cross(vec3(0.0, 1.0, 0.0), fw);
    ax = length(ax) < 1e-4 ? vec3(1.0, 0.0, 0.0) : normalize(ax);
    vec3 ay = cross(fw, ax), tp = p - fw * dot(p, fw); float tl = length(tp), th = acos(clamp(dot(p, fw), -1.0, 1.0));
    uv = bf.yz + (tl > 1e-6 ? vec2(dot(tp, ax), -dot(tp, ay)) / tl : vec2(0.0)) * th * bf.x;
    uvL = uv;
    uv.x = clamp(uv.x, 0.0, 1.0) * 0.5;
  }
  vec3 col;
  if (kind < 2.5) {
    vec3 Us = uCube > 0.5 ? normalize(mix(p, n, 0.85)) : p;
    float elev = uCube > 0.5 ? dot(Ls, normalize(mix(n, p, 0.22))) : dot(Ls, p), cs = step(0.5, uCube);
    float day = smoothstep(mix(-0.10, -0.30, cs), mix(0.12, 0.50, cs), elev), night = 1.0
        - smoothstep(mix(-0.22, -0.40, cs), mix(0.0, 0.10, cs), elev);
    float fres = pow(1.0 - max(dot(Us, V), 0.0), 3.0);
    if (kind < 0.5) {
      vec3 a = seedTex(i, uv).rgb; a = mix(a, vec3(dot(a, vec3(0.3, 0.55, 0.15))), 0.18) * 0.92;
      float dMoon = pow(max(dot(Us, -Ls), 0.0), 0.65) * night;
      vec3 sunL, ambient;
      if (uCube > 0.5) {
        sunL = mix(vec3(1.0, 0.52, 0.26), vec3(1.0, 0.96, 0.88), smoothstep(0.0, 0.42, elev)) * day * 0.37;
        ambient = mix(vec3(0.085, 0.105, 0.18), vec3(0.62, 0.65, 0.71), day);
      }
      else { sunL = lightAt(2.0, elev); ambient = lightAt(3.0, elev); }
      col = a * min(ambient + sunL * (0.55 + 0.45 * pow(max(dot(Us, Ls), 0.0), 0.65))
          + vec3(0.42, 0.55, 0.85) * dMoon * 0.22 * ${MOON_SPACE_K}, vec3(1.0));
      if (uBLightK > 0.0 && night > 0.0) {
        float lw = float(textureSize(uBLights, 0).x),
            ll = max(log2(lw * gNdcPx * uTan.y / (6.2832 * max(uBC[i].w, 1e-6))) + 0.5, 0.0);
        vec4 lt = textureLod(uBLights, uvL, ll) * step(abs(uvL.x - 0.5), 0.5) * step(abs(uvL.y - 0.5), 0.5);
        col += vec3(1.0, 0.72, 0.36) * min(lt.r * pow(2.0, ll * 1.5) + lt.g, 1.0) * night * uBLightK
            * exp(-0.2 * (1.0 / max(dot(Us, V), 0.03) - 1.0));
      }
      if (uBClouds > 0.0 && bf.w < 0.5) {
        float th = cloudAt((uv - 0.5) * uWH);
        float tau = 9.0 * th, Td = cloudMs(tau), sc = elev + 0.10;
        vec3 cc = cloudKnee(cloudSunT(sc) * (0.30 + 0.70 * clamp(sc, 0.0, 1.0)) * (0.90 - 0.22 * Td) + cloudSky(sc)
            * 0.28 + cloudNight(elev) * (0.55 + 0.45 * Td));
        col = mix(col, cc, (1.0 - exp(-th * 2.8)) * 0.92 * uBClouds);
      }
      col = mix(col, rim * (0.08 + 0.92 * day), fres * 0.75);
    } else if (kind < 1.5) {
      vec3 glow;
      vec4 cr = crust(bf.w > 0.5 ? vec2(0.5) + (uvL - bf.yz) / bf.x * vec2(0.5 / PI, 1.0 / PI) : uv, 1.0, uTime, glow);
      col = mix(cr.rgb * (0.10 + 0.90 * day) + glow, rim * 0.75, fres * 0.75);
    } else {
      vec4 a = seedTex(i, uv);
      float sh = clamp((a.a * 255.0 - 1.5) / 252.0, 0.0, 1.0);
      vec3 al = a.rgb / max(sh, 0.004);
      float a0 = (i == 0 ? textureLod(uBTex0, uv, 0.0) : textureLod(uBTex1, uv, 0.0))
          .a, gl = float(int(floor(a0 * 255.0 + 0.5)) & 3) * (0.6075 / 3.0);
      col = mix(vec3(0.020, 0.010, 0.045), al * vec3(0.84, 0.82, 0.90) * 0.94 + al * vec3(0.9, 0.7, 1.0) * gl * 0.5, sh)
          * (0.22 + 0.78 * day);
      col = mix(col, rim * 0.75, fres * 0.75);
    }
  } else {
    vec2 fuv = uCube > 0.5 ? (abs(n.x) > 0.5 ? hit.zy : (abs(n.y) > 0.5 ? hit.xz : hit.xy)) / b * 0.5
        + 0.5 : vec2(uv.x * 4.0, uv.y * 2.0);
    vec2 cell = floor(fuv * 16.0);
    vec3 nl = normalize(mix(n, p, uCube > 0.5 ? 0.22 : 1.0));
    if (kind < 3.5) {
      float e = uCube > 0.5 ? max(abs(cell.x - 7.5), abs(cell.y - 7.5)) / 7.5 : 1.0 - max(dot(n, V), 0.0);
      col = e > 0.88 ? vec3(1.0, 0.58, 0.14) : (e > 0.74
          ? vec3(1.0, 0.76, 0.26) : (e > 0.48 ? vec3(1.0, 0.92, 0.50) : vec3(1.0, 0.99, 0.84)));
      float seethe = h21(cell + floor(uTime * 2.0) * 7.0), spot = step(0.93, h21(cell + 3.0)) * step(e, 0.7);
      col *= 0.93 + 0.12 * seethe; col = mix(col, vec3(1.0, 0.70, 0.22), spot * 0.55);
      float shade = uCube > 0.5 ? 0.80 + 0.20 * max(dot(n, V), 0.0) : 1.0;
      col *= shade; col *= uSunTint;
      if (uSunPhys.w > 0.0) {
        float mu = uCube > 0.5 ? (e > 0.88 ? 0.35 : (e > 0.74 ? 0.55 : (e > 0.48 ? 0.75 : 0.95))) : (e > 0.88
            ? 0.12 : (e > 0.74 ? 0.30 : (e > 0.48 ? 0.50 : 0.85)));
        vec3 lim = 1.0 - vec3(0.45, 0.62, 0.80) * (1.0 - mu);
        vec3 raw = 20.0 * uSunPhys.rgb * lim * shade * (0.93 + 0.12 * seethe) * (1.0 - 0.35 * spot);
        col = mix(col, 1.0 - exp(-raw), uSunPhys.w);
      }
    } else {
      float sea = smoothstep(0.52, 0.60, wnoise(cell * 0.28 + 3.7, 4096.0)), crater = step(0.88, h21(cell + 17.0)),
          ray = step(0.90, h21(cell + vec2(1.0, 0.0) + 17.0));
      col = mix(vec3(0.86, 0.88, 0.93), vec3(0.60, 0.63, 0.71), sea);
      col = mix(col, vec3(0.47, 0.50, 0.58), crater);
      col = mix(col, vec3(0.95, 0.96, 0.99), ray * (1.0 - crater) * 0.5);
      float lit = uCube > 0.5 ? smoothstep(-0.30, 0.50, dot(nl, Ls)) : smoothstep(-0.04, 0.10, dot(nl, Ls));
      col *= 0.03 + 0.97 * lit;
    }
  }
  col += rim * bk.y * 0.2;
  return vec4(col * bk.w, bk.w);
}
void main() {
  gNdcPx = abs(dFdy(vNdc.y));
  vec3 ds = normalize(uG2S * (uV2G * normalize(vec3(vNdc * uTan, -1.0))));
  vec4 m = body(3, ds), a = body(0, ds), b = body(1, ds), s = body(2, ds);
  float dM = m.a > 0.01 ? uBDist.w : 1e30, dA = a.a > 0.01 ? uBDist.x : 1e30, dB = b.a > 0.01 ? uBDist.y : 1e30,
      dS = s.a > 0.01 ? uBDist.z : 1e30;
  float dN = min(min(dM, dA), min(dB, dS));
  bool isM = dM <= dN && dM < 1e29, isA = !isM && dA <= dN && dA < 1e29, isB = !isM && !isA && dB <= dN && dB < 1e29;
  vec4 front = isM ? m : (isA ? a : (isB ? b : s));
  vec3 glow = (m.a > 0.01 ? vec3(0.0) : m.rgb) + (a.a > 0.01 ? vec3(0.0) : a.rgb) + (b.a > 0.01 ? vec3(0.0) : b.rgb)
      + (s.a > 0.01 ? vec3(0.0) : s.rgb);
  float veil = isM ? uVeil.w : (isA ? uVeil.x : (isB ? uVeil.y : 0.0));
  o = front.a > 0.01 ? vec4(front.rgb * (1.0 - 0.45 * veil) + glow * (1.0 - front.a), front.a
      * (1.0 - veil)) : vec4(glow, 0.0);
}`;

// tunnel shown while traveling to another dimension
const WARP_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform vec2 uTan; uniform float uK, uFlash, uPhase, uVig; uniform vec3 uCol;
out vec4 o;
float h11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
void main() {
  float asp = uTan.x / uTan.y; vec2 p = vNdc * vec2(asp, 1.0);
  float r = length(p) / length(vec2(asp, 1.0)), a = atan(p.y, p.x) / 6.2831853 + 0.5;
  vec3 col = vec3(0.0);
  for (int l = 0; l < 4; l++) {
    float n = l == 0 ? 70.0 : (l == 1 ? 130.0 : (l == 2 ? 230.0 : 380.0)), ang = a * n, cell = floor(ang),
        h = h11(cell + float(l) * 131.0);
    if (h < 0.36) continue;
    float sp = 0.45 + 1.4 * h11(cell * 3.7 + 9.0), head = fract(h * 13.0 + uPhase * sp);
    float hr = head * head * 1.08;
    float lenS = (0.012 + 0.9 * uK * uK) * (0.35 + 0.65 * h) * (0.25 + hr);
    float along = (hr - r) / lenS, streak = step(0.0, along) * step(along, 1.0) * (1.0 - along) * (1.0 - along);
    float w = abs(fract(ang) - 0.5) * 2.0, thin = smoothstep(1.0, 0.15, w);
    vec3 tint = mix(vec3(1.0), uCol, 0.30 + 0.70 * h11(cell * 1.3 + 4.0));
    col += tint * streak * thin * (l == 0 ? 1.0 : (l == 1 ? 0.75 : (l == 2 ? 0.5 : 0.35))) * smoothstep(0.01, 0.10, r)
        * (0.30 + 0.70 * hr);
  }
  col *= 0.35 + 2.2 * uK;
  col += uCol * exp(-r * 7.0) * uK * 0.5;
  col = mix(col, mix(vec3(1.0), uCol, 0.4), uFlash);
  o = vec4(col, min(1.0, 0.55 * uK + uFlash + uVig * smoothstep(0.22, 1.0, r)));
}`;
// KHR_parallel_shader_compile, the driver compiles in the background and I just ask if its done
const parallelKHR = gl.getExtension('KHR_parallel_shader_compile');

const allProgs = [];
/*
 * Shaders compile lazily. The big ones take seconds on some drivers, and the
 * page should show up long before all of them are ready.
 */
function program(vs, fs, eager, later) {
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  };
  let p = null,
    sv = null,
    sf = null,
    u = null;
  const start = () => {
    if (p) return;
    p = gl.createProgram();
    sv = mk(gl.VERTEX_SHADER, vs);
    sf = mk(gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, sv);
    gl.attachShader(p, sf);
    gl.linkProgram(p);
  };
  // fin is the part that blocks. Errors come out here, and all uniform locations get collected
  const fin = () => {
    if (u) return;
    start();
    if (!gl.getProgramParameter(p, gl.LINK_STATUS))
      throw new Error(
        (gl.getShaderParameter(sv, gl.COMPILE_STATUS) ? '' : gl.getShaderInfoLog(sv)) +
          (gl.getShaderParameter(sf, gl.COMPILE_STATUS) ? '' : gl.getShaderInfoLog(sf)) +
          gl.getProgramInfoLog(p),
      );
    const m = {},
      n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      m[info.name] = gl.getUniformLocation(p, info.name);
    }
    u = m;
  };
  const o = {
    get p() {
      fin();
      return p;
    },
    get u() {
      fin();
      return u;
    },
    ready: () => !!u || (!!p && (!parallelKHR || gl.getProgramParameter(p, parallelKHR.COMPLETION_STATUS_KHR))),
    later: !!later,
    start,
  };
  // later = dont even start compiling until somebody wants it. eager = finish it right now
  if (!later) start();
  if (eager) fin();
  allProgs.push(o);
  return o;
}
// shadow map pass. Only the depth of the voxel quads, the way the light sees them
const SHADOW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in float aTex;
layout(location=4) in float aFlags;
uniform float uPosK;
uniform vec4 uShL; uniform vec4 uShO;
out vec2 vUV; out float vLayer; flat out float vTier; out float vCut; out vec2 vCovB;
void main() {
  if (aFlags >= 128.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vCovB = aPos.xz / uPosK;
  vec3 w = aPos / uPosK + uShO.xyz;
  gl_Position = vec4((w.x - w.y * uShL.x / uShL.y) * uShL.z, -w.z * uShO.w, -w.y * uShL.w, 1.0);
  vTier = floor(aTex / 2048.0); vLayer = aTex - vTier * 2048.0; vUV = aUV / 128.0; vCut = mod(floor(aFlags / 4.0), 2.0);
}`;
const SHADOW_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 vUV; in float vLayer; flat in float vTier; in float vCut; in vec2 vCovB;
uniform sampler2DArray uArr, uArr1, uArr2;
uniform float uShLod;
uniform sampler2D uCov; uniform vec3 uCovP;
void main() {
  if (uCovP.z > 1.5) {
    ivec2 cc = ivec2(floor((uCovP.xy + vCovB) / 64.0));
    if (cc.x >= 0 && cc.y >= 0 && cc.x < 128 && cc.y < 128) {
      float g = texelFetch(uCov, cc, 0).g * 255.0;
      if (g > 0.5 && g < uCovP.z - 0.5) discard;
    }
  }
  if (vCut > 0.5) {
    vec3 tc = vec3(vUV, vLayer);
    float a = vTier < 0.5 ? textureLod(uArr, tc, uShLod)
        .a : (vTier < 1.5 ? textureLod(uArr1, tc, uShLod + 2.0).a : textureLod(uArr2, tc, uShLod + 3.0).a);
    if (a < 0.4) discard;
  }
}`;
const skyProg = program(SKY_VS, SKY_FS),
  shadowProg = program(SHADOW_VS, SHADOW_FS, false, true);

// slips a #define in right behind the #version line (GLSL insists that one stays first)
const withDef = (src, d) => {
  const s = src.replace(/^#version 300 es[ \t]*\r?\n/, (m) => m + '#define ' + d + ' 1\n');
  if (s === src) throw new Error('No #version line');
  return s;
};
const landP = { full: null, potato: null };
// potato mode has cheaper programs. If they fail to build, the full ones are used
function landProgs() {
  if (potato && landP.potato !== false) {
    if (!landP.potato)
      try {
        landP.potato = {
          tile: program(TILE_VS, withDef(TILE_FS, 'POTATO'), true),
          vox: program(VOX_VS, withDef(VOX_FS, 'POTATO'), true),
          potato: true,
        };
      } catch (e) {
        console.error(e);
        landP.potato = false;
      }
    if (landP.potato) return landP.potato;
  }
  return (
    landP.full ||
    (landP.full = { tile: program(TILE_VS, TILE_FS), vox: program(VOX_VS, VOX_FS, false, true), potato: false })
  );
}
landProgs();

// the 16x16 lightmap, like ingame. Block light goes across, sky light down
const LM_UNIT = 10,
  lmTex = gl.createTexture(),
  lmBuf = new Uint8Array(1024);
let lmKey = '';
gl.activeTexture(gl.TEXTURE0 + LM_UNIT);
gl.bindTexture(gl.TEXTURE_2D, lmTex);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 16, 16);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.activeTexture(gl.TEXTURE0);

function lightmapUpdate(sinSun, gamma = 0.5) {
  const sd = 0.2 + 0.8 * clamp(2 * sinSun + 0.2, 0, 1);
  const key = sd.toFixed(4) + '|' + gamma;
  if (key === lmKey) return;
  lmKey = key;
  // B = vanilla curve from light level to brightness (the warm block light is from there too)
  const B = (f) => f / (4 - 3 * f),
    g = sd * 0.95 + 0.05,
    sc = sd + (1 - sd) * 0.35;
  const fix = (v) => clamp(v + (0.75 - v) * 0.04, 0, 1);
  for (let s = 0; s < 16; s++)
    for (let b = 0; b < 16; b++) {
      const o = B(s / 15) * g,
        p = B(b / 15) * 1.5;
      const c = [p + sc * o, p * ((p * 0.6 + 0.4) * 0.6 + 0.4) + sc * o, p * (p * p * 0.6 + 0.4) + o];
      const i = (s * 16 + b) * 4;
      for (let k = 0; k < 3; k++) {
        let v = fix(c[k]);
        v += (1 - (1 - v) ** 4 - v) * gamma;
        lmBuf[i + k] = Math.round(fix(v) * 255);
      }
      lmBuf[i + 3] = 255;
    }
  gl.activeTexture(gl.TEXTURE0 + LM_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, lmTex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, lmBuf);
  gl.activeTexture(gl.TEXTURE0);
}

// table of light colors by sun height, 4 rows. Made once, lives on texture unit 11
const LIGHT_UNIT = 11,
  lightTex = gl.createTexture();
let lightMade = false;
function lightLut() {
  if (lightMade) return;
  const rows = lightRows();
  gl.activeTexture(gl.TEXTURE0 + LIGHT_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, lightTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  // throw away old errors first. If the GPU wont take the float table it gets an 8 bit one
  while (gl.getError() !== gl.NO_ERROR) {}
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, LIGHT_W, 4, 0, gl.RGBA, gl.FLOAT, rows);
  if (gl.getError() !== gl.NO_ERROR)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      LIGHT_W,
      4,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      Uint8Array.from(rows, (v) => Math.round(clamp(v, 0, 1) * 255)),
    );
  gl.activeTexture(gl.TEXTURE0);
  lightMade = true;
}

// color of the sun after its light went through the air, relative to a sun straight overhead
function sunTint() {
  const A = airEff(airOf(), F.atmK || 0);
  if (!A.low || !F.sunG) return { c: [1, 1, 1], vis: 1 };
  const Hs = A.h * R * (F.airThin || 1),
    mus = dot(F.airUp, F.sunG),
    T = airSunT(A, Hs, R, Math.max(F.airAlt, 0), mus, F.atmPK || 1),
    T0 = airSunT(A, Hs, R, Math.max(F.airAlt, 0), 1, F.atmPK || 1);
  const c = T.map((v, k) => v / Math.max(T0[k], 1e-6)),
    m = Math.max(c[0], c[1], c[2]);
  return { c: m > 1e-6 ? c.map((v) => v / m) : [1, 0.3, 0.05], vis: smooth(0, 0.03, m), T };
}

// fog color in 5 directions, from toward the sun around to away from it. The shader blends
function fogSamples(fogCol) {
  const U = F.U,
    s = F.sunG || F.sun,
    sh = sub(s, mul(U, dot(s, U))),
    sl = len(sh),
    h = sl > 1e-4 ? mul(sh, 1 / sl) : F.E,
    side = cross(U, h);
  const cols = [];
  for (let i = 0; i < 5; i++) {
    const a = (i * PI) / 4;
    cols.push(
      ...(DIMS[dimKey].n
        ? fogCol
        : airLook(norm(add(add(mul(h, Math.cos(a)), mul(side, Math.sin(a))), mul(U, 0.05)))).L),
    );
  }
  return { cols, up: toView(U), sun: toView(h) };
}

// sky color at the horizon, 30 degrees up and straight up (water reflects these)
function skyRing(fogCol) {
  if (DIMS[dimKey].n) {
    const five = [0, 1, 2, 3, 4].flatMap(() => fogCol);
    return { hor: five, mid: five, zen: fogCol };
  }
  const U = F.U,
    s = F.sunG || F.sun,
    mus = dot(U, s),
    A0 = airOf(),
    re = 5 * R,
    lo = airLow(A0, re, R, mus),
    A = airEff(A0, lo.k),
    Hs = A.h * R;
  const sh = sub(s, mul(U, mus)),
    sl = len(sh),
    h = sl > 1e-4 ? mul(sh, 1 / sl) : F.E,
    side = cross(U, h);
  const look = (d) => {
    const r = airSum(A, Hs, R, 64, dot(d, U), dot(d, s), mus, re, lo.pk, lo.ms);
    if (!r) return [0, 0, 0];
    const top3 = Math.max(r.L[0], r.L[1], r.L[2]),
      k3 = (1 - Math.exp(-top3 * A.exp)) / Math.max(top3, 1e-6);
    return r.L.map((v) => lo.pc * (1 - Math.exp(-v * A.exp)) + (1 - lo.pc) * v * k3);
  };
  const hor = [],
    mid = [];
  for (let i = 0; i < 5; i++) {
    const a = (i * PI) / 4,
      d = add(mul(h, Math.cos(a)), mul(side, Math.sin(a)));
    hor.push(...look(norm(add(d, mul(U, 0.05)))));
    mid.push(...look(norm(add(mul(d, 0.866), mul(U, 0.5)))));
  }
  return { hor, mid, zen: look(U) };
}
let skyNow = null;

function waterUniforms(u) {
  if (!skyNow) return;
  gl.uniform3fv(u['uSkyHor[0]'], skyNow.hor);
  gl.uniform3fv(u['uSkyMid[0]'], skyNow.mid);
  gl.uniform3fv(u.uSkyZen, skyNow.zen);
  gl.uniform2f(u.uWaveT, ((F.tx % 256) + 256) % 256, ((F.tz % 256) + 256) % 256);
  {
    const m = lastSys && lastSys.moon,
      show = m && DIMS[dimKey].n === 0 && F.sc;
    const v = show
      ? norm(toView(add(add(mul(F.sc[0], m.dir[0]), mul(F.sc[1], m.dir[1])), mul(F.sc[2], m.dir[2]))))
      : [0, 0, 1];
    const lit = show ? (1 - dot(m.dir, m.sun)) / 2 : 0;
    gl.uniform3fv(u.uMoonV, v);
    gl.uniform1f(u.uMoonK, show ? Math.pow(lit, 1.5) : 0);
  }
  gl.uniform1f(u.uCloudR, cloudsOn && DIMS[dimKey].n === 0 && !potato ? 1 - F.space : 0);
  gl.uniform1f(u.uCloudY, SEA + CLOUD_H * SCC);
}

function lightUniforms(u, fog) {
  gl.uniform1i(u.uLight, LIGHT_UNIT);
  if (fog) {
    gl.uniform3fv(u['uFogAz[0]'], fog.cols);
    gl.uniform3fv(u.uFogUpV, fog.up);
    gl.uniform3fv(u.uFogSunV, fog.sun);
  }
}
// planets, tunnel, volumetric clouds. None of these compile until somebody needs them
const bodyProg = program(SKY_VS, BODY_FS, false, true),
  warpProg = program(SKY_VS, WARP_FS, false, true),
  cloudProg = program(SKY_VS, CLOUD_FS),
  cloudVProg = program(SKY_VS, CLOUDV_FS, false, true),
  cloudCProg = program(SKY_VS, CLOUDC_FS),
  cloudBakeProg = program(SKY_VS, CLOUD_BAKE_FS);
// baked cloud map of the whole world. 2048x1024 with all 12 mips, texture unit 9
const CLOUD_TW = 2048,
  CLOUD_TH = 1024,
  CLOUD_UNIT = 9,
  cloudTex = gl.createTexture(),
  cloudFbo = gl.createFramebuffer();
{
  gl.activeTexture(gl.TEXTURE0 + CLOUD_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, cloudTex);
  gl.texStorage2D(gl.TEXTURE_2D, 12, gl.RGBA8, CLOUD_TW, CLOUD_TH);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, cloudFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cloudTex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.activeTexture(gl.TEXTURE0);
}

// two 3D noise textures for the volumetric clouds. 128^3 for the shape, 32^3 for detail
const NOISE_S_UNIT = 14,
  NOISE_D_UNIT = 15,
  noiseProg = program(SKY_VS, NOISE_FS);
const noise = { made: false, ok: false, ms: 0, tex: [] };
function makeNoise() {
  if (noise.made) return;
  noise.made = true;
  const u = noiseProg.u,
    fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.useProgram(noiseProg.p);
  gl.bindVertexArray(quad);
  let ok = true;
  for (const t of noise.tex) gl.deleteTexture(t);
  noise.tex = [];
  for (const [unit, n, fmt, kind] of [
    [NOISE_S_UNIT, 128, gl.RG8, 0],
    [NOISE_D_UNIT, 32, gl.R8, 1],
  ]) {
    const t = gl.createTexture();
    noise.tex.push(t);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texStorage3D(gl.TEXTURE_3D, Math.log2(n) + 1, fmt, n, n, n);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R])
      gl.texParameteri(gl.TEXTURE_3D, w, gl.REPEAT);
    gl.viewport(0, 0, n, n);
    gl.uniform1f(u.uN, n);
    gl.uniform1i(u.uKind, kind);
    for (let z = 0; z < n && ok; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, z);
      if (z === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        ok = false;
        break;
      }
      gl.uniform1f(u.uZ, z);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // read a corner back. Every pixel the same? then drawing into 3D slices is broken on this GPU
    if (ok) {
      const px = new Uint8Array(16 * 16 * 4);
      gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let v = false;
      for (let i = 4; i < px.length && !v; i += 4) v = px[i] !== px[0] || px[i + 1] !== px[1];
      ok = v;
    }
    if (ok) gl.generateMipmap(gl.TEXTURE_3D);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fb);
  gl.activeTexture(gl.TEXTURE0);
  noise.ok = ok;
}
const sky = createSky(gl, program);
sky.onReady = () => {
  dirty = true;
};

// every tile is drawn with this one 64x64 grid + a ring of edge vertices (z = 1) for the skirt
const G = 64;
const grid = (() => {
  const v = [],
    idx = [],
    at = (i, j) => j * (G + 1) + i;
  for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) v.push(i / G, j / G, 0);
  for (let j = 0; j < G; j++)
    for (let i = 0; i < G; i++)
      idx.push(at(i, j), at(i, j + 1), at(i + 1, j), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1));
  const edge = [];
  for (let i = 0; i <= G; i++) edge.push([i, 0]);
  for (let j = 1; j <= G; j++) edge.push([G, j]);
  for (let i = G - 1; i >= 0; i--) edge.push([i, G]);
  for (let j = G - 1; j >= 1; j--) edge.push([0, j]);
  const base = v.length / 3;
  edge.forEach(([i, j]) => v.push(i / G, j / G, 1));
  for (let k = 0; k < edge.length; k++) {
    const a = at(...edge[k]),
      b = at(...edge[(k + 1) % edge.length]),
      c = base + k,
      d = base + ((k + 1) % edge.length);
    idx.push(a, b, c, b, d, c, a, c, b, b, c, d);
  }
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
  return { vao, count: idx.length };
})();
// not really a quad. One oversized triangle that covers the whole screen
const quad = (() => {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  return vao;
})();
function tex(w, h, data, { mip = false, linear = false, repeat = false } = {}) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  {
    const wr = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wr);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wr);
  }
  if (mip) {
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
  } else {
    const f = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
  }
  return t;
}
const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
const emptyA = tex(1, 1, new Uint8Array([0, 0, 0, 0])),
  emptyB = tex(1, 1, new Uint8Array([127, 0, 0, 0])),
  emptyS = tex(1, 1, new Uint8Array([252, 1, 0, 0]));
// plain ocean blue, until the preview of the world shows up
const baseDefault = tex(1, 1, new Uint8Array([40, 70, 130, 255]), { linear: true });
let baseTex = baseDefault;
let sunTex = emptyA,
  moonTex = emptyA,
  hasSprites = 0;
function loadSprite(url, set) {
  const img = new Image();
  img.onload = () => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    set(t);
    dirty = true;
  };
  img.src = url;
}
loadSprite('sky/sun.png', (t) => {
  sunTex = t;
  if (moonTex !== emptyA) hasSprites = 1;
});
loadSprite('sky/moon.png', (t) => {
  moonTex = t;
  if (sunTex !== emptyA) hasSprites = 1;
});

const PHONE = navigator.maxTouchPoints > 0 && Math.min(screen.width, screen.height) < 820;

const LOW_MEM = navigator.deviceMemory > 0 && navigator.deviceMemory <= 4;

// how many tiles may stay loaded (fewer on phones and on machines with 4 GB or less)
const KEEP = PHONE ? 56 : LOW_MEM ? 70 : 90;
const NET_SLOW = !!(
  navigator.connection &&
  (navigator.connection.saveData || /2g|3g/.test(navigator.connection.effectiveType || ''))
);

const homeD = () => Math.max(R * 3.4, R / Math.sin(Math.atan((0.335 * innerWidth) / innerHeight)) - R) * (homeD.cube && homeD.cube() ? 1.35 : 1);
const cam = { lon: 0, lat: 0, dist: homeD(), goal: homeD(), heading: 0, tilt: 0, groundY: SEA };
let timeMin = 720,
  playing = false,
  dirty = true;
const MIN_DIST = 36;
let MAX_DIST = R * 9;

const QUAL = { scale: 1, t: [], last: 0, good: 0, need: 6 };
// Lowers render scale when frames get slow, raises it again later
function qualityStep(now, steady) {
  const gap = now - QUAL.last,
    was = QUAL.was;
  QUAL.last = now;
  QUAL.was = steady;
  if (!steady || !was || gap > 3000) {
    if (!steady) {
      QUAL.t.length = 0;
      QUAL.sum = 0;
    }
    return;
  }
  QUAL.t.push(gap);
  QUAL.sum = (QUAL.sum || 0) + gap;
  // wait for 40 frames (or 8, if those already took 1.5 s), then judge by the median
  if (QUAL.t.length < 40 && !(QUAL.t.length >= 8 && QUAL.sum >= 1500)) return;
  const med = [...QUAL.t].sort((a, b) => a - b)[QUAL.t.length >> 1];
  QUAL.t.length = 0;
  QUAL.sum = 0;
  // still slow at half resolution on a touch screen? time to offer potato mode
  if (med > 40 && QUAL.scale <= 0.51 && !potato && touchScreen()) potatoTip();
  // over 36 ms = a step down. If the last step up caused it, the next one waits twice as long
  if (med > 36 && QUAL.scale > 0.5) {
    if (QUAL.up) QUAL.need = Math.min(48, QUAL.need * 2);
    QUAL.up = false;
    QUAL.scale = Math.max(0.5, QUAL.scale - 0.15);
    QUAL.good = 0;
    dirty = true;
  } else if (med < 20 && QUAL.scale < 1) {
    if (++QUAL.good >= QUAL.need) {
      QUAL.scale = Math.min(1, QUAL.scale + 0.15);
      QUAL.good = 0;
      QUAL.up = true;
      dirty = true;
    }
  } else {
    QUAL.good = 0;
    if (med <= 36) QUAL.up = false;
  }
}
let F = null;

let view2d = false;
try {
  view2d = localStorage.getItem('view') === '2d';
} catch (e) {}
let fly = null;

let shape = 'sphere';
homeD.cube = () => shape === 'cube';
try {
  shape = localStorage.getItem('shape') || 'sphere';
} catch (e) {}

// box the camera is kept in. The world border if its a sane one (2.5 million max), else the area
const keepIn = (w) =>
  w &&
  (w.near
    ? ((r) => [w.mid[0], w.mid[1], r, r, 0])(Math.min(w.planet / 2, w.near + Math.max(0, (fly ? 0 : cam.dist) - w.far) * w.grow))
    : w.border && Math.max(w.border[2], w.border[3]) <= 2.5e6
    ? w.border
    : w.area
      ? [w.area[0], w.area[1], w.area[2], w.area[3], 0]
      : w.border);
const setMaxDist = () => {
  const w = WORLDS[dimKey],
    b = w && w.free && (w.border && Math.max(w.border[2], w.border[3]) <= 2.5e6 ? w.border : w.area || null);
  MAX_DIST = shape === 'flat' && w.near ? (0.62 * w.planet) / TAN0 : shape === 'flat' ? (b ? (1.2 * Math.max(b[2], b[3])) / TAN0 : H / (2 * TAN0)) : R * 9;
};
setMaxDist();
let cubeF = 0,
  aziCube = 0;
// distance of the surface from the center in direction U (the cube has a half side of 0.8 R)
const rOf = (U) =>
  cubeF > 0 ? R * (1 + cubeF * (0.8 / Math.max(Math.abs(U[0]), Math.abs(U[1]), Math.abs(U[2])) - 1)) : R;

function frameTurn(a, b, k) {
  if (k <= 0) return a;
  if (k >= 1) return b;
  const m = (i, j) => b[0][i] * a[0][j] + b[1][i] * a[1][j] + b[2][i] * a[2][j];
  const tr = m(0, 0) + m(1, 1) + m(2, 2),
    ang = Math.acos(clamp((tr - 1) / 2, -1, 1));
  if (ang < 1e-6) return a;
  let ax = [m(2, 1) - m(1, 2), m(0, 2) - m(2, 0), m(1, 0) - m(0, 1)];
  const l = len(ax);
  if (l < 1e-6) return k < 0.5 ? a : b;
  ax = mul(ax, 1 / l);
  const c = Math.cos(ang * k),
    sn = Math.sin(ang * k);
  return a.map((p) => add(add(mul(p, c), mul(cross(ax, p), sn)), mul(ax, dot(ax, p) * (1 - c))));
}

/*
 * Air of each dimension
 *   h     thickness, as a part of the planet radius
 *   r     scatters by color (blue the most)
 *   m     haze
 *   a     just eats light
 *   glow  light the air gives off by itself
 *   exp   exposure of the sky
 */
const AIR = {
  overworld: {
    h: 0.03,
    r: [0.04, 0.105, 0.3],
    m: 0.015,
    a: [0, 0, 0],
    glow: [0.0004, 0.0008, 0.002],
    sun: 1,
    exp: 7,
    low: 1,
    oz: [0.022, 0.03, 0.001],
  },
  nether: {
    h: 0.03,
    r: [0.05, 0.02, 0.01],
    m: 0.14,
    a: [0.0, 0.35, 0.8],
    glow: [0.03, 0.006, 0.002],
    sun: 1,
    exp: 3.2,
  },
  end: { h: 0.03, r: [0.08, 0.04, 0.12], m: 0.03, a: [0.02, 0.14, 0.0], glow: [0.008, 0.003, 0.018], sun: 1, exp: 2.6 },
};
const airOf = () => AIR[dimKey] || AIR.overworld;

function airLow(A, re, R0, sunH) {
  if (!A.low) return { pk: 1, ms: 0, pc: 0.5, k: 0, fw: 0 };
  const pk = clamp(re / R0, 1, 5),
    k = ((pk - 1) / 4) * (1 - smooth(0.17, 0.5, sunH));
  return { pk, ms: 0.35 * k, pc: 0.5 - 0.25 * k, k, fw: 0.05 * k * smooth(0.14, 0.035, sunH) };
}

const airEff = (A, k) => (k > 0 && A.oz ? Object.assign({}, A, { a: A.a.map((v, i) => v + A.oz[i] * k) }) : A);

// how much sunlight makes it through the air to a point at height h (per color)
function airSunT(A, Hs, R0, h, mus, pk) {
  const top = 7 * Hs,
    q = h / (R0 + h);
  // sun is behind the planet from here
  if (mus < 0 && mus * mus > 2 * q - q * q) return [0, 0, 0];
  const Rp = R0 * pk,
    r1 = Rp + h,
    x = (top - h) * (2 * Rp + top + h),
    b2 = r1 * mus,
    sq = Math.sqrt(Math.max(b2 * b2 + x, 0)),
    ls = b2 > 0 ? x / (b2 + sq) : sq - b2;
  let sum = 0;
  for (let j = 0; j < 3; j++) {
    const v = (j + 0.5) / 3,
      t = ls * v * v,
      qq = 2 * t * r1 * mus + t * t;
    sum += Math.exp(-Math.max(h + qq / (Math.sqrt(Math.max(r1 * r1 + qq, 0)) + r1), 0) / Hs) * ((ls * 2 * v) / 3);
  }
  return A.r.map((v, k) => Math.exp((-(v + A.m + A.a[k]) / Hs) * sum));
}

// light the atmosphere scatters along one ray
function airSum(A, Hs, R0, a, mu, cs, mus, re, pk, msK) {
  const top = 7 * Hs,
    ra = re + a,
    bm = ra * mu;
  const hOf = (r0, a0, m0, t) => {
    const r1 = r0 + a0,
      q = 2 * t * r1 * m0 + t * t;
    return a0 + q / (Math.sqrt(Math.max(r1 * r1 + q, 0)) + r1);
  };
  const out = (r0, a0, m0) => {
    const r1 = r0 + a0,
      x = (top - a0) * (2 * r0 + top + a0),
      b2 = r1 * m0,
      sq = Math.sqrt(Math.max(b2 * b2 + x, 0));
    return b2 > 0 ? x / (b2 + sq) : sq - b2;
  };
  let t0 = 0,
    t1;
  // camera is above the air, the ray has to reach it first. If it misses, nothing to add
  if (a >= top) {
    const x = (a - top) * (2 * re + top + a),
      disc = bm * bm - x;
    if (mu >= 0 || disc <= 0) return null;
    const sq = Math.sqrt(disc);
    t0 = x / (sq - bm);
    t1 = sq - bm;
  } else t1 = out(re, a, mu);
  if (mu < 0 && a > 0) {
    const c = a * (2 * re + a),
      dg = bm * bm - c;
    if (dg > 0) {
      const tg = c / (Math.sqrt(dg) - bm);
      if (tg < 4 * Hs) return null;
      t1 = Math.min(t1, tg);
    }
  }
  const tc = clamp(-bm, t0, t1),
    la = tc - t0,
    lb = t1 - tc,
    pR = 0.75 * (1 + cs * cs),
    pM = 0.75 + (0.25 * 0.4224) / Math.pow(1.5776 - 1.52 * cs, 1.5);
  const bR = A.r.map((v) => v / Hs),
    bM = A.m / Hs,
    tau = [0, 0, 0],
    L = [0, 0, 0];
  // only 10 samples, packed tighter where the ray passes closest to the ground. Good enough
  for (let i = 0; i < 10; i++) {
    const u = ((i + 0.5) / 10) * 2 - 1,
      w = Math.abs(u),
      side = u < 0 ? la : lb,
      t = tc + Math.sign(u) * side * w * Math.sqrt(w),
      dt = side * 1.5 * Math.sqrt(w) * 0.2;
    const h = hOf(re, a, mu, t),
      rho = Math.exp(-Math.max(h, 0) / Hs);
    let lit = [0, 0, 0],
      msL = 0;
    if (A.sun) {
      const ms = clamp((ra * mus + t * cs) / (re + h), -1, 1);
      lit = airSunT(A, Hs, R0, h, ms, pk);
      msL = (msK * 0.5 * clamp((ms + 0.35) / 0.45, 0, 1)) / bR[2];
    }
    for (let k = 0; k < 3; k++) {
      const dtau = (bR[k] + bM + A.a[k] / Hs) * rho * dt;
      L[k] +=
        Math.exp(-(tau[k] + dtau * 0.5)) *
        rho *
        dt *
        ((bR[k] * pR + bM * pM) * lit[k] + (bR[k] + bM) * (A.glow[k] + msL * bR[k]));
      tau[k] += dtau;
    }
  }
  return { L, tau };
}

// sky color for one direction, in JS. see = how well things show through the air
function airJS(a, mu, cs, mus, re) {
  const Fo = typeof F === 'object' && F ? F : {},
    A = airEff(airOf(), Fo.atmK || 0),
    Hs = A.h * R * (Fo.airThin || 1);
  const s = airSum(A, Hs, R, a, mu, cs, mus, re, Fo.atmPK || 1, Fo.atmMS || 0);
  if (!s) return { L: [0, 0, 0], see: 1 };
  const { L, tau } = s,
    E2 = A.exp * (Fo.airAlt !== undefined ? 1 - 0.45 * smooth(3 * A.h * R, 14 * A.h * R, Fo.airAlt) : 1),
    pc = Fo.atmPC ?? 0.5;
  const top3 = Math.max(L[0], L[1], L[2]),
    k3 = (1 - Math.exp(-top3 * E2)) / Math.max(top3, 1e-6),
    T = L.map((v) => pc * (1 - Math.exp(-v * E2)) + (1 - pc) * v * k3),
    lum = T[0] * 0.3 + T[1] * 0.55 + T[2] * 0.15;
  return { L: T, see: Math.exp(-tau[1] * 0.5) * (1 - smooth(0.03, 0.42, lum)) };
}

const LIGHT_W = 128;

// builds the light table. Rows 0, 1 = sun and sky light for the ground, 2, 3 = for space
function lightRows() {
  const A = AIR.overworld,
    R0 = R_REF,
    Hs = A.h * R0,
    re = 5 * R0,
    hE = 64,
    lum = (c) => 0.3 * c[0] + 0.55 * c[1] + 0.15 * c[2];
  const SUN0 = [0.37, 0.3552, 0.3256],
    AMB0 = [0.62, 0.65, 0.71],
    NIGHT = [0.085, 0.105, 0.18],
    NIGHT_SPACE = NIGHT.map((v) => v * NIGHT_SPACE_K);
  // sunlight that reaches the ground + sky light gathered from 4 x 12 directions of the dome
  const at = (mus) => {
    const lo = airLow(A, re, R0, mus),
      Ak = airEff(A, lo.k),
      T = airSunT(Ak, Hs, R0, hE, Math.max(mus, 0), lo.pk),
      up = [0, 0, 0],
      cp = Math.sqrt(Math.max(1 - mus * mus, 0));
    if (mus > -0.36)
      for (let i = 0; i < 4; i++) {
        const el = (((i + 0.5) / 4) * PI) / 2,
          ce = Math.cos(el),
          se = Math.sin(el),
          w = ce * se;
        for (let j = 0; j < 12; j++) {
          const az = ((j + 0.5) / 12) * 2 * PI,
            s = airSum(Ak, Hs, R0, hE, se, ce * Math.cos(az) * cp + se * mus, mus, re, lo.pk, lo.ms);
          if (s) for (let k = 0; k < 3; k++) up[k] += s.L[k] * w;
        }
      }
    return { T, up };
  };
  const n0 = at(1),
    out = new Float32Array(LIGHT_W * 4 * 4);
  // max() with a rounded corner, or theres a visible kink where the night glow takes over
  const smax = (p, q) => {
    const k = 0.06,
      h = Math.max(k - Math.abs(p - q), 0) / k;
    return Math.max(p, q) + (h * h * k) / 4;
  };
  const day0 = n0.T.map((v, k) => v + (n0.up[k] * PI) / 192),
    cols = [],
    la = lum(AMB0);
  // columns go from sun straight below to straight above (squared, so most sit near the horizon)
  for (let i = 0; i < LIGHT_W; i++) {
    const s = (i / (LIGHT_W - 1)) * 2 - 1,
      mus = Math.sign(s) * s * s,
      a = at(mus),
      g = smooth(-0.02, 0.01, mus);
    const sun = a.T.map((v, k) => (v / n0.T[k]) * SUN0[k] * g),
      rel = a.up.map((v, k) => v / n0.up[k]),
      l = lum(rel);
    const lu = lum(a.up),
      ld = lum(day0),
      cool = smooth(0.04, -0.04, mus);
    const sky = AMB0.map((v, k) =>
      l > 1e-9
        ? l *
          (v * (1 + (rel[k] / l - 1) * 0.5) * (1 - cool) + la * (1 + (a.up[k] / lu / (day0[k] / ld) - 1) * 0.5) * cool)
        : 0,
    );
    cols.push({ mus, sun, sky, key: lum(sky) + lum(sun) * (0.55 + 0.45 * Math.pow(Math.max(mus, 0), 0.65)) });
  }
  const K0 = cols[LIGHT_W - 1].key;
  cols.forEach((c, i) => {
    const X = clamp(Math.pow(K0 / Math.max(c.key, 1e-6), 0.45), 1, 1.8),
      wd = smooth(0.35, 0.8, c.mus);
    const put = (row, v, k) => {
      out[(row * LIGHT_W + i) * 4 + k] = v;
    };
    for (let k = 0; k < 3; k++) {
      put(0, c.sun[k] * X + (SUN0[k] - c.sun[k] * X) * wd, k);
      put(1, smax(c.sky[k] * X, NIGHT[k]) + (AMB0[k] - smax(c.sky[k] * X, NIGHT[k])) * wd, k);
      put(2, c.sun[k] + (SUN0[k] - c.sun[k]) * wd, k);
      put(3, smax(c.sky[k], NIGHT_SPACE[k]) + (AMB0[k] - smax(c.sky[k], NIGHT_SPACE[k])) * wd, k);
    }
    for (let r = 0; r < 4; r++) put(r, r === 0 ? X : 1, 3);
  });
  return out;
}

const airLook = (d) => {
  const r = airJS(F.airAlt, dot(d, F.airUp), dot(d, F.sunG || F.sun), dot(F.airUp, F.sunG || F.sun), F.airRe);
  return F.cube > 0 ? { L: r.L.map((v) => v * F.flat), see: 1 + (r.see - 1) * F.flat } : r;
};
const FAR_GROUND = 1400000;
// a cube face is bent like a ball 2000x bigger than the planet. So, flat
const CUBE_BALL = 2000;
// near the ground I cheat and draw the planet bigger, so the horizon stays 42000 blocks away
const HORIZON = 42000;

function midOf(k) {
  const g = globeMid(k),
    b = WORLDS[k] && WORLDS[k].border;
  return g || (b ? [b[0], b[1]] : [0, 0]);
}
function globeMid(k) {
  const w = WORLDS[k];
  if (!w || !w.free) return null;
  const b = w.border;
  if (b && Math.max(b[2], b[3]) <= 2.5e6) return [b[0], b[1]];
  return w.area ? [w.area[0], w.area[1]] : null;
}

// Rolls a flat offset onto the ball (distance on the map = distance along the surface).
// mode 2 is the cube, its sides get squeezed with a log. 7.389 is e squared
function gDir(qx, qy, re, mode) {
  if (mode === 2) {
    const ux = qx / re,
      uy = qy / re,
      m = Math.max(Math.abs(ux), Math.abs(uy));
    if (m <= 1) return norm([ux, uy, 1]);
    const xd = Math.abs(ux) >= Math.abs(uy),
      sg = Math.sign(xd ? ux : uy),
      lt = (xd ? uy : ux) / m;
    const c = m <= 7.389056 ? [sg, lt, 1 - Math.log(m)] : [(sg * 7.389056) / m, (lt * 7.389056) / m, -1];
    return norm(xd ? c : [c[1], c[0], c[2]]);
  }
  const r = Math.hypot(qx, qy),
    a = Math.min(r / re, PI);
  return r > 1e-6 ? [(Math.sin(a) / r) * qx, (Math.sin(a) / r) * qy, Math.cos(a)] : [0, 0, 1];
}
function gPlace(g, re, mode) {
  const hd = Math.hypot(g[0], g[1]),
    al = Math.acos(clamp(g[2] / (len(g) || 1), -1, 1)),
    dh = hd > 1e-9 ? [g[0] / hd, g[1] / hd] : [1, 0];
  if (mode === 2) {
    const a3 = g.map(Math.abs),
      mx = Math.max(...a3),
      c = g.map((v) => v / mx);
    if (a3[2] >= a3[0] && a3[2] >= a3[1]) {
      if (c[2] > 0) return [c[0] * re, c[1] * re];
      const w = Math.max(Math.abs(c[0]), Math.abs(c[1]), 1e-4),
        k = (Math.min(7.389056 / w, 1e4) / w) * re;
      return [c[0] * k, c[1] * k];
    }
    const m = Math.exp(1 - c[2]) * re;
    return a3[0] >= a3[1] ? [Math.sign(c[0]) * m, c[1] * m] : [c[0] * m, Math.sign(c[1]) * m];
  }
  return [dh[0] * al * re, dh[1] * al * re];
}
const m3v = (M, v) => [0, 1, 2].map((r) => M[r] * v[0] + M[3 + r] * v[1] + M[6 + r] * v[2]);
const m3tv = (M, v) => [0, 1, 2].map((c) => M[c * 3] * v[0] + M[c * 3 + 1] * v[1] + M[c * 3 + 2] * v[2]);

// same rotation as M, but only the part k of its angle
function rotPow(M, k) {
  if (k >= 1) return M;
  if (k <= 0) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const c = clamp((M[0] + M[4] + M[8] - 1) / 2, -1, 1),
    ang = Math.acos(c);
  if (ang < 1e-9) return M;
  let ax = [M[5] - M[7], M[6] - M[2], M[1] - M[3]];
  const l = len(ax);
  // exactly half a turn. The axis cant be read the usual way, so it comes from the diagonal
  if (l < 1e-9) {
    ax = [
      Math.sqrt(Math.max(0, (M[0] + 1) / 2)),
      Math.sqrt(Math.max(0, (M[4] + 1) / 2)),
      Math.sqrt(Math.max(0, (M[8] + 1) / 2)),
    ];
    if (M[3] < 0) ax[1] = -ax[1];
    if (M[6] < 0) ax[2] = -ax[2];
  } else ax = ax.map((v) => v / l);
  const a = ang * k,
    cs = Math.cos(a),
    sn = Math.sin(a),
    t = 1 - cs,
    [x, y, z] = ax;
  return [
    t * x * x + cs,
    t * x * y + sn * z,
    t * x * z - sn * y,
    t * x * y - sn * z,
    t * y * y + cs,
    t * y * z + sn * x,
    t * x * z + sn * y,
    t * y * z - sn * x,
    t * z * z + cs,
  ];
}

function gPos(fx, fn, h) {
  const [qx, qy, mode] = F.globe,
    [re, lift] = F.globeR,
    g = gDir(fx + qx, fn + qy, re, mode);
  let p;
  if (mode === 2) {
    const q = g.map(Math.abs),
      m = Math.max(...q),
      i = q[0] >= q[1] && q[0] >= q[2] ? 0 : q[1] >= q[2] ? 1 : 2;
    p = g.map((v) => (v * re) / m);
    p[i] += Math.sign(g[i]) * h;
  } else p = g.map((v) => v * (re + h));
  const o = m3v(F.gm, p);
  o[2] -= lift;
  return o;
}

// NOTE this is the JS twin of bendMap in the shader. Change one, change the other
function bent(fx, fn, h) {
  const w = F.globe ? F.globe[3] : 0;
  if (!(w > 0) || !(F.bendK > 0)) return bent0(fx, fn, h);
  if (!F.aziCube) return mix3(bent0(fx, fn, h), gPos(fx, fn, h), w);
  const K = F.bendK,
    re = 1 / K,
    a = Math.hypot(fx, fn) * K,
    s = a > 1e-4 ? Math.sin(a) / a : 1,
    M = F.cubeM;
  const d = norm(
      mix3([fx * s * K, fn * s * K, Math.cos(a)], m3v(F.gm, gDir(fx + F.globe[0], fn + F.globe[1], F.globeR[0], 2)), w),
    ),
    dp = m3tv(M, d),
    q = dp.map(Math.abs),
    m = Math.max(...q);
  const i = q[0] >= q[1] && q[0] >= q[2] ? 0 : q[1] >= q[2] ? 1 : 2,
    o = d.map((v) => (v * re) / m),
    zc = re / Math.max(Math.abs(M[2]), Math.abs(M[5]), Math.abs(M[8]));
  for (let k = 0; k < 3; k++) o[k] += Math.sign(dp[i]) * M[i * 3 + k] * h;
  o[2] -= zc;
  return o;
}
function bent0(fx, fn, h) {
  const K = F.bendK;
  if (!(K > 0)) return [fx, fn, h];
  const r = Math.hypot(fx, fn),
    a = r * K,
    sn = a > 1e-4 ? Math.sin(a) / a : 1,
    hs = a > 2e-4 ? Math.sin(a / 2) / (a / 2) : 1,
    k = sn * (1 + h * K);
  if (F.aziCube) {
    const re = 1 / K,
      M = F.cubeM,
      g = [fx * sn, fn * sn, re - 0.5 * r * r * K * hs * hs],
      gp = [0, 1, 2].map((c) => M[c * 3] * g[0] + M[c * 3 + 1] * g[1] + M[c * 3 + 2] * g[2]);
    const q = gp.map(Math.abs),
      m = Math.max(...q),
      i = q[0] >= q[1] && q[0] >= q[2] ? 0 : q[1] >= q[2] ? 1 : 2,
      sg = Math.sign(gp[i]);
    const o = g.map((v) => (v * re) / m);
    for (let k = 0; k < 3; k++) o[k] += sg * M[i * 3 + k] * h;
    o[2] -= re;
    return o;
  }
  return [fx * k, fn * k, h * Math.cos(a) - 0.5 * r * r * K * hs * hs];
}

// nearest terrain around the camera (for free flight), scanned in rings that get coarser
const nearMemo = { x: NaN, y: NaN, z: NaN, n: 0, d: 0 };
function flyNear(alt) {
  const m = nearMemo;
  if (!(
    Math.abs(fly.x - m.x) < 0.25 &&
    Math.abs(fly.y - m.y) < 0.25 &&
    Math.abs(fly.z - m.z) < 0.25 &&
    m.n === tiles.size
  )) {
    let d = 768;
    const fx = Math.floor(fly.x),
      fz = Math.floor(fly.z);
    for (let st = 1, r0 = 0; st <= 64; r0 = 12 * st, st *= 4)
      for (let dz = -12 * st; dz <= 12 * st; dz += st)
        for (let dx = -12 * st; dx <= 12 * st; dx += st) {
          if (r0 && Math.abs(dx) <= r0 && Math.abs(dz) <= r0) continue;
          const hz = Math.hypot(Math.max(0, Math.abs(dx) - st), Math.max(0, Math.abs(dz) - st));
          if (hz >= d) continue;
          const g = terrainAt(fx + dx, fz + dz);
          if (!g) continue;
          d = Math.min(d, Math.hypot(hz, Math.max(0, fly.y - (g.y + 1 + (st > 1 ? st : 0)))));
        }
    m.x = fly.x;
    m.y = fly.y;
    m.z = fly.z;
    m.n = tiles.size;
    m.d = d;
  }
  return clamp(
    Math.min(alt * 0.04, m.d * 0.33, Math.hypot(borderDist(fly.x, fly.z), Math.max(0, fly.y - 320)) * 0.33),
    0.1,
    400,
  );
}
/*
 * The camera of this frame. Everything about it ends up in F, and the rest of
 * the frame only reads F.
 */
function frame(again) {
  if (!again) borderClamp();
  TANY = Math.min(
    2.2,
    (travel && travel.tan0 ? travel.tan0 + (TAN0 - travel.tan0) * travel.tanK : fly ? TAN_FLY : TAN0) *
      (travel && travel.fov ? travel.fov : 1),
  );
  // canvas gets at most 2x pixels (1x in potato mode), times the dynamic render scale
  const dpr = Math.min(window.devicePixelRatio || 1, potato ? 1 : 2) * QUAL.scale,
    w = Math.round(canvas.clientWidth * dpr),
    h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  // free worlds dont wrap, they get rolled onto the ball around their own middle.
  // Thats why the cube exists twice (cubeF for wrapped worlds, aziCube for free ones)
  const freeW = !!(WORLDS[dimKey] && WORLDS[dimKey].free);
  cubeF = shape === 'cube' && !freeW ? 1 : 0;
  const flatS = shape === 'flat';
  aziCube = shape === 'cube' && freeW ? 1 : 0;
  eqSlide(fly ? Math.max(1, fly.y - fly.ground) : Math.max(1, cam.dist * Math.cos(cam.tilt)));
  // flat map of a wrapped world. The view must not run over the top or bottom edge
  if (flatS && !freeW && !fly && !travel) {
    const lim = Math.max(0, H / 2 - cam.dist * TAN0),
      zr = wrapZ(zOf(cam.lat) - ZEQ0);
    if (Math.abs(zr) > lim) cam.lat = latOf(ZEQ0 + clamp(zr, -lim, lim));
  }
  // on the cube the camera faces the side its over when close. From far it orbits like a ball
  const camK = cubeF > 0 ? smooth(8000 * SC, 60000 * SC, cam.dist) : 0;
  const aspect = w / h,
    S0 = enu(cam.lon, cam.lat),
    Us = S0.U,
    R0 = rOf(Us) * (1 - camK) + R * camK,
    Rt = R0 + (cam.groundY - SEA);
  let E = S0.E,
    N = S0.N,
    U = Us;
  if (cubeF > 0 && camK < 1) {
    const face = norm(Us.map((c) => Math.sign(c) * Math.pow(Math.abs(c), 6)));
    U = norm(mix3(face, Us, camK));
    E = norm(sub(S0.E, mul(U, dot(S0.E, U))));
    N = cross(U, E);
  }
  const sh = Math.sin(cam.heading),
    ch = Math.cos(cam.heading),
    st = Math.sin(cam.tilt),
    ct = Math.cos(cam.tilt);
  const f = add(mul(E, sh), mul(N, ch));
  let back = sub(mul(U, ct), mul(f, st)),
    up = add(mul(f, ct), mul(U, st)),
    right = cross(mul(back, -1), up);
  let eye = add(add(mul(Us, R0), mul(U, cam.groundY - SEA)), mul(back, cam.dist));
  // while traveling, the view turns toward the other planet and the eye flies forward
  if (travel && travel.dirG) {
    const v0 = mul(back, -1),
      axis = cross(v0, travel.dirG),
      l = len(axis),
      ang = Math.atan2(l, dot(v0, travel.dirG)) * travel.q;
    if (l > 1e-9 && ang > 0) {
      const a = mul(axis, 1 / l),
        c = Math.cos(ang),
        sn = Math.sin(ang),
        turn = (p) => add(add(mul(p, c), mul(cross(a, p), sn)), mul(a, dot(a, p) * (1 - c)));
      back = turn(back);
      up = turn(up);
      right = turn(right);
    }
    if (travel.fwd) eye = add(eye, mul(travel.path || travel.dirG, travel.fwd));
  }
  const eyeLen = len(eye),
    alt = (fly ? Math.max(1, fly.y - fly.ground) : Math.max(1, cam.dist * ct)) + (travel ? travel.fwd || 0 : 0);
  // flatK = 1 for the bent flat map (close up), 0 for the real globe. bendK = 1 / bend radius
  let flatK,
    bendK = 0,
    mixD = 0;
  if (cubeF > 0) {
    flatK = 1 - smooth(11000 * SC, 25000 * SC, alt);
    bendK =
      flatK > 0
        ? 1 / Math.max(R * (5 + (CUBE_BALL - 5) * flatK * flatK * flatK), (HORIZON * HORIZON * SC * SC) / (2 * alt))
        : 0;
  } else {
    const re = Math.max(R, (HORIZON * HORIZON * SC * SC) / (2 * alt));
    bendK = 1 / re;
    flatK = smooth(1.0, 1.12, re / R);
  }
  if (aziP() > 0 && !cubeF && !flatS) {
    flatK = 1;
    bendK = 1 / Math.max(aziP() / PI, (HORIZON * HORIZON * SC * SC) / (2 * alt));
  }
  if (flatS) {
    flatK = 1;
    bendK = 1 / (R * CUBE_BALL);
  }
  if (cubeF > 0 && flatK > 0 && flatK < 1) mixD = 1.6 * alt;
  // near plane goes as far out as terrain and the border wall allow (the depth buffer likes that)
  const near = fly
    ? flyNear(alt)
    : clamp(
        Math.min(
          alt * 0.03,
          Math.hypot(borderDist(F ? F.tx + F.camF[0] : 0, F ? F.tz - F.camF[1] : 0), Math.max(0, alt - 320)) * 0.33,
        ),
        0.5,
        1e9,
      );
  const far =
    (cubeF > 0 || flatK > 0 ? eyeLen + R * 1.6 : Math.sqrt(Math.max(eyeLen * eyeLen - R * R, 0)) * 1.25 + 4000) +
    ((cubeF > 0 || flatS) && flatK >= 1 ? FAR_GROUND * 0.75 * SC : 0);
  // 2D view has no perspective at all. Only close to the ground and looking straight down
  const ortho = view2d && !fly && alt < 2500 * SC && cam.tilt < 0.01,
    oh = cam.dist * TANY,
    on = 0.5,
    of = cam.dist + 800;
  const fy = 1 / TANY,
    proj = ortho
      ? new Float32Array([
          1 / (oh * aspect),
          0,
          0,
          0,
          0,
          1 / oh,
          0,
          0,
          0,
          0,
          -2 / (of - on),
          0,
          0,
          0,
          -(of + on) / (of - on),
          1,
        ])
      : new Float32Array([
          fy / aspect,
          0,
          0,
          0,
          0,
          fy,
          0,
          0,
          0,
          0,
          (far + near) / (near - far),
          -1,
          0,
          0,
          (2 * far * near) / (near - far),
          0,
        ]);
  /*
   * Near the ground the sun is where the ingame clock says (6:00 in the east,
   * noon straight up), the same everywhere on the planet, like in Minecraft.
   * From space its one real direction, so the planet gets a day and a night side.
   */
  const theta = ((timeMin / 60 - 6) / 12) * PI;
  const sunLocal = add(mul(E, Math.cos(theta)), mul(U, Math.sin(theta)));
  const ls = PI / 2 - theta;
  let sunSpace = [Math.sin(ls), 0, Math.cos(ls)];
  let scSpace = [[Math.cos(ls), 0, -Math.sin(ls)], [0, 1, 0], sunSpace];
  let cubeM = [1, 0, 0, 0, 1, 0, 0, 0, 1],
    gm = cubeM,
    globe = [0, 0, 0, 0],
    globeR = [0, 0];
  const gC = freeW && aziP() > 0 && !flatS ? globeMid(dimKey) : null;
  if (gC) {
    const mode = aziCube ? 2 : 1,
      reG = aziP() / PI,
      qx = xOf(cam.lon) - gC[0],
      qy = gC[1] - zOf(cam.lat);
    const t = gDir(qx, qy, reG, mode),
      t2 = gDir(qx + reG * 1e-3, qy, reG, mode),
      d = sub(t2, t),
      Et = norm(sub(d, mul(t, dot(d, t)))),
      Nt = cross(t, Et);
    gm = [Et[0], Nt[0], t[0], Et[1], Nt[1], t[1], Et[2], Nt[2], t[2]];
    globe = [qx, qy, mode, bendK > 0 ? smooth(0.3, 1, bendK * reG) : 0];
    globeR = [reG, mode === 2 ? reG / Math.max(...t.map(Math.abs)) : reG];
  }
  if (freeW && aziP() > 0) {
    const P = aziP(),
      Lp = gC
        ? { E: [gm[0], gm[3], gm[6]], N: [gm[1], gm[4], gm[7]], U: [gm[2], gm[5], gm[8]] }
        : enu((PI * xOf(cam.lon)) / P, (-PI * zOf(cam.lat)) / P),
      into = (v) => add(add(mul(E, dot(v, Lp.E)), mul(N, dot(v, Lp.N))), mul(U, dot(v, Lp.U)));
    sunSpace = into(sunSpace);
    scSpace = scSpace.map(into);
    const ck = smooth(8000 * SC, 30000 * SC, alt),
      Lq = ck >= 1 ? Lp : enu((ck * PI * xOf(cam.lon)) / P, (-ck * PI * zOf(cam.lat)) / P);
    cubeM = [Lq.E[0], Lq.N[0], Lq.U[0], Lq.E[1], Lq.N[1], Lq.U[1], Lq.E[2], Lq.N[2], Lq.U[2]];
    if (gC) cubeM = rotPow(gm, globe[3]);
  }
  const tv3 = (p) => [dot(right, p), dot(up, p), dot(back, p)];
  // space goes 0 to 1 between 5000 and 45000 blocks up. Follows slowly, so nothing pops
  const spaceGoal = flatS ? 0 : smooth(Math.log(5000 * SC), Math.log(45000 * SC), Math.log(Math.max(alt, 1)));
  {
    const t = performance.now(),
      dts = Math.min(0.25, (t - spaceAt) / 1000);
    spaceAt = t;
    if (spaceNow === null || travel) spaceNow = spaceGoal;
    else if (spaceNow !== spaceGoal) {
      const want = (spaceGoal - spaceNow) * (1 - Math.exp(-dts / 0.6)),
        most = 0.42 * dts;
      spaceNow += clamp(want, -most, most);
      if (Math.abs(spaceGoal - spaceNow) < 0.002) spaceNow = spaceGoal;
      dirty = true;
    }
  }
  const space = spaceNow,
    sun = turnTo(sunLocal, sunSpace, space, E);
  const Lg = enu(cam.lon, cam.lat);
  let Lv = Lg;
  // near the ground the sky frame is rolled along with each camera step (not read from lon, lat)
  {
    const s = skyRoll,
      wr = (a, p) => a - Math.round(a / p) * p,
      dLon = s ? wr(cam.lon - s.lon, 2 * PI) : 0,
      dLat = s ? (-wrapZ(zOf(cam.lat) - s.z) / H) * PI : 0;
    if (!s || s.dim !== dimKey || flatK <= 0 || Math.abs(dLon) > 0.06 || Math.abs(dLat) > 0.06)
      skyRoll = { dim: dimKey, lon: cam.lon, z: zOf(cam.lat), E: Lg.E, N: Lg.N, U: Lg.U };
    else {
      if (dLon || dLat) {
        const ca = Math.cos(dLat),
          sa = Math.sin(dLat),
          U1 = add(mul(s.U, ca), mul(s.N, sa)),
          N1 = sub(mul(s.N, ca), mul(s.U, sa));
        const cb = Math.cos(dLon),
          sb = Math.sin(dLon),
          U2 = norm(add(mul(U1, cb), mul(s.E, sb))),
          E2 = norm(sub(s.E, mul(U2, dot(s.E, U2)))),
          N2 = cross(U2, E2);
        s.U = U2;
        s.E = dot(E2, sub(mul(s.E, cb), mul(U1, sb))) < 0 ? mul(E2, -1) : E2;
        s.N = dot(N2, N1) < 0 ? mul(N2, -1) : N2;
        s.lon = cam.lon;
        s.z = zOf(cam.lat);
      }
      const t = frameTurn([Lg.E, Lg.N, Lg.U], [s.E, s.N, s.U], flatK);
      Lv = { E: t[0], N: t[1], U: t[2] };
    }
  }
  const Lc = cubeF > 0 && flatK > 0 ? frameTurn([Lg.E, Lg.N, Lg.U], [E, N, U], flatK) : [Lg.E, Lg.N, Lg.U];
  const sc =
      flatK > 0
        ? scSpace.map((r) => add(add(mul(Lc[0], dot(r, Lv.E)), mul(Lc[1], dot(r, Lv.N))), mul(Lc[2], dot(r, Lv.U))))
        : scSpace,
    skyRot = [];
  // the travel direction is pinned to the sky. If the sky frame moved, all of this runs again
  if (travel && travel.dirS && travel.dirG && !again) {
    const d = travel.dirS,
      g = add(add(mul(sc[0], d[0]), mul(sc[1], d[1])), mul(sc[2], d[2]));
    if (g[0] !== travel.dirG[0] || g[1] !== travel.dirG[1] || g[2] !== travel.dirG[2]) {
      travel.dirG = g;
      return frame(true);
    }
  }
  for (const c of sc) skyRot.push(...tv3(c));
  const g2s = [sc[0][0], sc[1][0], sc[2][0], sc[0][1], sc[1][1], sc[2][1], sc[0][2], sc[1][2], sc[2][2]];
  const skyMix = 1 - smooth(1.2 * airOf().h * R, 5 * airOf().h * R, alt),
    elevL = dot(sunLocal, U),
    elevS = dot(sunSpace, U),
    elev = elevL + (elevS - elevL) * space;
  const flat = flatK,
    rows = [right, up, back],
    rotT = [];
  for (const c of [E, N, U]) for (const r of rows) rotT.push(dot(r, c));
  const o = sub(mul(Us, rOf(Us)), eye),
    tv = [dot(right, o), dot(up, o), dot(back, o)];
  const camF = [
    -(rotT[0] * tv[0] + rotT[1] * tv[1] + rotT[2] * tv[2]),
    -(rotT[3] * tv[0] + rotT[4] * tv[1] + rotT[5] * tv[2]),
  ];
  F = {
    cubeM,
    gm,
    globe,
    globeR,
    flatS,
    aziCube: aziP() > 0 && !cubeF && !flatS ? aziCube : 0,
    bendK,
    // bendH = how far away the horizon is, measured along the ground
    bendH: bendK > 0 ? Math.acos(1 / (1 + alt * bendK)) / bendK : 1e12,
    bendHorizon:
      bendK > 0
        ? (Math.acos(1 / (1 + (alt + 400) * bendK)) / bendK) * (aziCube && aziP() > 0 && !flatS ? 1.8 : 1.1) + 2000
        : Infinity,
    mixD: mixD || (bendK > 0 ? Math.acos(1 / (1 + alt * bendK)) / bendK : 1e12),
    dis: flatK > 0 && flatK < 1 ? smooth(0.85, 1, flatK) : 0,
    poleN: ((PI / 2 - cam.lat) / PI) * H,
    poleS: ((cam.lat + PI / 2) / PI) * H,
    camF,
    ortho,
    oh,
    camK,
    sc,
    // zoom out of the Nether and it turns into a ball of cracked glowing rock
    crust: dimKey === 'nether' ? smooth(R * 0.22, R * 1.25, alt) : 0,
    cube: cubeF,
    skyRot,
    g2s,
    viewRot: [right[0], up[0], back[0], right[1], up[1], back[1], right[2], up[2], back[2]],
    eyeV: tv3(eye),
    tgt: mul(Us, R0),
    flat,
    rotT,
    tv,
    tx: xOf(cam.lon),
    tz: zOf(cam.lat),
    w,
    h,
    aspect,
    E,
    N,
    U,
    fwd: f,
    side: cross(f, U),
    Rt,
    eye,
    eyeLen,
    eyeDir: norm(eye),
    alt,
    right,
    up,
    back,
    proj,
    theta,
    sunSpace,
    sun,
    sunLocal,
    space,
    skyMix,
    elev,
    day: smooth(-0.1, 0.15, elevL) + (smooth(-0.1, 0.15, elevS) - smooth(-0.1, 0.15, elevL)) * space,
    focal: h / 2 / TANY,
    horizon: Math.acos(clamp(R / eyeLen, -1, 1)) + 0.15,
  };
  return F;
}
const toView = (p) => [dot(F.right, p), dot(F.up, p), dot(F.back, p)];

function airCubeUniforms(S, gc) {
  if (!S.uAirM) return;
  if (!gc) {
    gl.uniformMatrix3fv(S.uAirM, false, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    gl.uniform3f(S.uAirO, 0, 0, 0);
    gl.uniform1f(S.uCubeB, R * 0.8);
    return;
  }
  const G = F.cubeM,
    reL = F.bendK > 0 ? 1 / F.bendK : F.globeR[0],
    cols = [0, 1, 2].map((i) => add(add(mul(F.E, G[i * 3]), mul(F.N, G[i * 3 + 1])), mul(F.U, G[i * 3 + 2])));
  const mid = sub(F.tgt, mul(F.U, reL / Math.max(Math.abs(G[2]), Math.abs(G[5]), Math.abs(G[8])))),
    M = [cols[0][0], cols[1][0], cols[2][0], cols[0][1], cols[1][1], cols[2][1], cols[0][2], cols[1][2], cols[2][2]];
  gl.uniformMatrix3fv(S.uAirM, false, M);
  gl.uniform3f(S.uAirO, -dot(cols[0], mid), -dot(cols[1], mid), -dot(cols[2], mid));
  gl.uniform1f(S.uCubeB, reL);
}
function globeUniforms(u) {
  if (u.uGM) gl.uniformMatrix3fv(u.uGM, false, F.gm);
  if (u.uGlobe) gl.uniform4fv(u.uGlobe, F.globe);
  if (u.uGlobeR) gl.uniform2fv(u.uGlobeR, F.globeR);
}

// block -> view space. Blends the real globe position with the bent map one, like the shaders
function toViewBlock(x, y, z) {
  const { U } = enu(lonOf(x), latOf(z)),
    v = toView(sub(mul(U, rOf(U) + (y - SEA)), F.eye));
  if (F.flat <= 0) return v;
  const ox = wrapX(x - F.tx),
    on = -wrapZ(z - F.tz),
    [fx, fn, h] = bent(ox, on, y - SEA),
    m = F.rotT;
  const f = [
    F.tv[0] + m[0] * fx + m[3] * fn + m[6] * h,
    F.tv[1] + m[1] * fx + m[4] * fn + m[7] * h,
    F.tv[2] + m[2] * fx + m[5] * fn + m[8] * h,
  ];
  if (on > F.poleN || on < -F.poleS) return f;
  return mix3(
    v,
    f,
    F.flat < 1 && F.bendK > 0 ? F.flat * (1 - smooth(0.7 * F.mixD, 1.2 * F.mixD, Math.hypot(ox, on))) : F.flat,
  );
}
const screenOf = (v) =>
  F.ortho ? [v[0] / (F.oh * F.aspect), v[1] / F.oh] : [v[0] / -v[2] / (TANY * F.aspect), v[1] / -v[2] / TANY];

// World position under a screen pixel
function pick(px, py) {
  const g = pickSphere(px, py);
  if (F.flat <= 0) return g;
  // free world. Hit the bent ground (a ball, or a box for the cube), unroll that to map x, z
  if (aziP() > 0 && F.bendK > 0 && !(F.cube > 0) && !F.flatS) {
    const nx = (px / canvas.clientWidth) * 2 - 1,
      ny = 1 - (py / canvas.clientHeight) * 2,
      m = F.rotT,
      re = 1 / F.bendK;
    const gw = F.globe[3],
      zM = [2, 5, 8].map((i) => Math.abs(F.cubeM[i])),
      lift = gw > 0 ? re / Math.max(...zM) : re;
    const d = norm([nx * TANY * F.aspect, ny * TANY, -1]),
      up = [m[6], m[7], m[8]],
      c = sub(F.tv, mul(up, F.aziCube ? lift : re)),
      rr = re + (cam.groundY - SEA);
    let q;
    if (F.aziCube) {
      const M = F.cubeM,
        E3 = [m[0], m[1], m[2]],
        N3 = [m[3], m[4], m[5]];
      let tN = -Infinity,
        tF = Infinity;
      for (let i = 0; i < 3; i++) {
        const ax = add(add(mul(E3, M[i * 3]), mul(N3, M[i * 3 + 1])), mul(up, M[i * 3 + 2])),
          o = -dot(c, ax),
          dd = dot(d, ax);
        if (Math.abs(dd) < 1e-12) {
          if (Math.abs(o) > rr) return null;
          continue;
        }
        const t0 = (-rr - o) / dd,
          t1 = (rr - o) / dd;
        tN = Math.max(tN, Math.min(t0, t1));
        tF = Math.min(tF, Math.max(t0, t1));
      }
      if (!(tN < tF) || tN <= 0) return null;
      q = sub(mul(d, tN), c);
    } else {
      const b = dot(d, c),
        disc = b * b - (dot(c, c) - rr * rr);
      if (disc < 0 || b <= 0) return null;
      q = sub(mul(d, b - Math.sqrt(disc)), c);
    }
    const ql = len(q),
      ang = Math.acos(clamp(dot(q, up) / ql, -1, 1));
    const e = q[0] * m[0] + q[1] * m[1] + q[2] * m[2],
      nn = q[0] * m[3] + q[1] * m[4] + q[2] * m[5],
      hl = Math.hypot(e, nn) || 1;
    let px0 = F.tx + (ang * re * e) / hl,
      pz0 = F.tz - (ang * re * nn) / hl;
    if (gw > 0) {
      const uu = dot(q, up),
        g = m3tv(F.gm, [e, nn, uu]),
        pl = gPlace(g, F.globeR[0], F.globe[2]);
      px0 += gw * (F.tx - F.globe[0] + pl[0] - px0);
      pz0 += gw * (F.tz + F.globe[1] - pl[1] - pz0);
    }
    // halfway between the two shapes theres nothing to invert, so it steps toward the pixel
    if (gw > 0 && gw < 1) {
      const gy = cam.groundY,
        st = Math.max(1, F.alt * 1e-3),
        gx0 = px0,
        gz0 = pz0;
      const cw = canvas.clientWidth / 2,
        ch = canvas.clientHeight / 2;
      const facing = (x, z) => {
          const v = toViewBlock(x, gy, z),
            vx = sub(toViewBlock(x + st, gy, z), v),
            vz = sub(toViewBlock(x, gy, z + st), v);
          const nn = cross(vx, vz);
          return dot(nn, v) / Math.max(len(nn) * len(v), 1e-30);
        },
        f0 = Math.sign(facing(gx0, gz0)) || 1;
      const miss = (x, z) => {
        const v = toViewBlock(x, gy, z);
        if (v[2] >= 0 || facing(x, z) * f0 < -0.05) return Infinity;
        const q = screenOf(v);
        return Math.hypot((q[0] - nx) * cw, (q[1] - ny) * ch);
      };
      for (let i = 0; i < 8; i++) {
        const a = toViewBlock(px0, gy, pz0);
        if (a[2] >= 0) break;
        const s0 = screenOf(a),
          sx = screenOf(toViewBlock(px0 + st, gy, pz0)),
          sz = screenOf(toViewBlock(px0, gy, pz0 + st));
        const a11 = (sx[0] - s0[0]) / st,
          a21 = (sx[1] - s0[1]) / st,
          a12 = (sz[0] - s0[0]) / st,
          a22 = (sz[1] - s0[1]) / st,
          det = a11 * a22 - a12 * a21;
        if (!(Math.abs(det) > 1e-18)) break;
        const ex = nx - s0[0],
          ey = ny - s0[1],
          dx = (ex * a22 - ey * a12) / det,
          dz = (ey * a11 - ex * a21) / det,
          lim = Math.max(64, F.alt);
        px0 += clamp(dx, -lim, lim);
        pz0 += clamp(dz, -lim, lim);
        if (Math.abs(dx) + Math.abs(dz) < 0.02) break;
      }
      if (!(miss(px0, pz0) <= miss(gx0, gz0))) {
        px0 = gx0;
        pz0 = gz0;
      }
      if (miss(px0, pz0) > 3) return null;
    }
    return held(lonOf(wrapX(px0)), latOf(pz0));
  }
  const nx = (px / canvas.clientWidth) * 2 - 1,
    ny = 1 - (py / canvas.clientHeight) * 2,
    gy = cam.groundY;
  const dv = [nx * TANY * F.aspect, ny * TANY, -1],
    m = F.rotT,
    h = gy - SEA;
  const o = [F.tv[0] + m[6] * h, F.tv[1] + m[7] * h, F.tv[2] + m[8] * h],
    n = [m[6], m[7], m[8]];
  const den = dot(dv, n);
  let x, z;
  if (Math.abs(den) > 1e-6 && dot(o, n) / den > 0) {
    const t = dot(o, n) / den,
      p = sub(mul(dv, t), o);
    x = F.tx + (p[0] * m[0] + p[1] * m[1] + p[2] * m[2]);
    z = F.tz - (p[0] * m[3] + p[1] * m[4] + p[2] * m[5]);
  } else if (g) {
    x = xOf(g.lon);
    z = zOf(g.lat);
  } else return null;
  for (let i = 0; i < 7; i++) {
    const a = toViewBlock(x, gy, z);
    if (a[2] >= 0) return g;
    const s0 = screenOf(a),
      sx = screenOf(toViewBlock(x + 1, gy, z)),
      sz = screenOf(toViewBlock(x, gy, z + 1));
    const a11 = sx[0] - s0[0],
      a21 = sx[1] - s0[1],
      a12 = sz[0] - s0[0],
      a22 = sz[1] - s0[1],
      det = a11 * a22 - a12 * a21;
    if (Math.abs(det) < 1e-12) break;
    const ex = nx - s0[0],
      ey = ny - s0[1],
      dx = (ex * a22 - ey * a12) / det,
      dz = (ey * a11 - ex * a21) / det;
    const lim = Math.max(64, F.alt * 4);
    x += clamp(dx, -lim, lim);
    z += clamp(dz, -lim, lim);
    if (Math.abs(dx) + Math.abs(dz) < 0.02) break;
  }
  // wandered off more than a quarter of the world? the plain ball answer is safer then
  if (Math.abs(wrapZ(z - F.tz)) > H / 4) return g;
  return held(lonOf(wrapX(x)), latOf(z));
}

function pickDrag(px, py) {
  return F.cube > 0 && F.camK > 0.5 ? pickSphere(px, py, R) : pick(px, py);
}
// mouse ray against the ball. On the cube the radius changes with the spot, so up to 10 rounds
function pickSphere(px, py, fixed) {
  const nx = (px / canvas.clientWidth) * 2 - 1,
    ny = 1 - (py / canvas.clientHeight) * 2;
  const dv = norm([nx * TANY * F.aspect, ny * TANY, -1]);
  const d = add(add(mul(F.right, dv[0]), mul(F.up, dv[1])), mul(F.back, dv[2]));
  let r = fixed || (F.cube > 0 ? R * 1.4 : F.Rt),
    p = null;
  for (let i = 0; i < (F.cube > 0 && !fixed ? 10 : 1); i++) {
    const b = dot(F.eye, d),
      c = dot(F.eye, F.eye) - r * r,
      disc = b * b - c;
    if (disc < 0 || b > 0) return null;
    p = add(F.eye, mul(d, -b - Math.sqrt(disc)));
    if (fixed) break;
    const r2 = rOf(norm(p)) + cam.groundY - SEA;
    if (Math.abs(r2 - r) < 0.5) break;
    r = r2;
  }
  return held(Math.atan2(p[0], p[2]), Math.asin(clamp(p[1] / len(p), -1, 1)));
}

// Block position to screen pixel
function project(x, y, z) {
  // null = far side of the planet, behind the camera, or off screen. Or past the end of a cylinder
  if (CYL && Math.abs(z) > H / 2) return null;
  if (F.flat < 1) {
    const { U } = enu(lonOf(x), latOf(z));
    if (dot(sub(mul(U, rOf(U) + (y - SEA)), F.eye), U) > 0) return null;
  }
  const v = toViewBlock(x, y, z);
  if (v[2] >= 0) return null;
  const [sx, sy] = screenOf(v);
  if (Math.abs(sx) > 1.1 || Math.abs(sy) > 1.1) return null;
  return [((sx + 1) / 2) * canvas.clientWidth, ((1 - sy) / 2) * canvas.clientHeight];
}

// tiles = the cache (key is level/x/z), has[L] = which tiles exist at all on level L
const tiles = new Map(),
  has = [];
let loading = 0,
  indexV = 0,
  regionCount = 0,
  baseV = null,
  worldGen = 0;
const zeqOf = {};
const key = (L, tx, tz) => L + '/' + tx + '/' + tz;
// Which tiles the server has
async function loadIndex() {
  try {
    const gen = worldGen,
      j = await (await fetch(API + 'api/index')).json();
    // dimension got switched while waiting. This answer is for the old one
    if (gen !== worldGen) return;
    if (j.base !== undefined && j.base !== baseV) {
      const first = baseV === null;
      baseV = j.base;
      if (!first) loadBase();
    }
    if (j.v === indexV) return;
    indexV = j.v;
    regionCount = j.regions;
    if (Number.isFinite(j.equatorZ)) {
      if (j.equatorZ !== ZEQ0) {
        const z = zOf(cam.lat);
        ZEQ = ZEQ0 = j.equatorZ;
        eqS = null;
        cam.lat = clamp(latOf(z), -PI / 2 + 0.0015, PI / 2 - 0.0015);
      }
      zeqOf[dimKey] = ZEQ0;
    }
    // free worlds send a list of regions, wrapped ones a bitmap (one bit per region)
    if (j.list !== undefined) {
      freeIndex(j.list);
      brandUi();
      dirty = true;
      return;
    }
    hasFree = null;
    const bits = Uint8Array.from(atob(j.bits), (c) => c.charCodeAt(0));
    let cur = new Uint8Array(RX * RZ);
    for (let i = 0; i < cur.length; i++) cur[i] = (bits[i >> 3] >> (i & 7)) & 1;
    // a region thats gone on the server takes its tiles and voxel patches with it
    if (has[0])
      for (let i = 0; i < cur.length; i++)
        if (has[0][i] && !cur[i]) {
          const rx = i % RX,
            rz = (i - rx) / RX;
          for (let L = 0; L <= MAXL; L++) {
            const k = key(L, rx >> L, rz >> L),
              t = tiles.get(k);
            if (t && t.state === 'ready') {
              gl.deleteTexture(t.texA);
              gl.deleteTexture(t.texB);
              gl.deleteTexture(t.texS);
              tiles.delete(k);
            }
          }
          for (const [k, p] of [...vox])
            if (
              p.state === 'ready' &&
              Math.floor((p.px * (PATCH << p.L)) / TILE) + RX / 2 === rx &&
              Math.floor((p.pz * (PATCH << p.L)) / TILE) + RZ / 2 === rz
            ) {
              gl.deleteVertexArray(p.vao);
              gl.deleteBuffer(p.vbo);
              voxBytes -= p.bytes;
              vox.delete(k);
            }
        }
    has[0] = cur;
    // a coarser tile exists if any of the 4 under it does
    for (let L = 1; L <= MAXL; L++) {
      const w = RX >> L,
        h = RZ >> L,
        nx = new Uint8Array(w * h),
        pw = RX >> (L - 1);
      for (let z = 0; z < h; z++)
        for (let x = 0; x < w; x++)
          nx[z * w + x] =
            cur[2 * z * pw + 2 * x] |
            cur[2 * z * pw + 2 * x + 1] |
            cur[(2 * z + 1) * pw + 2 * x] |
            cur[(2 * z + 1) * pw + 2 * x + 1];
      has[L] = nx;
      cur = nx;
    }
    brandUi();
    dirty = true;
  } catch (e) {}
}

// index of a free world = base64 of int32 pairs (x, then z). A lone "=" means empty
let hasFree = null;
function freeIndex(list) {
  const raw = Uint8Array.from(atob(list === '=' ? '' : list), (c) => c.charCodeAt(0)),
    dv = new DataView(raw.buffer),
    cur = new Set();
  for (let o = 0; o + 8 <= raw.length; o += 8) cur.add(dv.getInt32(o + 4, true) * RX + dv.getInt32(o, true));
  if (hasFree)
    for (const i of hasFree[0])
      if (!cur.has(i)) {
        const rx = i % RX,
          rz = (i - rx) / RX;
        for (let L = 0; L <= MAXL; L++) {
          const k = key(L, rx >> L, rz >> L),
            t = tiles.get(k);
          if (t && t.state === 'ready') {
            gl.deleteTexture(t.texA);
            gl.deleteTexture(t.texB);
            gl.deleteTexture(t.texS);
            tiles.delete(k);
          }
        }
        for (const [k, p] of [...vox])
          if (
            p.state === 'ready' &&
            Math.floor((p.px * (PATCH << p.L)) / TILE) + RX / 2 === rx &&
            Math.floor((p.pz * (PATCH << p.L)) / TILE) + RZ / 2 === rz
          ) {
            gl.deleteVertexArray(p.vao);
            gl.deleteBuffer(p.vbo);
            voxBytes -= p.bytes;
            vox.delete(k);
          }
      }
  const sets = [cur];
  for (let L = 1; L <= MAXL; L++) {
    const n = new Set(),
      w = RX >> L;
    for (const i of sets[L - 1]) {
      const pw = RX >> (L - 1),
        x = i % pw,
        z = (i - x) / pw;
      n.add((z >> 1) * w + (x >> 1));
    }
    sets.push(n);
  }
  hasFree = sets;
}
const hasData = (L, tx, tz) =>
  hasFree ? !!(hasFree[L] && hasFree[L].has(tz * (RX >> L) + tx)) : !!(has[L] && has[L][tz * (RX >> L) + tx]);

// half the way around the planet of a free world, in blocks. 0 = no planet set
const aziP = () => (WORLDS[dimKey] && WORLDS[dimKey].planet) || 0;
const brandUi = () => {
  const el = $('dimName');
  el.className = dimKey;
  txt(el, DIMS[dimKey].name, true);
  txt($('copy'), '© Waldo');
};
$('copy').onclick = () => window.open('licenses.txt', '_blank', 'noopener');

const baseOf = {},
  baseBin = {};
// ---------- preview (land thats not generated yet) ----------
async function loadBase(key = dimKey) {
  try {
    const pre = key === 'overworld' ? '' : 'd/' + key + '/',
      j = await (await fetch(pre + 'api/base')).json();
    if (j.free) {
      freeBase(key, j);
      return;
    }
    if (!j.w) {
      baseNone[key] = true;
      return;
    }
    const sig = j.bin + '|' + JSON.stringify(j.colors) + JSON.stringify(j.glow || 0);
    if (baseOf[key] && baseOf[key].sig === sig) return;
    let bin = baseBin[key];
    if (!bin || bin.v !== j.bin)
      bin = baseBin[key] = { v: j.bin, buf: new Uint8Array(await (await fetch(pre + 'api/base.bin')).arrayBuffer()) };
    const n = j.w * j.h;
    if (bin.buf.length < n) return;
    const idx = bin.buf.subarray(0, n),
      px = new Uint8Array(n * 4),
      hole = j.void ?? -1;
    // which biomes are water? guessed from the name (modded ones too), only if the color is dark
    const sea = (j.names || []).map(
      (nm, k) =>
        /(^|[:_])ocean$|(^|[:_])river$|trench$|coral_reef$|seagrass_bed$|red_meadow$|tide_pools$/.test(nm) &&
        Math.max(...(j.colors[k] || [255, 255, 255])) < 190,
    );
    // alpha says what a pixel is. 0 void, 216 water, 255 land (the End hides its glow in there)
    for (let i = 0; i < n; i++) {
      const c = j.colors[idx[i]] || [60, 80, 120];
      px[i * 4] = c[0];
      px[i * 4 + 1] = c[1];
      px[i * 4 + 2] = c[2];
      px[i * 4 + 3] =
        idx[i] === hole ? 0 : sea[idx[i]] ? 216 : key === 'end' ? 252 | endGlow(j.glow && j.glow[idx[i]]) : 255;
      if (key === 'end' && idx[i] === hole) px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 0;
    }
    // optional 2nd layer paints over some pixels. 1 = lava orange, 2 and 3 = nearly black
    if (bin.buf.length >= 2 * n) {
      const kind = bin.buf.subarray(n, 2 * n),
        K = [null, [226, 98, 20], [30, 20, 20], [16, 9, 9]];
      for (let i = 0; i < n; i++) {
        const c = K[kind[i]];
        if (c) {
          px[i * 4] = c[0];
          px[i * 4 + 1] = c[1];
          px[i * 4 + 2] = c[2];
        }
      }
    }
    const old = baseOf[key];
    baseOf[key] = {
      tex: tex(j.w, j.h, px, { linear: true, repeat: true }),
      w: j.w,
      h: j.h,
      idx,
      names: j.names,
      clim: j.climate || null,
      sig,
    };
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    if (key === dimKey) {
      base = baseOf[key];
      baseTex = base.tex;
    }
    // the one before. Nothing points at it any more, and the GC alone is slow to give GPU memory back
    if (old && old.tex) gl.deleteTexture(old.tex);
    dirty = true;
  } catch (e) {}
}

const endGlow = (g) => Math.min(3, Math.round(Math.min(100, Math.round((g || 0) / 5)) / 33.4));
// End pixel. Alpha = how much of it is land (top 6 bits) + the glow (low 2)
const endTexel = (rgba32, share255) => {
  const s6 = rgba32 >>> 24 === 0 ? 0 : Math.round((share255 * 63) / 255),
    k = s6 / 63;
  return (
    ((((s6 << 2) | ((rgba32 >>> 24) & 3)) << 24) |
      (Math.round(((rgba32 >>> 16) & 255) * k) << 16) |
      (Math.round(((rgba32 >>> 8) & 255) * k) << 8) |
      Math.round((rgba32 & 255) * k)) >>>
    0
  );
};
/*
 * Preview of a free world. Tiles of 128x128 px get painted into a 1024x1024
 * window around the camera, 6 downloads at a time.
 * On level p one pixel is 16 << p blocks.
 */
const PV_SIDE = 128,
  PV_WIN = 1024,
  PV_BUSY = 6;

const pvLevel = (vr) => {
  let p = 0;
  while ((16 << p) * PV_WIN < 2.3 * vr && p < 12) p++;
  return p;
};

const pvSeen = (k) => {
  const P = (WORLDS[k] && WORLDS[k].planet) || 98304;
  if (k !== dimKey || !F.alt) return P / 2;
  const re = Math.max(P / PI, (HORIZON * HORIZON * SC * SC) / (2 * F.alt)),
    v = re * Math.min(PI / 2, Math.acos(re / (re + F.alt)));
  const fl = F.flatS ? F.alt * TANY * Math.hypot(F.aspect || 1, 1) * 1.75 : 0;
  const g = F.globe;
  return Math.max(
    fl,
    g && g[3] > 0 ? Math.max(v, g[3] * (Math.hypot(g[0], g[1]) + (g[2] > 1.5 ? (7.4 * P) / PI : P))) : v,
  );
};
function freeBase(key, j) {
  let b = baseOf[key];
  if (!b || !b.free) {
    const px = new Uint8Array(PV_WIN * PV_WIN * 4);
    b = baseOf[key] = {
      free: true,
      tiles: new Map(),
      win: null,
      w: PV_WIN,
      h: PV_WIN,
      names: [],
      pal: new Uint8Array(1024),
      px,
      sig: '',
      busy: 0,
      redraw: true,
      drawn: 0,
      asked: 0,
    };
    b.pxN = new Uint8Array(PV_WIN * PV_WIN * 4);
    // one texture holds both windows side by side, far one left, near one right
    b.tex = tex(PV_WIN * 2, PV_WIN, new Uint8Array(PV_WIN * 2 * PV_WIN * 4), { linear: true });
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  }
  if (j.pvv) b.pvv = j.pvv;
  const sig = JSON.stringify(j.names) + JSON.stringify(j.colors) + JSON.stringify(j.glow || 0);
  if (sig !== b.sig) {
    b.sig = sig;
    b.names = j.names || [];
    b.clim = j.climate || null;
    const hole = j.void ?? -1,
      pal = new Uint8Array(1024);
    for (let i = 0; i < 256; i++) {
      const nm = b.names[i] || '',
        c = (j.colors && j.colors[i]) || [60, 80, 120];
      const sea =
        /(^|[:_])ocean$|(^|[:_])river$|trench$|coral_reef$|seagrass_bed$|red_meadow$|tide_pools$/.test(nm) &&
        Math.max(...c) < 190;
      pal[i * 4] = c[0];
      pal[i * 4 + 1] = c[1];
      pal[i * 4 + 2] = c[2];
      pal[i * 4 + 3] = i === hole ? 0 : sea ? 216 : key === 'end' ? 252 | endGlow(j.glow && j.glow[i]) : 255;
    }
    b.pal = pal;
    b.redraw = true;
    b.redrawN = true;
  }
  if (key === dimKey) {
    base = b;
    baseTex = b.tex;
  }
  dirty = true;
}
// Asks for one preview tile. The server may send a stand in while it works on the real
// one (header X-Stand-In). Then I ask again, waiting twice as long each time, up to 60 s
function pvFetch(k, b, lv, px, pz, kk) {
  const old = b.tiles.get(kk),
    keep = old && old.standIn && old.data;
  const t = keep ? old : { state: 'loading' };
  if (keep) t.standIn = 'asking';
  else b.tiles.set(kk, t);
  b.busy++;
  fetch(
    (k === 'overworld' ? '' : 'd/' + k + '/') +
      'api/pv/' +
      lv +
      '/' +
      px +
      '/' +
      pz +
      (b.pvv ? '?v=' + encodeURIComponent(b.pvv) : ''),
  )
    .then(async (r) => {
      if (r.status === 200) {
        const nd = new Uint8Array(await r.arrayBuffer()),
          si = r.headers.get('X-Stand-In') === '1';
        const same = keep && t.data && t.data.length === nd.length && t.data.every((v, i) => v === nd[i]);
        t.data = nd;
        t.state = 'ready';
        t.standIn = si;
        if (si) {
          t.wait = Math.min(60000, (t.wait || 2000) * 2);
          t.again = performance.now() + t.wait;
          setTimeout(() => {
            dirty = true;
          }, t.wait + 50);
        }
        if (same) {
          setTimeout(() => {
            dirty = true;
          }, 0);
          return;
        }
        (b.arrived || (b.arrived = [])).push([lv, px, pz, t]);
        setTimeout(() => {
          dirty = true;
        }, 0);
        // the tile uses a biome the palette doesnt know yet -> get the palette again
        let mx = 0;
        for (let i = 0; i < PV_SIDE * PV_SIDE; i++) if (t.data[i] > mx) mx = t.data[i];
        if (mx >= b.names.length && performance.now() - b.asked > 2000) {
          b.asked = performance.now();
          loadBase(k);
        }
      } else if (keep) {
        t.standIn = true;
        const dl = r.status === 202 ? Math.min(60000, (t.wait || 2000) * 2) : 20000;
        t.wait = dl;
        t.again = performance.now() + dl;
        setTimeout(() => {
          dirty = true;
        }, dl + 50);
      } else {
        // 202 = the server is still making it, back in 1.5 s. Anything else waits 20 s
        if (r.status === 404) b.pvNone = true;
        t.state = 'wait';
        t.retry = performance.now() + (r.status === 202 ? 1500 : 20000);
        setTimeout(
          () => {
            dirty = true;
          },
          r.status === 202 ? 1600 : 20100,
        );
      }
    })
    .catch(() => {
      if (keep) {
        t.standIn = true;
        t.again = performance.now() + 20000;
      } else {
        t.state = 'wait';
        t.retry = performance.now() + 20000;
      }
      setTimeout(() => {
        dirty = true;
      }, 20050);
    })
    .finally(() => {
      b.busy--;
      dirty = true;
      if (b.at && F)
        try {
          pvWindow(k, b, b.at[0], b.at[1]);
        } catch (e) {}
    });
}

const pvLevels = (p) => (p + 4 <= 14 ? [p + 4] : []).concat([p + 2, p + 1, p]);

function pvWindow(k, b, cx, cz) {
  b.at = [cx, cz];
  const vr = pvSeen(k),
    had = b.win ? b.win.p : -1,
    up = pvLevel(vr),
    down = pvLevel(vr * 1.5);
  // level goes up right away but down only with 1.5x of slack, or it flip flops nonstop
  const p = had < 0 ? up : up > had ? up : down < had ? down : had,
    step = 16 << p,
    S = PV_WIN * step,
    T2 = PV_SIDE * (16 << (p + 2));
  let w = b.win;
  if (!w || w.p !== p || Math.abs(cx - w.cx) > S / 4 || Math.abs(cz - w.cz) > S / 4) {
    w = b.win = { p, step, S, cx: Math.round(cx / T2) * T2, cz: Math.round(cz / T2) * T2 };
    b.redraw = true;
    if (b.tiles.size > 400)
      for (const [kk, t] of b.tiles) {
        const [lv, px, pz] = kk.split('/').map(Number),
          T = PV_SIDE * (16 << lv);
        if (t.state !== 'loading' && (Math.abs((px + 0.5) * T - w.cx) > S || Math.abs((pz + 0.5) * T - w.cz) > S))
          b.tiles.delete(kk);
      }
  }
  const now = performance.now();
  for (const lv of pvLevels(p)) {
    if (b.busy >= PV_BUSY) break;
    const T = PV_SIDE * (16 << lv),
      a0 = Math.floor((w.cx - S / 2) / T),
      a1 = Math.floor((w.cx + S / 2 - 1) / T),
      c0 = Math.floor((w.cz - S / 2) / T),
      c1 = Math.floor((w.cz + S / 2 - 1) / T),
      want = [];
    for (let pz = c0; pz <= c1; pz++)
      for (let px = a0; px <= a1; px++) {
        const kk = lv + '/' + px + '/' + pz,
          t = b.tiles.get(kk);
        if (
          t &&
          ((t.state === 'ready' && !(t.standIn === true && now >= t.again)) ||
            t.state === 'loading' ||
            t.standIn === 'asking' ||
            now < t.retry)
        )
          continue;
        want.push([Math.hypot((px + 0.5) * T - cx, (pz + 0.5) * T - cz), px, pz, kk]);
      }
    want.sort((a, c) => a[0] - c[0]);
    for (const [, px, pz, kk] of want) {
      if (b.busy >= PV_BUSY) break;
      pvFetch(k, b, lv, px, pz, kk);
    }
    if (want.length) break;
  }
  // nwin = a second, finer window right around the camera, for when its low
  const altN = F ? F.alt : 1e9,
    hadN = b.nwin ? b.nwin.p : -1,
    lvFor = (h) => {
      let q = 0;
      while ((16 << q) * PV_WIN < 5 * h && q < 12) q++;
      return q;
    };
  let pN =
    hadN < 0 ? lvFor(altN) : lvFor(altN) > hadN ? lvFor(altN) : lvFor(altN * 1.4) < hadN ? lvFor(altN * 1.4) : hadN;
  pN = Math.min(pN, p - 1);
  if (k === 'end') pN = 0;
  const SN = PV_WIN * (16 << pN),
    nearOn =
      k === dimKey &&
      pN >= 0 &&
      pN < p &&
      (k === 'end' ? altN < SN : altN < (SN / 5) * 1.0001 + (pN === p - 1 ? 0 : 1e9)) &&
      !travel;
  if (!nearOn) b.nwin = null;
  else {
    const T2N = PV_SIDE * (16 << (pN + 2));
    let nw = b.nwin;
    if (!nw || nw.p !== pN || Math.abs(cx - nw.cx) > SN / 8 || Math.abs(cz - nw.cz) > SN / 8) {
      nw = b.nwin = { p: pN, step: 16 << pN, S: SN, cx: Math.round(cx / T2N) * T2N, cz: Math.round(cz / T2N) * T2N };
      b.redrawN = true;
    }
    for (let lv = pN + 1; lv >= pN && b.busy < PV_BUSY; lv--) {
      const T = PV_SIDE * (16 << lv),
        a0 = Math.floor((nw.cx - SN / 2) / T),
        a1 = Math.floor((nw.cx + SN / 2 - 1) / T),
        c0 = Math.floor((nw.cz - SN / 2) / T),
        c1 = Math.floor((nw.cz + SN / 2 - 1) / T),
        want = [];
      for (let pz = c0; pz <= c1; pz++)
        for (let px = a0; px <= a1; px++) {
          const kk = lv + '/' + px + '/' + pz,
            t = b.tiles.get(kk);
          if (
            t &&
            ((t.state === 'ready' && !(t.standIn === true && now >= t.again)) ||
              t.state === 'loading' ||
              t.standIn === 'asking' ||
              now < t.retry)
          )
            continue;
          want.push([Math.hypot((px + 0.5) * T - cx, (pz + 0.5) * T - cz), px, pz, kk]);
        }
      want.sort((a, c) => a[0] - c[0]);
      for (const [, px, pz, kk] of want) {
        if (b.busy >= PV_BUSY) break;
        pvFetch(k, b, lv, px, pz, kk);
      }
      if (want.length) break;
    }
  }
  pvArrived(k, b);
  if (b.redraw && now - b.drawn > 200) {
    pvCompose(k, b);
    b.redraw = false;
    b.drawn = now;
  } else if (b.redraw)
    setTimeout(() => {
      dirty = true;
    }, 220);
  if (b.nwin && b.redrawN && now - (b.drawnN || 0) > 200) {
    pvCompose(k, b, b.nwin, b.pxN, PV_WIN);
    b.redrawN = false;
    b.drawnN = now;
  } else if (b.nwin && b.redrawN)
    setTimeout(() => {
      dirty = true;
    }, 220);
}

// paints one tile into a window. lvl keeps the finest level per pixel, coarse never covers fine
function pvPaintTile(k, b, w, px32, pal32, t, lv, pxi, pz) {
  const N2 = PV_SIDE * PV_SIDE,
    st = 16 << lv,
    T = PV_SIDE * st,
    r = st / w.step,
    x0 = w.cx - w.S / 2,
    z0 = w.cz - w.S / 2,
    lvl = w.lvl,
    ids = w.ids;
  const d = t.data,
    kind = k === 'nether' && d.length >= 2 * N2,
    K = PV_KIND,
    ecov = k === 'end' && d.length >= 2 * N2;
  let yLo = PV_WIN,
    yHi = -1;
  for (let j = 0; j < PV_SIDE; j++) {
    const ty = (pz * T + j * st - z0) / w.step;
    if (ty + r <= 0 || ty >= PV_WIN) continue;
    const y0 = Math.max(0, ty),
      y1 = Math.min(PV_WIN, ty + r);
    for (let i = 0; i < PV_SIDE; i++) {
      const tx = (pxi * T + i * st - x0) / w.step;
      if (tx + r <= 0 || tx >= PV_WIN) continue;
      const q = j * PV_SIDE + i,
        kc = kind ? d[N2 + q] : 0,
        base = pal32[d[q]],
        cv = ecov ? d[N2 + q] : 255,
        col = kc ? (K[kc] | (base & 0xff000000)) >>> 0 : k === 'end' ? endTexel(base, cv) : base;
      const xa = Math.max(0, tx),
        xb = Math.min(PV_WIN, tx + r);
      for (let y = y0; y < y1; y++) {
        const o = y * PV_WIN;
        for (let x = xa; x < xb; x++)
          if (lvl[o + x] >= lv) {
            lvl[o + x] = lv;
            px32[o + x] = col;
            if (ids) ids[o + x] = d[q];
          }
      }
      if (y0 < yLo) yLo = y0;
      if (y1 - 1 > yHi) yHi = y1 - 1;
    }
  }
  return [yLo, yHi];
}
const PV_KIND = (() => {
  const c = (r, g, bl) => (r | (g << 8) | (bl << 16)) >>> 0;
  return [0, c(226, 98, 20), c(30, 20, 20), c(16, 9, 9)];
})();
const pvPal32 = (b) => {
  if (b.pal32 && b.pal32.src === b.pal) return b.pal32;
  const p = new Uint32Array(256);
  for (let i = 0; i < 256; i++)
    p[i] = (b.pal[i * 4] | (b.pal[i * 4 + 1] << 8) | (b.pal[i * 4 + 2] << 16) | (b.pal[i * 4 + 3] << 24)) >>> 0;
  p.src = b.pal;
  return (b.pal32 = p);
};

function pvCompose(k, b, w = b.win, px = b.px, xoff = 0) {
  const px32 = new Uint32Array(px.buffer, px.byteOffset, px.length >> 2),
    pal32 = pvPal32(b);
  if (!w.lvl) w.lvl = new Uint8Array(PV_WIN * PV_WIN);
  w.lvl.fill(255);
  if (!w.ids) w.ids = new Uint8Array(PV_WIN * PV_WIN);
  w.ids.fill(255);
  b.idsVer = (b.idsVer || 0) + 1;
  px32.fill((60 | (80 << 8) | (120 << 16) | ((k === 'end' ? 0 : 255) << 24)) >>> 0);
  const x0 = w.cx - w.S / 2,
    z0 = w.cz - w.S / 2;
  for (const lv of pvLevels(w.p)) {
    const T = PV_SIDE * (16 << lv),
      a0 = Math.floor(x0 / T),
      a1 = Math.floor((x0 + w.S - 1) / T),
      c0 = Math.floor(z0 / T),
      c1 = Math.floor((z0 + w.S - 1) / T);
    for (let pz = c0; pz <= c1; pz++)
      for (let pxi = a0; pxi <= a1; pxi++) {
        const t = b.tiles.get(lv + '/' + pxi + '/' + pz);
        if (t && t.state === 'ready') pvPaintTile(k, b, w, px32, pal32, t, lv, pxi, pz);
      }
  }
  gl.bindTexture(gl.TEXTURE_2D, b.tex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, xoff, 0, PV_WIN, PV_WIN, gl.RGBA, gl.UNSIGNED_BYTE, px);
  gl.generateMipmap(gl.TEXTURE_2D);
  dirty = true;
}

function pvArrived(k, b) {
  const list = b.arrived;
  if (!list || !list.length) return;
  b.arrived = [];
  const pal32 = pvPal32(b);
  let sent = false;
  for (const [w, px, xoff, full] of [
    [b.win, b.px, 0, b.redraw],
    [b.nwin, b.pxN, PV_WIN, b.redrawN],
  ]) {
    if (!w || full || !w.lvl) continue;
    const px32 = new Uint32Array(px.buffer, px.byteOffset, px.length >> 2);
    let yLo = PV_WIN,
      yHi = -1;
    for (const [lv, pxi, pz, t] of list) {
      if (lv < w.p || (lv > w.p + 2 && lv !== w.p + 4) || t.state !== 'ready') continue;
      const [a, c] = pvPaintTile(k, b, w, px32, pal32, t, lv, pxi, pz);
      if (a < yLo) yLo = a;
      if (c > yHi) yHi = c;
    }
    if (yHi < yLo) continue;
    gl.bindTexture(gl.TEXTURE_2D, b.tex);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      xoff,
      yLo,
      PV_WIN,
      yHi - yLo + 1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(px.buffer, px.byteOffset + yLo * PV_WIN * 4, (yHi - yLo + 1) * PV_WIN * 4),
    );
    sent = true;
  }
  if (sent) {
    gl.generateMipmap(gl.TEXTURE_2D);
    b.painted = (b.painted || 0) + 1;
    b.idsVer = (b.idsVer || 0) + 1;
    dirty = true;
  }
}

// dimensions that arent on screen keep a preview too (around their middle), for the planets
function freeTick() {
  for (const k in baseOf) {
    const b = baseOf[k];
    if (!b.free) continue;
    const m = midOf(k);
    if (k === dimKey) pvWindow(k, b, F.tx, F.tz);
    else pvWindow(k, b, m[0], m[1]);
  }
}

// free worlds only. Tells the tile shader where this tile sits inside the two preview windows
function tileFree(u, x0, z0, size) {
  const w = WORLDS[dimKey];
  if (!w || !w.free) {
    gl.uniform4f(u.uTileF, 0, 0, 0, 1);
    gl.uniform2f(u.uTileP, 0, 0);
    gl.uniform4f(u.uBaseTN, 0, 0, 0, 0);
    gl.uniform2f(u.uBaseStep, 0, 0);
    return;
  }
  {
    const bw = base && base.free && base.win,
      bn = base && base.free && base.nwin;
    gl.uniform2f(u.uBaseStep, bw ? bw.step : 0, bn ? bn.step : bw ? bw.step : 0);
  }
  {
    const nw = base && base.free && base.nwin;
    if (nw)
      gl.uniform4f(
        u.uBaseTN,
        (x0 - nw.cx + nw.S / 2) / nw.S,
        (z0 - nw.cz + nw.S / 2) / nw.S,
        size / nw.S,
        base.win && nw.p < base.win.p - 1 && dimKey !== 'end'
          ? 1
          : dimKey === 'end'
            ? 1 - smooth(nw.S * 0.7, nw.S, F.alt)
            : 1 - smooth(nw.S / 7, nw.S / 5, F.alt),
      );
    else gl.uniform4f(u.uBaseTN, 0, 0, 0, 0);
  }
  {
    const win = base && base.free && base.win;
    if (win)
      gl.uniform4f(
        u.uBaseT,
        (x0 - win.cx + win.S / 2) / win.S,
        (z0 - win.cz + win.S / 2) / win.S,
        size / win.S,
        size / win.S,
      );
    else gl.uniform4f(u.uBaseT, 0, 0, 0, 0);
  }
  const M = 16128,
    m = (v) => ((v % M) + M) % M,
    P2 = 2 * (w.planet || 98304),
    b = midOf(dimKey),
    px = (x0 - b[0]) / P2 + 0.5;
  gl.uniform4f(u.uTileF, m(x0), m(z0), 1, P2);
  gl.uniform2f(u.uTileP, px - Math.floor(px), (z0 - b[1]) / (P2 / 2) + 0.5);
}

/*
 * Border shapes (ChunkyBorder has all of these)
 *   0 box   1 ellipse   2 diamond          these have formulas
 *   3 triangle   4 pentagon   5 hexagon   6 star   polygons
 */
function borderPoly(b) {
  const sh = b[4] || 0,
    r = b[2];
  if (sh < 3) return null;
  if (b.poly && b.poly.r === r && b.poly.sh === sh) return b.poly.p;
  const at = (deg) => [r * Math.cos((deg * PI) / 180), r * Math.sin((deg * PI) / 180)];
  let p;
  if (sh === 3)
    p = [
      [r, r],
      [-r, r],
      [0, -r],
    ];
  else if (sh === 5) p = [60, 120, 180, 240, 300, 360].map(at);
  else {
    const o = [54, 126, 198, 270, 342].map(at);
    p = o;
    if (sh === 6) {
      const X = (a, b2, c, d) => {
        const den = (a[0] - b2[0]) * (c[1] - d[1]) - (a[1] - b2[1]) * (c[0] - d[0]);
        if (!den) return a;
        const t = ((a[0] - c[0]) * (c[1] - d[1]) - (a[1] - c[1]) * (c[0] - d[0])) / den;
        return [a[0] + t * (b2[0] - a[0]), a[1] + t * (b2[1] - a[1])];
      };
      const [p1, p2, p3, p4, p5] = o,
        i1 = X(p1, p3, p2, p5),
        i2 = X(p1, p3, p2, p4),
        i3 = X(p2, p4, p3, p5),
        i4 = X(p3, p5, p1, p4),
        i5 = X(p1, p4, p2, p5);
      p = [p1, i1, p2, i2, p3, i3, p4, i4, p5, i5];
    }
  }
  b.poly = { r, sh, p };
  return p;
}

function polyDist(P, qx, qz) {
  let dm = Infinity,
    nx = qx,
    nz = qz,
    inside = false;
  for (let i = 0; i < P.length; i++) {
    const a = P[i],
      c = P[(i + 1) % P.length],
      ex = c[0] - a[0],
      ez = c[1] - a[1],
      t = clamp(((qx - a[0]) * ex + (qz - a[1]) * ez) / (ex * ex + ez * ez), 0, 1),
      px = a[0] + ex * t,
      pz = a[1] + ez * t,
      d = Math.hypot(qx - px, qz - pz);
    if (d < dm) {
      dm = d;
      nx = px;
      nz = pz;
    }
    if (a[1] > qz !== c[1] > qz && qx < (ex * (qz - a[1])) / ez + a[0]) inside = !inside;
  }
  return [inside ? dm : -dm, nx, nz];
}
const bordOf = (x0, z0) => {
  const w = WORLDS[dimKey],
    b = w && w.border;
  return b
    ? [w.free ? b[0] - x0 : wrapX(b[0] - x0), w.free ? b[1] - z0 : wrapZ(b[1] - z0), b[2], w.free ? 1 : 2]
    : [0, 0, 1e9, 0];
};

function borderDist(x, z) {
  const w = WORLDS[dimKey],
    b = w && w.border;
  if (!b) return Infinity;
  const hx = b[2],
    hz = b[3] ?? b[2],
    shape = b[4] || 0,
    qx = wrapX(x - b[0]),
    qz = wrapZ(z - b[1]);
  const d =
    shape >= 3
      ? polyDist(borderPoly(b), qx, qz)[0]
      : shape === 0
        ? Math.min(hx - Math.abs(qx), hz - Math.abs(qz))
        : shape === 2
          ? (1 - Math.abs(qx) / hx - Math.abs(qz) / hz) / Math.hypot(1 / hx, 1 / hz)
          : (1 - Math.hypot(qx / hx, qz / hz)) * Math.min(hx, hz);
  return Math.abs(d);
}

function borderIn(b, x, z) {
  const hx = Math.max(b[2] - 1, 1),
    hz = Math.max((b[3] ?? b[2]) - 1, 1),
    shape = b[4] || 0,
    qx = wrapX(x - b[0]),
    qz = wrapZ(z - b[1]);
  if (!shape) return [b[0] + clamp(qx, -hx, hx), b[1] + clamp(qz, -hz, hz)];
  if (shape >= 3) {
    const [d, nx, nz] = polyDist(borderPoly(b), qx, qz);
    if (d >= 1) return [x, z];
    const l = Math.hypot(nx, nz) || 1;
    return [b[0] + nx * (1 - 1.5 / l), b[1] + nz * (1 - 1.5 / l)];
  }
  const k = shape === 1 ? Math.hypot(qx / hx, qz / hz) : Math.abs(qx) / hx + Math.abs(qz) / hz;
  return k <= 1 ? [x, z] : [b[0] + qx / k, b[1] + qz / k];
}
// the camera cant look past the border (travel and free flight are let off)
function borderClamp() {
  const w = WORLDS[dimKey],
    b = keepIn(w);
  if (!b || travel || fly) return;
  const x = xOf(cam.lon),
    z = zOf(cam.lat),
    [bx, bz] = borderIn(b, x, z);
  if (Math.abs(wrapX(bx - x)) < 1e-6 && Math.abs(wrapZ(bz - z)) < 1e-6) return;
  cam.lon = lonOf(bx);
  cam.lat = latOf(bz);
  dirty = true;
}

const LIGHTS_UNIT = 5;
const nightL = { x: null, z: null, w: null, n: 0, done: false, ver: 0, tex: null, key: '', texel: 1, asked: 0 };
// ---------- night lights ----------
async function loadLights() {
  try {
    nightL.asked = performance.now();
    const ow = WORLDS.overworld,
      at = ow && ow.free && dimKey === 'overworld' && F ? [Math.round(F.tx), Math.round(F.tz)] : null;
    if (at) {
      nightL.qx = at[0];
      nightL.qz = at[1];
    }
    const r = await fetch('api/lights' + (at ? '?x=' + at[0] + '&z=' + at[1] : ''));
    if (!r.ok) {
      nightL.done = true;
      return;
    }
    // 8 byte header, then 12 bytes per light (x, z, a byte with 7 bits of weight + a flag)
    const b = new DataView(await r.arrayBuffer());
    if (b.byteLength < 8 || b.getUint8(0) !== 1) return;
    const n = Math.min(b.getInt32(4, true), Math.floor((b.byteLength - 8) / 12)),
      x = new Int32Array(n),
      z = new Int32Array(n),
      w = new Uint8Array(n);
    const real = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = b.getInt32(8 + i * 12, true);
      z[i] = b.getInt32(12 + i * 12, true);
      const v = b.getUint8(16 + i * 12);
      w[i] = v & 0x7f;
      real[i] = v >> 7;
    }
    const done = b.getUint8(1) === 1;
    if (n !== nightL.n || done !== nightL.done || (n && (x[0] !== nightL.x[0] || z[n - 1] !== nightL.z[n - 1]))) {
      nightL.x = x;
      nightL.z = z;
      nightL.w = w;
      nightL.real = real;
      nightL.n = n;
      nightL.ver++;
      dirty = true;
    }
    nightL.done = done;
  } catch (e) {}
}

// how livable each biome is, 0 to 1. From the climate data if there is any, else from its name
function lightHabit(names, clim) {
  const hab = new Float32Array(256).fill(0.5),
    water = new Uint8Array(256);
  for (let i = 0; i < names.length && i < 256; i++) {
    const nm = names[i] || '',
      c = clim && clim[i];
    if (c) {
      const [t, d, fl] = c;
      if (fl & (1 | 2 | 16384)) {
        water[i] = fl & 16384 ? 0 : 1;
        hab[i] = 0;
        continue;
      }
      let k = Math.exp(-(((t - 0.75) / (t < 0.75 ? 0.45 : 1.6)) ** 2));
      k *= d < 0.15 ? 0.45 : d > 0.85 ? 0.6 : 1;
      if (fl & 8) k *= 0.3;
      if (fl & 16) k *= 0.75;
      if (fl & 32) k *= 0.35;
      if (fl & 64) k *= 0.5;
      if (fl & 128) k *= 0.5;
      if (fl & 256) k *= 0.45;
      if (fl & 512) k *= 0.5;
      if (fl & 1024) k *= 0.05;
      if (fl & 4096) k *= 0.8;
      if (fl & 8192) k *= 0.7;
      if (fl & 2048) k *= 1.25;
      if (fl & 4) k *= 1.2;
      hab[i] = clamp(k, 0.03, 1);
      continue;
    }
    if (/(^|[:_])ocean$|(^|[:_])river$|trench$|coral_reef$|seagrass_bed$|tide_pools$|(^|[:_])sea$|lagoon$/.test(nm)) {
      water[i] = 1;
      hab[i] = 0;
      continue;
    }
    hab[i] = /desert|badland|dune|mesa|wasteland|ashen|volcan/.test(nm)
      ? 0.15
      : /frozen|ice|snow|glacier|tundra|polar|cold_desert/.test(nm)
        ? 0.12
        : /peak|mountain|summit|alp|cliff|crag|highland|slope/.test(nm)
          ? 0.2
          : /jungle|rainforest|swamp|marsh|bog|mangrove|bayou|fen|dark_forest|deep_dark|mushroom/.test(nm)
            ? 0.3
            : /plain|meadow|savanna|prairie|steppe|field|beach|shore|coast/.test(nm) ||
                /cherry|orchard|grove|valley|lavender|vineyard|pasture/.test(nm)
              ? 1
              : 0.55;
  }
  return { hab, water };
}

// blur in one direction with a running sum. Wraps around the world (not in free worlds)
function blurL(src, dst, w, h, free, along, r) {
  const inv = 1 / (2 * r + 1);
  if (along)
    for (let b = 0; b < h; b++) {
      const o = b * w;
      let sum = 0;
      for (let k = -r; k <= r; k++) {
        let a = k;
        if (a < 0) {
          if (free) continue;
          a += w;
        } else if (a >= w) {
          if (free) continue;
          a -= w;
        }
        sum += src[o + a];
      }
      for (let a = 0; a < w; a++) {
        dst[o + a] = sum * inv;
        const out = a - r,
          inn = a + r + 1;
        if (out >= 0) sum -= src[o + out];
        else if (!free) sum -= src[o + out + w];
        if (inn < w) sum += src[o + inn];
        else if (!free) sum += src[o + inn - w];
      }
    }
  else {
    const sums = new Float64Array(w);
    for (let k = -r; k <= r; k++) {
      let a = k;
      if (a < 0) {
        if (free) continue;
        a += h;
      } else if (a >= h) {
        if (free) continue;
        a -= h;
      }
      const q = a * w;
      for (let c = 0; c < w; c++) sums[c] += src[q + c];
    }
    for (let a = 0; a < h; a++) {
      const o = a * w;
      for (let c = 0; c < w; c++) dst[o + c] = sums[c] * inv;
      let out = a - r,
        inn = a + r + 1;
      if (out < 0) out = free ? -1 : out + h;
      if (inn >= h) inn = free ? -1 : inn - h;
      if (out >= 0) {
        const q = out * w;
        for (let c = 0; c < w; c++) sums[c] -= src[q + c];
      }
      if (inn >= 0) {
        const q = inn * w;
        for (let c = 0; c < w; c++) sums[c] += src[q + c];
      }
    }
  }
}

/*
 * Builds the night lights texture. Red = the dots and roads, green = the soft
 * glow around towns. The real lights from the server are only a part of it,
 * the rest is made up from biomes, coast and noise so the planet looks lived in.
 */
function lightsTex() {
  if (!nightL.n) return null;
  const ow = WORLDS.overworld,
    ob = baseOf.overworld,
    free = !!(ow && ow.free),
    win = free ? ob && ob.win : null,
    W = ow.rx * 512,
    H = ow.rz * 512;
  if (free && !win) return null;
  if (!free && !(ob && ob.idx)) return null;
  // in a free world the biomes keep changing while the preview loads. Rebuild every 2 s at most
  if (free && nightL.tex && (ob.idsVer || 0) !== nightL.iv && performance.now() - (nightL.builtAt || 0) < 2000) {
    setTimeout(() => {
      dirty = true;
    }, 2100);
    return nightL.tex;
  }
  const key = nightL.ver + (free ? '|' + win.cx + ',' + win.cz + ',' + win.S + '|' + (ob.idsVer || 0) : '|' + ob.sig);
  if (key === nightL.key) return nightL.tex;
  const w = free ? PV_WIN : 2048,
    h = free ? PV_WIN : 1024,
    x0 = free ? win.cx - win.S / 2 : -W / 2,
    z0 = free ? win.cz - win.S / 2 : -H / 2,
    sx = w / (free ? win.S : W),
    sz = h / (free ? win.S : H);
  const texB = free ? win.S / w : W / w,
    wrapI = (v, n) => ((v % n) + n) % n,
    wrapD = (d, n) => d - Math.round(d / n) * n;
  const settled = new Float32Array(nightL.n),
    ob2 = !free && ob && ob.idx && ob.names ? ob : null,
    HB = lightHabit(ob.names || [], ob.clim);
  const ids = free ? win.ids : null,
    idAt = (qx, qz) =>
      free
        ? ids && qx >= 0 && qx < w && qz >= 0 && qz < h
          ? ids[qz * w + qx]
          : 255
        : ob2
          ? ob2.idx[
              wrapI(Math.floor(((qz + 0.5) * ob2.h) / h), ob2.h) * ob2.w +
                wrapI(Math.floor(((qx + 0.5) * ob2.w) / w), ob2.w)
            ]
          : 255;
  const land = new Float32Array(w * h),
    wet = new Float32Array(w * h);
  for (let qz = 0, o = 0; qz < h; qz++)
    for (let qx = 0; qx < w; qx++, o++) {
      const id = idAt(qx, qz),
        wt = id !== 255 && HB.water[id];
      land[o] = wt ? 0 : 1;
      wet[o] = wt ? 1 : 0;
    }
  // settled = how lit up a place is (three sizes of noise x how livable the biome is)
  {
    const hsh = (a, b, o) => {
      let h = (Math.imul(a, 374761393) + Math.imul(b, 668265263) + Math.imul(o, 1442695041)) | 0;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    };
    const layer = (x, z, nx, nz, lx, lz, o) => {
      const u = x / lx,
        v = z / lz,
        iu = Math.floor(u),
        iv = Math.floor(v),
        a = u - iu,
        b = v - iv,
        sa = a * a * (3 - 2 * a),
        sb = b * b * (3 - 2 * b);
      const at = (p, q) => hsh(nx ? wrapI(p, nx) : p, nz ? wrapI(q, nz) : q, o);
      return (
        (at(iu, iv) * (1 - sa) + at(iu + 1, iv) * sa) * (1 - sb) +
        (at(iu, iv + 1) * (1 - sa) + at(iu + 1, iv + 1) * sa) * sb
      );
    };
    let bx0 = Infinity,
      bx1 = -Infinity,
      bz0 = Infinity,
      bz1 = -Infinity;
    if (free)
      for (let i = 0; i < nightL.n; i++) {
        bx0 = Math.min(bx0, nightL.x[i]);
        bx1 = Math.max(bx1, nightL.x[i]);
        bz0 = Math.min(bz0, nightL.z[i]);
        bz1 = Math.max(bz1, nightL.z[i]);
      }
    const cw = 6,
      ch = Math.max(1, Math.round((6 * H) / W)),
      L0 = free ? clamp(Math.max(bx1 - bx0, bz1 - bz0, 1) / 3, 2500, 24000) : 24000,
      raw = new Float32Array(nightL.n),
      hbs = new Float32Array(nightL.n);
    const wetN = new Float32Array(w * h),
      tmpW = new Float32Array(w * h),
      rW = Math.max(1, Math.round(900 / texB));
    blurL(wet, tmpW, w, h, free, 1, rW);
    blurL(tmpW, wetN, w, h, free, 0, rW);
    for (let i = 0; i < nightL.n; i++) {
      const x = nightL.x[i] - (free ? 0 : -W / 2),
        z = nightL.z[i] - (free ? 0 : -H / 2);
      let n = 0;
      [
        [1, 0.55],
        [2, 0.3],
        [5, 0.15],
      ].forEach(([m, g], o) => {
        n +=
          g *
          (free ? layer(x, z, 0, 0, L0 / m, L0 / m, o) : layer(x, z, cw * m, ch * m, W / (cw * m), H / (ch * m), o));
      });
      const cx = Math.round((nightL.x[i] - x0) * sx - 0.5),
        cz = Math.round((nightL.z[i] - z0) * sz - 0.5);
      let hb = -1,
        known = false;
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++) {
          const id = idAt(free ? cx + k : wrapI(cx + k, w), free ? cz + j : wrapI(cz + j, h));
          if (id === 255) continue;
          known = true;
          if (!HB.water[id] && (j || k ? 0.8 : 1) * HB.hab[id] > hb) hb = (j || k ? 0.8 : 1) * HB.hab[id];
        }
      if (!known) hb = 0.5;
      else if (hb < 0) hb = 0;
      const o = (free ? cz : wrapI(cz, h)) * w + (free ? cx : wrapI(cx, w));
      // water within about 900 blocks gives a bonus. People like to live on the coast
      if (hb > 0 && o >= 0 && o < w * h && wetN[o] > 0.004) hb = Math.min(1, hb * 1.35);
      raw[i] = n;
      hbs[i] = hb;
    }
    const sr = Float32Array.from(raw).sort(),
      q = (p) => (sr.length ? sr[Math.min(sr.length - 1, Math.floor(p * sr.length))] : 0),
      n0 = q(0.1),
      n1 = Math.max(q(0.9), n0 + 1e-3);
    for (let i = 0; i < nightL.n; i++) settled[i] = hbs[i] * (0.32 + 0.68 * Math.pow(smooth(n0, n1, raw[i]), 1.3));
    if (free) {
      const bd0 = midOf('overworld');
      for (let i = 0; i < nightL.n; i++)
        settled[i] = Math.max(
          settled[i],
          0.6 * hbs[i] * (1 - smooth(6000, 20000, Math.hypot(nightL.x[i] - bd0[0], nightL.z[i] - bd0[1]))),
        );
    }
    if (nightL.real) for (let i = 0; i < nightL.n; i++) if (nightL.real[i]) settled[i] = Math.max(settled[i], 0.7);
  }
  // near = how busy it is within 1200 blocks of a light (lights sit in buckets, so its quick)
  const NR = 1200,
    cell = new Map(),
    ck = (x, z) => Math.floor(x / NR) + ',' + Math.floor(z / NR);
  for (let i = 0; i < nightL.n; i++) {
    const k = ck(nightL.x[i], nightL.z[i]);
    let l = cell.get(k);
    if (!l) cell.set(k, (l = []));
    l.push(i);
  }
  const near = new Float32Array(nightL.n),
    nb1 = new Int32Array(nightL.n).fill(-1),
    nb2 = new Int32Array(nightL.n).fill(-1);
  for (let i = 0; i < nightL.n; i++) {
    const x = nightL.x[i],
      z = nightL.z[i],
      gx = Math.floor(x / NR),
      gz = Math.floor(z / NR);
    let sum = 0,
      d1 = Infinity,
      d2 = Infinity;
    for (let a = -1; a <= 1; a++)
      for (let c = -1; c <= 1; c++) {
        const l = cell.get(gx + a + ',' + (gz + c));
        if (!l) continue;
        for (const j of l)
          if (j !== i) {
            const dx = free ? nightL.x[j] - x : wrapD(nightL.x[j] - x, W),
              dz = free ? nightL.z[j] - z : wrapD(nightL.z[j] - z, H),
              d = dx * dx + dz * dz;
            if (d >= NR * NR) continue;
            sum += nightL.w[j] * settled[j];
            if (d < d1) {
              d2 = d1;
              nb2[i] = nb1[i];
              d1 = d;
              nb1[i] = j;
            } else if (d < d2) {
              d2 = d;
              nb2[i] = j;
            }
          }
      }
    near[i] = sum;
  }
  const srt = Float32Array.from(near)
      .filter((v, i) => settled[i] > 0.05)
      .sort(),
    pct = (q) => (srt.length ? srt[Math.min(srt.length - 1, Math.floor(q * srt.length))] : 0);
  const lo = pct(0.2),
    hi = Math.max(pct(0.95), lo + 1);
  const K = [0.25, 0.5, 0.25],
    pts = new Float32Array(w * h),
    gsrc = new Float32Array(w * h),
    lit = new Float32Array(nightL.n);
  const flux = Math.min(1, 96 / texB);
  const put = (qx, qz, v) => {
    if (free) {
      if (qx < 0 || qx >= w || qz < 0 || qz >= h) return;
    } else {
      qx = wrapI(qx, w);
      qz = wrapI(qz, h);
    }
    pts[qz * w + qx] += v;
  };
  const tx = (i) => (nightL.x[i] - x0) * sx - 0.5,
    tz = (i) => (nightL.z[i] - z0) * sz - 0.5;
  // brightness of each light. The random part is cubed, most are dim and a few really shine
  for (let i = 0; i < nightL.n; i++) {
    const c = smooth(lo, hi, near[i]);
    let hq = Math.imul(nightL.x[i], 73856093) ^ Math.imul(nightL.z[i], 19349663);
    hq = Math.imul(hq ^ (hq >>> 13), 1274126177);
    hq = ((hq ^ (hq >>> 16)) >>> 0) / 4294967296;
    lit[i] = (nightL.w[i] > 1 ? 1 : 0.55) * settled[i] * (0.35 + 0.65 * c) * (0.3 + 1.9 * hq * hq * hq);
    const cx = Math.round(tx(i)),
      cz = Math.round(tz(i));
    if (free && (cx < -3 || cx >= w + 3 || cz < -3 || cz >= h + 3)) continue;
    const lf = lit[i] * flux;
    if (lit[i] > 0.5) {
      const K5 = [0.06, 0.24, 0.4, 0.24, 0.06];
      for (let j = -2; j <= 2; j++)
        for (let k = -2; k <= 2; k++) put(cx + k, cz + j, lf * 0.8 * K5[j + 2] * K5[k + 2] * 4);
    } else
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++) put(cx + k, cz + j, lf * 0.8 * K[j + 1] * K[k + 1] * 4);
    if ((cx >= 0 && cx < w && cz >= 0 && cz < h) || !free) gsrc[wrapI(cz, h) * w + wrapI(cx, w)] += lf * c;
  }
  // Outside the box where lights are known I just make some up. Same density and
  // brightness on average, only on livable land and only inside the border
  if (free && nightL.done && nightL.n > 20) {
    let bx0 = Infinity,
      bx1 = -Infinity,
      bz0 = Infinity,
      bz1 = -Infinity;
    for (let i = 0; i < nightL.n; i++) {
      bx0 = Math.min(bx0, nightL.x[i]);
      bx1 = Math.max(bx1, nightL.x[i]);
      bz0 = Math.min(bz0, nightL.z[i]);
      bz1 = Math.max(bz1, nightL.z[i]);
    }
    const bd = ow.border,
      hab = new Float32Array(w * h),
      inBox = (bx, bz) => bx >= bx0 && bx <= bx1 && bz >= bz0 && bz <= bz1;
    const inBorder = (bx, bz) => !bd || (Math.abs(bx - bd[0]) <= bd[2] && Math.abs(bz - bd[1]) <= (bd[3] || bd[2]));
    let eIn = 0,
      gIn = 0,
      hIn = 0,
      nIn = 0,
      outside = 0;
    for (let qz = 0, o = 0; qz < h; qz++)
      for (let qx = 0; qx < w; qx++, o++) {
        const id = idAt(qx, qz);
        hab[o] = id === 255 || HB.water[id] ? 0 : HB.hab[id];
        if (inBox(x0 + (qx + 0.5) / sx, z0 + (qz + 0.5) / sz)) {
          eIn += pts[o];
          gIn += gsrc[o];
          hIn += hab[o];
        } else outside++;
      }
    for (let i = 0; i < nightL.n; i++) if (lit[i] > 0.02 && inBox(nightL.x[i], nightL.z[i])) nIn++;
    if (outside > 0 && hIn > 1 && nIn > 20) {
      const dot = eIn / nIn,
        glowPer = gIn / hIn,
        cellB = texB * Math.sqrt(hIn / nIn);
      const hc = (a, b) => {
        let q = Math.imul(a, 73856093) ^ Math.imul(b, 19349663);
        q = Math.imul(q ^ (q >>> 13), 1274126177);
        return ((q ^ (q >>> 16)) >>> 0) / 4294967296;
      };
      if (cellB > texB) {
        const c0 = Math.floor(x0 / cellB),
          c1 = Math.floor((x0 + w / sx) / cellB),
          r0 = Math.floor(z0 / cellB),
          r1 = Math.floor((z0 + h / sz) / cellB);
        for (let r = r0; r <= r1; r++)
          for (let c = c0; c <= c1; c++) {
            const bx = (c + hc(c, r)) * cellB,
              bz = (r + hc(r + 7919, c - 104729)) * cellB;
            if (inBox(bx, bz) || !inBorder(bx, bz)) continue;
            const qx = Math.floor((bx - x0) * sx),
              qz = Math.floor((bz - z0) * sz);
            if (qx < 0 || qx >= w || qz < 0 || qz >= h) continue;
            const o = qz * w + qx;
            if (!hab[o] || hc(c * 31 + 5, r * 17 - 3) >= hab[o]) continue;
            pts[o] += (dot * (0.3 + 1.9 * Math.pow(hc(c - 11, r + 13), 3))) / 0.775;
            gsrc[o] += glowPer * hab[o];
          }
      } else {
        const hs = new Float32Array(w * h),
          tmpH = new Float32Array(w * h);
        blurL(hab, tmpH, w, h, free, 1, 2);
        blurL(tmpH, hs, w, h, free, 0, 2);
        const lsm = new Float32Array(w * h);
        blurL(land, tmpH, w, h, free, 1, 1);
        blurL(tmpH, lsm, w, h, free, 0, 1);
        for (let qz = 0, o = 0; qz < h; qz++)
          for (let qx = 0; qx < w; qx++, o++) {
            const bx = x0 + (qx + 0.5) / sx,
              bz = z0 + (qz + 0.5) / sz;
            const k = hs[o] * lsm[o];
            if (!(k > 0) || inBox(bx, bz) || !inBorder(bx, bz)) continue;
            pts[o] += dot * k * (texB / cellB) ** 2;
            gsrc[o] += glowPer * k;
          }
      }
    }
  }
  // roads = faint lines from every light to its two nearest neighbors. Land only
  const roads = new Float32Array(w * h);
  for (let i = 0; i < nightL.n; i++)
    for (const j of [nb1[i], nb2[i]]) {
      if (j < 0 || (j < i && (nb1[j] === i || nb2[j] === i))) continue;
      const v = 0.1 * flux * Math.sqrt(Math.min(lit[i], 1) * Math.min(lit[j], 1));
      if (v < 0.006) continue;
      const ax = tx(i),
        az = tz(i),
        dx = free ? (nightL.x[j] - nightL.x[i]) * sx : wrapD(nightL.x[j] - nightL.x[i], W) * sx,
        dz = free ? (nightL.z[j] - nightL.z[i]) * sz : wrapD(nightL.z[j] - nightL.z[i], H) * sz;
      const n = Math.ceil(Math.max(Math.abs(dx), Math.abs(dz)) * 1.5);
      if (n < 2) continue;
      for (let k = 1; k < n; k++) {
        let qx = Math.round(ax + (dx * k) / n),
          qz = Math.round(az + (dz * k) / n);
        if (free) {
          if (qx < 0 || qx >= w || qz < 0 || qz >= h) continue;
        } else {
          qx = wrapI(qx, w);
          qz = wrapI(qz, h);
        }
        const o = qz * w + qx;
        if (roads[o] < v && land[o] > 0) roads[o] = v;
      }
    }
  // same as blurL above, with w, h and free already known. FIXME its in here twice
  const blur = (src, dst, along, r) => {
    const inv = 1 / (2 * r + 1);
    if (along) {
      for (let b = 0; b < h; b++) {
        const o = b * w;
        let sum = 0;
        for (let k = -r; k <= r; k++) {
          let a = k;
          if (a < 0) {
            if (free) continue;
            a += w;
          } else if (a >= w) {
            if (free) continue;
            a -= w;
          }
          sum += src[o + a];
        }
        for (let a = 0; a < w; a++) {
          dst[o + a] = sum * inv;
          const out = a - r,
            inn = a + r + 1;
          if (out >= 0) sum -= src[o + out];
          else if (!free) sum -= src[o + out + w];
          if (inn < w) sum += src[o + inn];
          else if (!free) sum += src[o + inn - w];
        }
      }
    } else {
      const sums = new Float64Array(w);
      for (let k = -r; k <= r; k++) {
        let a = k;
        if (a < 0) {
          if (free) continue;
          a += h;
        } else if (a >= h) {
          if (free) continue;
          a -= h;
        }
        const q = a * w;
        for (let c = 0; c < w; c++) sums[c] += src[q + c];
      }
      for (let a = 0; a < h; a++) {
        const o = a * w;
        for (let c = 0; c < w; c++) dst[o + c] = sums[c] * inv;
        let out = a - r,
          inn = a + r + 1;
        if (out < 0) out = free ? -1 : out + h;
        if (inn >= h) inn = free ? -1 : inn - h;
        if (out >= 0) {
          const q = out * w;
          for (let c = 0; c < w; c++) sums[c] -= src[q + c];
        }
        if (inn >= 0) {
          const q = inn * w;
          for (let c = 0; c < w; c++) sums[c] += src[q + c];
        }
      }
    }
  };
  // glow = two blurs, about 200 and 700 blocks wide. 3 passes each, so its round and not square
  const tmp = new Float32Array(w * h),
    g1 = Float32Array.from(gsrc),
    g2 = Float32Array.from(gsrc),
    r1 = Math.max(1, Math.round(200 / texB)),
    r2 = Math.max(1, Math.round(700 / texB));
  for (let p = 0; p < 3; p++) {
    blur(g1, tmp, 1, r1);
    blur(tmp, g1, 0, r1);
    blur(g2, tmp, 1, r2);
    blur(tmp, g2, 0, r2);
  }
  {
    const ls = new Float32Array(w * h);
    blur(land, tmp, 1, 1);
    blur(tmp, ls, 0, 1);
    for (let i = 0; i < w * h; i++) {
      g1[i] *= ls[i];
      g2[i] *= ls[i];
    }
  }
  const px = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const glow = Math.min(0.5, g1[i] * 1.4 + g2[i] * 1.8);
    px[i * 4] = Math.min(255, Math.round((pts[i] + roads[i]) * 255));
    px[i * 4 + 1] = Math.min(255, Math.round(glow * 255));
    px[i * 4 + 2] = 0;
    px[i * 4 + 3] = 255;
  }
  if (nightL.tex) gl.deleteTexture(nightL.tex);
  // tex() binds on whatever unit is active, and the callers have the base map unit active right now.
  // Without this the new lights sat on that unit for one frame and the land was drawn from them
  gl.activeTexture(gl.TEXTURE0 + LIGHTS_UNIT);
  nightL.tex = tex(w, h, px, { linear: true, repeat: !free });
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  nightL.key = key;
  nightL.texel = 1 / sx;
  nightL.iv = free ? ob.idsVer || 0 : 0;
  nightL.builtAt = performance.now();
  dirty = true;
  return nightL.tex;
}

const baseWin = () => {
  const b = base,
    w = b && b.free && b.win;
  return w ? [(w.cx - w.S / 2 + W / 2) / W, (w.cz - w.S / 2 + H / 2) / H, W / w.S, H / w.S] : [0, 0, 1, 1];
};

// on phones and slow connections the other dimensions wait for the first tiles (12 s max)
const loadBases = () => {
  const ks = Object.keys(WORLDS).filter((k) => DIMS[k]);
  const rest = () => {
      for (const k of ks) if (k !== dimKey) loadBase(k);
    },
    t0 = performance.now();
  const later = () =>
    (!loading && [...tiles.values()].some((t) => t.state === 'ready')) || performance.now() - t0 > 12000
      ? rest()
      : setTimeout(later, 400);
  if (loadBases.done || !(PHONE || NET_SLOW)) {
    loadBase(dimKey);
    rest();
  } else {
    loadBase(dimKey);
    setTimeout(later, 800);
  }
  loadBases.done = true;
};
let base = null;
// Asks server for a tile, worker unpacks it
function request(L, tx, tz) {
  const k = key(L, tx, tz);
  if (tiles.has(k)) return;
  const t = { L, tx, tz, state: 'loading', used: performance.now() },
    gen = worldGen;
  tiles.set(k, t);
  loading++;
  fetchTile(API + `t/${L}/${tx}/${tz}`)
    .then((d) => {
      if (gen !== worldGen) return;
      t.names = d.names;
      t.biome = d.biome;
      t.hgt = d.hgt;
      t.S = d.S;
      t.A = d.A;
      t.B = d.B;
      t.state = 'parsed';
      uploads.push(t);
    })
    .catch((e) => {
      // console.warn('tile failed', L, tx, tz, e);
      t.state = 'error';
      t.retry = performance.now() + 20000;
    })
    .finally(() => {
      loading--;
      if (t.state === 'error') uiDirty = true;
      else dirty = true;
    });
}

// one worker downloads and unpacks tiles and voxel patches. If it dies, the page does it itself
let tileWorker = null;
const tileJobs = new Map();
let tileSeq = 0;
try {
  tileWorker = new Worker('tilework.js');
  tileWorker.onmessage = (e) => {
    const j = tileJobs.get(e.data.id);
    if (!j) return;
    tileJobs.delete(e.data.id);
    if (e.data.ok) j[0](e.data);
    else {
      const err = new Error('Download failed with ' + e.data.status);
      err.status = e.data.status;
      j[1](err);
    }
  };
  tileWorker.onerror = () => {
    for (const j of tileJobs.values()) j[1](new Error('Tile worker crashed'));
    tileJobs.clear();
    tileWorker = null;
  };
} catch (e) {
  tileWorker = null;
}
function fetchVox(url) {
  if (tileWorker)
    return new Promise((res, rej) => {
      const id = ++tileSeq;
      tileJobs.set(id, [res, rej]);
      tileWorker.postMessage({ id, vox: new URL(url, location.href).href, max: QUAD_MAX });
    });
  return fetch(url)
    .then((r) => {
      if (!r.ok) {
        const e = new Error(r.status);
        e.status = r.status;
        throw e;
      }
      return r.arrayBuffer();
    })
    .then((buf) => window.VoxCode.unpack(new Uint8Array(buf), QUAD_MAX));
}
function fetchTile(url) {
  if (tileWorker)
    return new Promise((res, rej) => {
      const id = ++tileSeq;
      tileJobs.set(id, [res, rej]);
      tileWorker.postMessage({ id, url: new URL(url, location.href).href });
    });
  return fetch(url)
    .then((r) => {
      if (!r.ok) throw new Error(r.status);
      return r.arrayBuffer();
    })
    .then((buf) => window.TileCode.forPage(new Uint8Array(buf)));
}
const uploads = [];
// Max 2 tiles go to the GPU per frame
function upload() {
  for (let n = 0; n < 2 && uploads.length; n++) {
    const t = uploads.shift();
    t.texA = tex(TILE, TILE, t.A, { mip: true });
    t.texB = tex(TILE, TILE, t.B);
    t.texS = tex(64, 64, t.S);
    t.A = t.B = t.S = null;
    t.state = 'ready';
    // an upload makes the frame long. hitchAt tells the FPS meters not to count it
    hitchAt = performance.now();
    dirty = true;
  }
}
// Drops tiles nobody looked at for the longest time
function evict() {
  if (tiles.size < KEEP + 20) return;
  const now = performance.now();
  // the coarsest level always stays (unless its big). So does anything used in the last 2 s
  const old = [...tiles.values()]
    .filter((t) => t.state === 'ready' && (t.L < MAXL || bigTop) && now - (t.used || 0) > 2000)
    .sort((a, b) => a.used - b.used);
  for (const t of old.slice(0, tiles.size - KEEP)) {
    gl.deleteTexture(t.texA);
    gl.deleteTexture(t.texB);
    gl.deleteTexture(t.texS);
    tiles.delete(key(t.L, t.tx, t.tz));
  }
}

// Tile itself or the nearest coarser one thats loaded
function source(L, tx, tz) {
  for (let l = L, x = tx, z = tz; l <= MAXL; l++, x >>= 1, z >>= 1) {
    const t = tiles.get(key(l, x, z));
    if (t && t.state === 'ready') {
      const s = 1 / (1 << (l - L));
      t.used = performance.now();
      return { t, ox: (tx - (x << (l - L))) * s, oz: (tz - (z << (l - L))) * s, s, l };
    }
  }
  return null;
}

// height and biome at a block, from the finest loaded tile (stored heights are y + 64)
function terrainAt(x, z) {
  const gx = wrapX(x) + W / 2,
    gz = wrapZ(z) + H / 2;
  for (let L = 0; L <= MAXL; L++) {
    const size = TILE << L,
      tx = Math.floor(gx / size),
      tz = Math.floor(gz / size),
      t = tiles.get(key(L, tx, tz));
    if (!t || t.state !== 'ready') continue;
    const i = Math.floor((gz - tz * size) / (1 << L)) * TILE + Math.floor((gx - tx * size) / (1 << L)),
      h = t.hgt[i];
    if (h === 0xffff) return null;
    return { y: h - 64, biome: t.names[t.biome[i]], level: L };
  }
  return null;
}
function baseBiome(x, z) {
  if (!base) return null;
  if (base.free) {
    const p = base.win ? base.win.p : 0;
    for (let lv = p; lv <= p + 2; lv++) {
      const st = 16 << lv,
        T = PV_SIDE * st,
        px = Math.floor(x / T),
        pz = Math.floor(z / T),
        t = base.tiles.get(lv + '/' + px + '/' + pz);
      if (t && t.state === 'ready')
        return base.names[t.data[Math.floor((z - pz * T) / st) * PV_SIDE + Math.floor((x - px * T) / st)]] || null;
    }
    return null;
  }
  const i =
    clamp(Math.floor(((z + H / 2) / H) * base.h), 0, base.h - 1) * base.w +
    clamp(Math.floor(((wrapX(x) + W / 2) / W) * base.w), 0, base.w - 1);
  return base.names[base.idx[i]] || null;
}

/*
 * Voxel patches. 64 blocks wide on level 0, twice that per level, and they
 * only show up below 2400 blocks.
 * Budget is 4.5 million quads and 480 MB of buffers (160 MB on phones).
 */
const PATCH = 64,
  VOX_ALT = 2400,
  VOX_TOP = 3,
  COV = 128;
const VOX_K = 2.3,
  QUAD_MAX_BUDGET = 4500000,
  VOX_BYTES = (PHONE ? 160 : 480) * 1e6;
const vox = new Map(),
  splitMemo = new Set();
let voxLoading = 0,
  voxOn = true,
  voxBytes = 0;
const VOX_PAR = 5;

let QUAD_BUDGET = QUAD_MAX_BUDGET,
  frameEma = 16,
  budgetAt = 0,
  redrew = false,
  refreshMs = 16.7,
  hitchAt = 0;
// Fewer voxel quads if frames take too long
function adaptBudget(dtMs, now) {
  const top = QUAD_MAX_BUDGET * (potato ? 0.5 : 1);
  if (QUAD_BUDGET > top) {
    QUAD_BUDGET = Math.round(top);
    dirty = true;
  }
  if (dtMs <= 0 || dtMs > 200 || hitchAt > now - dtMs) return;
  frameEma += (dtMs - frameEma) * 0.08;
  // every 1.5 s. Slow frames (1.8x the screen refresh) cost 20% of the quads, fast ones give 15% back
  if (now - budgetAt < 1500) return;
  budgetAt = now;
  if (idleGaps.length >= 8) refreshMs = clamp([...idleGaps].sort((a, b) => a - b)[idleGaps.length >> 1], 4, 50);
  if (frameEma > Math.max(28, refreshMs * 1.8) && QUAD_BUDGET > QUAD_MAX_BUDGET / 3) {
    QUAD_BUDGET = Math.round(QUAD_BUDGET * 0.8);
    dirty = true;
  } else if (frameEma < Math.max(14, refreshMs * 1.2) && QUAD_BUDGET < top) {
    QUAD_BUDGET = Math.min(top, Math.round(QUAD_BUDGET * 1.15));
    dirty = true;
  }
}

// the last 32 normal frame gaps. Their median is my guess of the refresh rate, browsers wont tell
const idleGaps = [];
let idleGapI = 0;
function measureRefresh(dtMs, now) {
  if (dtMs > 3 && dtMs < 60 && !(hitchAt > now - dtMs)) {
    idleGaps[idleGapI] = dtMs;
    idleGapI = (idleGapI + 1) % 32;
  }
}
const BUSH_D = 176,
  BUSH_ALT = 420;
// block textures sit in array textures, one layer each. This one is for 16 px, layer 0 is white
const LAYERS = Math.min(2048, gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS));
const texArr = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D_ARRAY, texArr);
gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 5, gl.RGBA8, 16, 16, LAYERS);
gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 16, 16, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(1024).fill(255));

// 64 and 128 px textures have their own arrays. Texture number = tier * 2048 + layer
const TIERS = [
  { size: 16, layers: LAYERS, tex: texArr, next: 1 },
  { size: 64, layers: 512, next: 0 },
  { size: 128, layers: 256, next: 0 },
];
for (const T of TIERS.slice(1)) {
  T.layers = Math.min(T.layers, LAYERS);
  T.tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, T.tex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, Math.log2(T.size) + 1, gl.RGBA8, T.size, T.size, T.layers);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
}
// texsizes = one byte per texture id, says which tier it goes in
let assetsV = '';
const loadSizes = () =>
  fetch('texsizes')
    .then((r) => {
      assetsV = r.headers.get('X-Assets') || '';
      return r.ok ? r.arrayBuffer() : new ArrayBuffer(0);
    })
    .then((b) => new Uint8Array(b))
    .catch(() => new Uint8Array(0));
let texSizes = loadSizes();
const layerOf = new Map();

// transparent pixels get the average color, otherwise the mipmaps grow dark edges
function bleed(t) {
  let r = 0,
    g = 0,
    b = 0,
    n = 0;
  const N = t.length;
  for (let i = 0; i < N; i += 4)
    if (t[i + 3] > 127) {
      r += t[i];
      g += t[i + 1];
      b += t[i + 2];
      n++;
    }
  if (!n || n === N / 4) return;
  r = Math.round(r / n);
  g = Math.round(g / n);
  b = Math.round(b / n);
  for (let i = 0; i < N; i += 4)
    if (t[i + 3] < 16) {
      t[i] = r;
      t[i + 1] = g;
      t[i + 2] = b;
    }
}

const texPending = new Map(),
  freeLayers = [[], [], []],
  mipDirty = new Set(),
  texShort = new Map();
let sizesAgain = false;
// gives each texture a layer and loads it. Numbers come from the server, strings are made here
async function needTextures(ids) {
  const sizes = await texSizes,
    wait = new Set(),
    miss = [],
    made = [];
  for (const id of ids) {
    const pr = texPending.get(id);
    if (pr) {
      wait.add(pr);
      continue;
    }
    if (layerOf.has(id)) continue;
    const own = typeof id === 'string';
    const ti = own ? 1 : sizes[id] || 0,
      T = TIERS[ti],
      fl = freeLayers[ti].pop(),
      l = fl !== undefined ? fl : T.next < T.layers ? T.next++ : -1;
    // no layer left? then its layer 0, the white one
    layerOf.set(id, l < 0 ? 0 : ti * 2048 + l);
    if (l >= 0) (own ? made : miss).push(id);
  }
  for (const id of made) {
    const pr = loadDyn(id, sizes);
    texPending.set(id, pr);
    wait.add(pr);
  }
  let chain = Promise.resolve();
  for (let i = 0; i < miss.length; i += 120) {
    const part = miss.slice(i, i + 120),
      pr = chain.then(() => loadTex(part, sizes));
    chain = pr.catch(() => {});
    for (const id of part) texPending.set(id, pr);
    wait.add(pr);
  }
  await Promise.all(wait);
}

// the 16 dye colors in mc order, white first and black last
const DYE_RGB = [
  [249, 255, 254],
  [249, 128, 29],
  [199, 78, 189],
  [58, 179, 218],
  [254, 216, 61],
  [128, 199, 31],
  [243, 139, 170],
  [71, 79, 82],
  [157, 157, 151],
  [22, 156, 156],
  [137, 50, 184],
  [60, 68, 170],
  [131, 84, 50],
  [94, 124, 22],
  [176, 46, 38],
  [29, 29, 33],
];
// pixels of a texture made in the browser, 64x64. Key s... = player skin, b... = banner
async function dynPixels(key, sizes) {
  const N = 64,
    out = new Uint8Array(N * N * 4);
  const packTex = async (ids) => {
    const r = await fetch('tx/' + ids.join(',') + '?a=' + assetsV);
    if (!r.ok) throw new Error('Texture failed with ' + r.status);
    const buf = new Uint8Array(await r.arrayBuffer());
    let o = 0;
    return ids.map((id) => {
      const sz = TIERS[sizes[id] || 0].size,
        px = buf.subarray(o, o + sz * sz * 4);
      o += sz * sz * 4;
      if (px.length < sz * sz * 4) throw new Error('Texture is too short');
      if (sz === N) return px;
      const b = new Uint8Array(N * N * 4);
      for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++) {
          const a = (Math.floor((y * sz) / N) * sz + Math.floor((x * sz) / N)) * 4,
            c = (y * N + x) * 4;
          b[c] = px[a];
          b[c + 1] = px[a + 1];
          b[c + 2] = px[a + 2];
          b[c + 3] = px[a + 3];
        }
      return b;
    });
  };
  if (key[0] === 's') {
    const [hash, fb] = key.slice(1).split('.');
    try {
      if (!/^[0-9a-f]{16,80}$/.test(hash)) throw new Error('Bad skin name');
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('Skin failed to load'));
        i.src = 'skin/' + hash;
      });
      if (img.width !== 64 || (img.height !== 64 && img.height !== 32)) throw new Error('Bad skin size');
      const c = document.createElement('canvas');
      c.width = c.height = N;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.imageSmoothingEnabled = false;
      g.drawImage(img, 0, 0);
      out.set(g.getImageData(0, 0, N, N).data);
      return out;
    } catch (e) {
      // skin didnt load -> use the texture whose id is behind the dot
      if (/^[0-9]+$/.test(fb || '')) return (await packTex([+fb]))[0].slice();
      throw e;
    }
  }
  if (key[0] === 'b') {
    const layers = key
      .slice(1)
      .split(':')
      .map((t) => t.split('.').map(Number));
    if (!layers.length || layers.length > 24 || layers.some((l) => !(l[0] >= 0))) throw new Error('Bad banner key');
    const px = await packTex(layers.map((l) => l[0]));
    // first layer is the cloth, every pattern after it gets blended on top in its dye color
    layers.forEach(([, dye], i) => {
      const p = px[i],
        c = DYE_RGB[dye] || [255, 255, 255];
      for (let o = 0; o < out.length; o += 4) {
        if (!i) {
          out[o] = (p[o] * c[0]) / 255;
          out[o + 1] = (p[o + 1] * c[1]) / 255;
          out[o + 2] = (p[o + 2] * c[2]) / 255;
          out[o + 3] = p[o + 3];
          continue;
        }
        const a = p[o + 3] / 255;
        if (!a) continue;
        out[o] += ((p[o] * c[0]) / 255 - out[o]) * a;
        out[o + 1] += ((p[o + 1] * c[1]) / 255 - out[o + 1]) * a;
        out[o + 2] += ((p[o + 2] * c[2]) / 255 - out[o + 2]) * a;
      }
    });
    return out;
  }
  throw new Error('Bad texture key');
}
async function loadDyn(id, sizes) {
  try {
    const px = await dynPixels(id.slice(1), sizes),
      T = TIERS[1],
      l = layerOf.get(id);
    bleed(px);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, T.tex);
    mipDirty.add(T);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, l % 2048, T.size, T.size, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  } catch (e) {
    const l = layerOf.get(id);
    if (l) freeLayers[l >> 11].push(l & 2047);
    layerOf.set(id, 0);
  } finally {
    texPending.delete(id);
  }
}
function texGiveBack(list) {
  for (const id of list) {
    const l = layerOf.get(id);
    if (l) freeLayers[l >> 11].push(l & 2047);
    layerOf.delete(id);
  }
}
// one request for a pack of textures. The pixels come glued together in the order asked
async function loadTex(part, sizes) {
  let done = 0;
  try {
    const r = await fetch('tx/' + part.join(',') + '?a=' + assetsV);
    if (!r.ok) throw new Error('Texture failed with ' + r.status);
    let buf = new Uint8Array(await r.arrayBuffer());
    let o = 0;
    for (const id of part) {
      const T = TIERS[sizes[id] || 0],
        n = T.size * T.size * 4,
        px = buf.subarray(o, o + n),
        l = layerOf.get(id);
      o += n;
      if (px.length < n) break;
      bleed(px);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, T.tex);
      mipDirty.add(T);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, l % 2048, T.size, T.size, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      done++;
    }
    // length doesnt add up, so my list of sizes must be stale. Get it again (only once)
    if (o !== buf.length && !sizesAgain) {
      sizesAgain = true;
      const was = texSizes;
      texSizes = loadSizes().then((s) => (s.length ? s : was));
    }
    if (done < part.length) {
      const rest = part.slice(done);
      texGiveBack(rest);
      if (rest.some((id) => (texShort.get(id) || 0) < 2)) {
        for (const id of rest) texShort.set(id, (texShort.get(id) || 0) + 1);
        throw new Error('Texture is too short');
      }
    }
  } catch (e) {
    texGiveBack(part.slice(done));
    throw e;
  } finally {
    for (const id of part) texPending.delete(id);
  }
}

function flushMips() {
  if (!mipDirty.size) return;
  gl.activeTexture(gl.TEXTURE0);
  for (const T of mipDirty) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, T.tex);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  }
  mipDirty.clear();
}

// all patches share one index buffer, every quad is the same two triangles anyway
const quadIndex = gl.createBuffer(),
  QUAD_MAX = 1500000;
let quadCap = 0;
function quadRoom(nq) {
  if (nq <= quadCap) return;
  quadCap = Math.min(QUAD_MAX, Math.max(nq, 120000, Math.ceil(quadCap * 1.5)));
  const ix = new Uint32Array(quadCap * 6);
  for (let q = 0, o = 0, v = 0; q < quadCap; q++, o += 6, v += 4) {
    ix[o] = v;
    ix[o + 1] = v + 1;
    ix[o + 2] = v + 2;
    ix[o + 3] = v;
    ix[o + 4] = v + 2;
    ix[o + 5] = v + 3;
  }
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIndex);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW);
}
quadRoom(120000);
gl.bindVertexArray(null);
// little endian machine? then vertex data can be patched as plain uint16, way faster
const LITTLE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const vkey = (L, px, pz) => L + ',' + px + ',' + pz;
// Asks for a voxel patch, backs off after fails
function requestVox(L, px, pz, wasNone, fails = 0) {
  const p = {
    L,
    px,
    pz,
    s: 1 << L,
    state: wasNone ? 'none' : 'loading',
    busy: true,
    used: performance.now(),
    bytes: 0,
    fails,
    asked: performance.now(),
  };
  vox.set(vkey(L, px, pz), p);
  voxLoading++;
  if (wasNone) voxQuiet++;
  const gen = worldGen;
  fetchVox(API + `v/${L}/${px}/${pz}`)
    .then(async (d) => {
      if (gen !== worldGen) return;
      const { nq, nSolid, nBush, body } = d,
        ids = Array.from(d.ids),
        bv = new DataView(body.buffer);
      // ids from 0xff00 up are textures made in the browser (skins, banners). d.dyn has their keys
      for (let i = 0; i < ids.length; i++)
        if (ids[i] >= 0xff00) ids[i] = 'd' + ((d.dyn && d.dyn[ids[i] - 0xff00]) || '');
      quadRoom(nq);
      await needTextures(ids);
      if (gen !== worldGen) return;
      if (d.flow) p.flow = true;
      // The patch numbers its textures 0, 1, 2... so those get swapped for my layer numbers,
      // right in the vertex data
      let yMax = 0;
      const lut = new Uint16Array(ids.length);
      for (let i = 0; i < ids.length; i++) lut[i] = layerOf.get(ids[i]) || 0;
      if (LITTLE && !(body.byteOffset & 1)) {
        const w = new Uint16Array(body.buffer, body.byteOffset, body.length >> 1);
        for (let o = 4; o < w.length; o += 8) {
          const t = w[o];
          w[o] = t < lut.length ? lut[t] : 0;
          const y = w[o - 3];
          if (y > yMax) yMax = y;
        }
      } else
        for (let o = 8; o < body.length; o += 16) {
          const t = bv.getUint16(o, true);
          bv.setUint16(o, t < lut.length ? lut[t] : 0, true);
          const y = bv.getUint16(o - 6, true);
          if (y > yMax) yMax = y;
        }
      hitchAt = performance.now();
      p.vao = gl.createVertexArray();
      gl.bindVertexArray(p.vao);
      p.vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, p.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, body, gl.STATIC_DRAW);
      // Vertex layout, 16 bytes. Position (3 x uint16, y at byte 2), uv, texture (byte 8),
      // tint, flags, facing, light (block in 4 bits, sky in 4)
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, false, 16, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.UNSIGNED_BYTE, false, 16, 6);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.UNSIGNED_SHORT, false, 16, 8);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 3, gl.UNSIGNED_BYTE, true, 16, 10);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribPointer(4, 1, gl.UNSIGNED_BYTE, false, 16, 13);
      gl.enableVertexAttribArray(5);
      gl.vertexAttribPointer(5, 1, gl.UNSIGNED_BYTE, false, 16, 14);
      gl.enableVertexAttribArray(6);
      gl.vertexAttribPointer(6, 1, gl.UNSIGNED_BYTE, false, 16, 15);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIndex);
      gl.bindVertexArray(null);
      p.y0 = d.y0;
      // positions are 1/128 of a block on level 0, 1/16 on the coarser levels
      p.y1 = d.y0 + yMax / (L ? 16 : 128);
      p.nq = nq;
      p.nSolid = nSolid;
      p.nBush = nBush;
      p.bytes = body.length;
      voxBytes += p.bytes;
      p.state = 'ready';
    })
    .catch((e) => {
      // console.log('vox ' + [L, px, pz], e && e.status);
      // 404 = nothing there, wait 20 s. Other errors 3 s. Doubles every time, 5 min max
      const gone = !!e && e.status === 404;
      p.state = 'none';
      p.fails = fails + 1;
      p.iv = indexV;
      p.retry = performance.now() + Math.min(300000, (gone ? 20000 : 3000) * 2 ** Math.min(fails, 6));
    })
    .finally(() => {
      p.busy = false;
      voxLoading--;
      if (wasNone) voxQuiet--;
      if (!wasNone || p.state !== 'none') dirty = true;
      else uiDirty = true;
    });
}
let drewAt = 0;
let voxQuiet = 0;
let flowShown = false,
  flowAt = 0;
let voxDraw = [],
  covTex = tex(COV, COV, new Uint8Array(COV * COV * 4)),
  covKey = '',
  covOrigin = [0, 0];
// Voxel patches around the camera to draw this frame
function selectVox() {
  voxDraw = [];
  const on = voxOn && F.alt < VOX_ALT * SCG && F.flat >= 1,
    now = performance.now();
  const pcx = Math.floor(F.tx / PATCH),
    pcz = Math.floor(F.tz / PATCH);
  if (on) {
    const up = dot(F.back, F.U) * cam.dist + cam.groundY,
      eyeX = F.tx + dot(F.back, F.E) * cam.dist,
      eyeZ = F.tz - dot(F.back, F.N) * cam.dist;
    const tanX = TANY * F.aspect,
      kx = Math.hypot(1, tanX),
      ky = Math.hypot(1, TANY),
      far = Math.min(5200, F.alt * 6 + 1400);
    const get = (L, px, pz) => vox.get(vkey(L, px, pz));
    const wrapI = (i, n) => ((((i + n / 2) % n) + n) % n) - n / 2;
    const leaves = [];
    // walks down from the coarsest patches, close ones split into 4. Whats left ends up in leaves
    const visit = (L, px, pz) => {
      const size = PATCH << L;
      px = wrapI(px, W / size);
      pz = wrapI(pz, H / size);
      const cx = (px + 0.5) * size,
        cz = (pz + 0.5) * size,
        dx = wrapX(cx - eyeX),
        dz = wrapZ(cz - eyeZ),
        d = Math.hypot(dx, dz, up - cam.groundY);
      if (Math.hypot(dx, dz) - size * 0.71 > far) return;
      if (!hasData(0, Math.floor((wrapX(cx) + W / 2) / TILE), Math.floor((wrapZ(cz) + H / 2) / TILE))) return;
      const c = toViewBlock(cx, cam.groundY, cz),
        r = size * 0.75 + 90;
      if (c[2] > r || (Math.abs(c[0]) + c[2] * tanX) / kx > r || (Math.abs(c[1]) + c[2] * TANY) / ky > r) return;
      const k = vkey(L, px, pz),
        p = vox.get(k),
        was = splitMemo.has(k);
      if (
        p &&
        p.state === 'none' &&
        !p.busy &&
        (now > p.retry || (p.iv !== indexV && now - p.asked > 120000)) &&
        voxLoading < VOX_PAR
      )
        requestVox(L, px, pz, true, p.iv !== indexV ? 0 : p.fails);
      // a patch that split stays split until its 1.2x further away, or the edge flickers like mad
      const split = L > 0 && (d < size * VOX_K * (was ? 1.2 : 1) || (p && p.state === 'none'));
      if (split !== was) {
        if (split) splitMemo.add(k);
        else splitMemo.delete(k);
      }
      if (split) {
        for (let q = 0; q < 4; q++) visit(L - 1, px * 2 + (q & 1), pz * 2 + (q >> 1));
        return;
      }
      leaves.push([L, px, pz, d, p]);
    };
    const top = PATCH << VOX_TOP,
      reach = Math.ceil(Math.min(far + 600, 5200) / top),
      tcx = Math.floor(eyeX / top),
      tcz = Math.floor(eyeZ / top);
    for (let j = -reach; j <= reach; j++) for (let i = -reach; i <= reach; i++) visit(VOX_TOP, tcx + i, tcz + j);
    if (splitMemo.size > 20000) splitMemo.clear();
    // quads are added up from the nearest leaf out. Near the budget, level 0 leaves become level 1
    {
      leaves.sort((a, b) => a[3] - b[3]);
      const avg = [0, 0, 0, 0],
        cnt = [0, 0, 0, 0],
        DEF = [150000, 50000, 25000, 15000];
      for (const p of vox.values())
        if (p.state === 'ready') {
          avg[p.L] += p.nq;
          cnt[p.L]++;
        }
      const est = (L, p) => (p && p.state === 'ready' ? p.nq : cnt[L] ? avg[L] / cnt[L] : DEF[L]);
      let sum = 0;
      // The nether and the end are hollow, the flat map cant stand in there for a patch that does not
      // fit the budget. From above a dense nether had black holes at the edge of the view. So room for
      // the coarse patches is set aside first. Not while flying, there the close ones matter more
      const hollow = DIMS[dimKey].n !== 0 && !fly;
      if (hollow) {
        const coarse = new Set();
        for (const [L, px, pz, , p] of leaves) {
          // nothing there costs nothing. Far land gets a quarter at most, or too little detail is left up close
          if ((p && p.state === 'none') || (L && sum > QUAD_BUDGET / 4)) continue;
          const k = L ? vkey(L, px, pz) : vkey(1, Math.floor(px / 2), Math.floor(pz / 2));
          if (coarse.has(k)) continue;
          coarse.add(k);
          sum += L ? est(L, p) : est(1, vox.get(k));
        }
      }
      const parents = new Set(),
        kept = [];
      for (const lf of leaves) {
        const [L, px, pz, d, p] = lf,
          ready = !!p && p.state === 'ready';
        if (L === 0 && (hollow || !ready) && sum + est(0, p) > QUAD_BUDGET * (ready ? 1 : 0.9)) {
          const ax = Math.floor(px / 2),
            az = Math.floor(pz / 2),
            k = vkey(1, ax, az);
          if (!parents.has(k)) {
            parents.add(k);
            kept.push([1, ax, az, d, get(1, ax, az)]);
            if (!hollow) sum += est(1, get(1, ax, az));
          }
          continue;
        }
        if (L === 0 || !hollow) sum += est(L, p);
        kept.push(lf);
      }
      leaves.length = 0;
      leaves.push(...kept);
    }
    const draw = new Set(),
      show = (p, d) => {
        p.used = now;
        if (!draw.has(p)) {
          p.d = d;
          draw.add(p);
        } else if (d < p.d) p.d = d;
      };
    const finer = (L, px, pz, d, depth) => {
      for (let q = 0; q < 4; q++) {
        const a = px * 2 + (q & 1),
          b = pz * 2 + (q >> 1),
          k = get(L - 1, a, b);
        if (k && k.state === 'ready') show(k, d);
        else if (L > 1 && depth < 2) finer(L - 1, a, b, d, depth + 1);
      }
    };
    const ask = [];
    // a missing leaf gets requested. Meanwhile a loaded parent (or its children) fills the hole
    for (const [L, px, pz, d, p] of leaves) {
      if (p && p.state === 'ready') {
        show(p, d);
        continue;
      }
      if (!p) {
        const size = PATCH << L,
          ax = Math.max(0, Math.abs(wrapX((px + 0.5) * size - F.tx)) - size / 2),
          az = Math.max(0, Math.abs(wrapZ((pz + 0.5) * size - F.tz)) - size / 2);
        ask.push([Math.hypot(ax, az) + d * 0.001, L, px, pz]);
      }
      for (let l = L + 1, ax = px, az = pz; l <= VOX_TOP; l++) {
        ax = Math.floor(ax / 2);
        az = Math.floor(az / 2);
        const a = get(l, ax, az);
        if (a && a.state === 'ready') {
          show(a, d);
          break;
        }
      }
      if (L > 0) finer(L, px, pz, d, 0);
    }
    voxDraw = [...draw].sort((a, b) => a.d - b.d);
    let q = 0,
      n = 0;
    while (n < voxDraw.length && (q += voxDraw[n].nq) < QUAD_BUDGET) n++;
    voxDraw.length = n;
    ask.sort((a, b) => a[0] - b[0]);
    for (const [, L, px, pz] of ask) {
      if (voxLoading >= VOX_PAR) break;
      requestVox(L, px, pz);
    }
  }
  // over the memory limit -> patches not used for the longest time go, until its down to 80%
  if (voxBytes > VOX_BYTES)
    for (const [k, p] of [...vox].filter(([, p]) => p.state === 'ready').sort((a, b) => a[1].used - b[1].used)) {
      if (voxBytes < VOX_BYTES * 0.8 || p.used === now) break;
      gl.deleteVertexArray(p.vao);
      gl.deleteBuffer(p.vbo);
      voxBytes -= p.bytes;
      vox.delete(k);
    }
  // coverage map, one texel per 64 blocks. Red = voxels are drawn there, green = their level + 1
  covOrigin = [(pcx - COV / 2) * PATCH, (pcz - COV / 2) * PATCH];
  const key =
    voxDraw
      .map((p) => vkey(p.L, p.px, p.pz))
      .sort()
      .join(';') +
    '@' +
    pcx +
    ',' +
    pcz;
  if (key !== covKey) {
    covKey = key;
    const px = new Uint8Array(COV * COV * 4);
    for (const p of voxDraw)
      for (let b = 0; b < p.s; b++)
        for (let a = 0; a < p.s; a++) {
          const wr = (v, n) => ((((v + n / 2) % n) + n) % n) - n / 2;
          const i = wr(p.px * p.s + a - pcx, W / PATCH) + COV / 2,
            j = wr(p.pz * p.s + b - pcz, H / PATCH) + COV / 2;
          if (i >= 0 && j >= 0 && i < COV && j < COV) {
            const o = (j * COV + i) * 4;
            px[o] = 255;
            if (!px[o + 1] || px[o + 1] > p.L + 1) px[o + 1] = p.L + 1;
          }
        }
    gl.bindTexture(gl.TEXTURE_2D, covTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, COV, COV, gl.RGBA, gl.UNSIGNED_BYTE, px);
  }
}

/*
 * Two shadow maps of 2048 px. A wide one for the whole view and a sharp one
 * for the 48 blocks around the camera.
 * SH_HY = how many blocks up and down from the ground fit into them.
 */
const SH_SIZE = 2048,
  SH2_SIZE = 2048,
  SH2_R = 48;
const SH_HY = 640;
// depth texture with compare mode on, the shader gets soft edges for free that way
function shTex(size) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, size, size);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  return tex;
}
function shMap() {
  return { tex: shTex(1), fbo: null, k: NaN, L: [1, 1, 0, 0], texel: 0 };
}

// Each one keeps two maps, for two sun angles next to each other, and the shader blends
// them. So the sun can move smoothly without a new shadow map every frame
const shReach = (size) => {
  const m = [shMap(), shMap()];
  return {
    m,
    size,
    ok: null,
    base: '',
    on: 0,
    k: 0,
    c: [0, 0],
    y: SEA,
    iz: 0,
    texel: 0,
    hu: 0,
    Rz: 0,
    D: 0,
    n: 0,
    A: m[0],
    B: m[0],
    w: 0,
  };
};
const shadow = shReach(SH_SIZE),
  shadow2 = shReach(SH2_SIZE);

function shReady(S) {
  if (S.ok !== null) return S.ok;
  S.ok = true;
  const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING),
    tb = gl.getParameter(gl.TEXTURE_BINDING_2D),
    gone = S.m.map((m) => m.tex);
  for (const m of S.m) {
    gl.deleteTexture(m.tex);
    m.tex = shTex(S.size);
    m.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, m.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, m.tex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) S.ok = false;
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.bindTexture(gl.TEXTURE_2D, gone.includes(tb) ? null : tb);
  return S.ok;
}
shadow.ph = 0.5;
shadow2.ph = 0;

// shadows fade out when the sun gets low. Gone below 0.06 (sin of its height), full from 0.12
const SH_CUT = 0.06,
  SH_FULL = 0.12;
const shSampler = gl.createSampler();
gl.samplerParameteri(shSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
gl.samplerParameteri(shSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
// direction of the light in the east/up plane. Flipped at night, so it always comes from above
const lightOf = (th) => {
  let cs = Math.cos(th),
    sn = Math.sin(th);
  if (sn < 0) {
    cs = -cs;
    sn = -sn;
  }
  return [cs, sn];
};
// for shadows the sun moves in 2560 steps per day (half as many when frames are slow)
const SH_D0 = (2 * PI) / 2560;

let shFast = true,
  shSlowAt = -1e9;
const shDelta = () => SH_D0 * (shFast ? 1 : 2);
// sizes come in quarter steps of a power of 2, and stick until they are 1.45x too big
const shLadder = (cur, need) => (cur >= need && cur < need * 1.45 ? cur : 2 ** (Math.ceil(Math.log2(need) * 4) / 4));
function shadowReset() {
  for (const S of [shadow, shadow2]) {
    S.base = '';
    S.m[0].k = S.m[1].k = NaN;
  }
}
const shRefY = () => Math.round((fly ? (terrainAt(F.tx, F.tz) || { y: SEA }).y : cam.groundY) / 8) * 8;
let shDrawn = 0;

// center snaps to whole texels, otherwise the shadow edges crawl when the camera moves
function shGrid(S, key, hu, Z, cx, cz, y) {
  const tx = (2 * hu) / S.size,
    tz = (2 * Z) / S.size;
  return {
    base: key + '|' + y,
    hu,
    Rz: Z,
    y,
    c: [Math.round(cx / tx) * tx, Math.round(cz / tz) * tz],
    iz: 1 / Z,
    texel: (2 * Math.max(hu, Z)) / S.size,
  };
}

const shOver = (S, ox, ps, p, k, Hc) => {
  const lo = p.y0 - S.y,
    hi = Math.min((p.y1 ?? p.y0 + 320) - S.y, Hc),
    a = Math.min(lo * k, hi * k),
    b = Math.max(lo * k, hi * k);
  return ox + ps - a >= -S.hu && ox - b <= S.hu;
};

// finds the two sun steps around now. A missing map is drawn into the unused slot, one per call
function shKeys(S, th, g, cull, wait) {
  const t = ((th % (2 * PI)) + 2 * PI) % (2 * PI),
    D = shDelta(),
    N = Math.round((2 * PI) / D);
  const x = t / D - S.ph,
    k0 = ((Math.floor(x) % N) + N) % N,
    k1 = (k0 + 1) % N,
    w = x - Math.floor(x),
    has = (k) => S.m.find((m) => m.k === k);
  const regrid = g.base !== S.base || D !== S.D;
  if (!regrid && g.hu !== S.hu) {
    S.hu = g.hu;
    S.texel = g.texel;
  }
  let want = null;
  if (regrid || (!has(k0) && !has(k1))) want = w < 0.5 ? k0 : k1;
  else if (!has(k0)) want = 1 - w >= 0.5 || !wait ? k0 : null;
  else if (!has(k1)) want = w >= 0.5 || !wait ? k1 : null;
  if (want !== null) {
    if (regrid) {
      Object.assign(S, g);
      S.D = D;
      S.m[0].k = S.m[1].k = NaN;
    }
    const keep = S.m.find((m) => m.k === k0 || m.k === k1),
      M = S.m[0] === keep ? S.m[1] : S.m[0];
    shadowDraw(S, M, (want + S.ph) * D, cull);
    M.k = want;
    shDrawn++;
  }
  const A = has(k0),
    B = has(k1);
  if (!A || !B) dirty = true;
  if (A && B) {
    S.A = A;
    S.B = B;
    S.w = w;
  } else {
    S.A = S.B = A || B || (S.m[0].k >= 0 ? S.m[0] : S.m[1]);
    S.w = 0;
  }
}

// draws the solid quads of the visible patches as the light sees them (no bushes)
function shadowDraw(S, M, th, cull) {
  const [cs, sn] = lightOf(th),
    k = cs / sn;
  M.L = [cs, sn, 1 / S.hu, 1 / SH_HY];
  M.texel = S.texel;
  S.n++;
  const u = shadowProg.u;
  gl.useProgram(shadowProg.p);
  gl.bindFramebuffer(gl.FRAMEBUFFER, M.fbo);
  gl.viewport(0, 0, S.size, S.size);
  gl.clearDepth(1);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LESS);
  gl.depthMask(true);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.BLEND);
  gl.enable(gl.POLYGON_OFFSET_FILL);
  gl.polygonOffset(1.5, 2);
  gl.uniform4fv(u.uShL, M.L);
  gl.uniform1i(u.uArr, 0);
  gl.uniform1i(u.uArr1, 3);
  gl.uniform1i(u.uArr2, 5);
  gl.uniform1f(u.uShLod, Math.max(0, Math.log2(S.texel * 16) - 0.5));
  gl.uniform1i(u.uCov, 2);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, covTex);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, TIERS[1].tex);
  gl.activeTexture(gl.TEXTURE5);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, TIERS[2].tex);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texArr);
  gl.bindSampler(0, shSampler);
  gl.bindSampler(3, shSampler);
  gl.bindSampler(5, shSampler);
  for (const p of voxDraw) {
    const ps = PATCH * p.s,
      ox = wrapX(p.px * ps - 2 * p.s - S.c[0]),
      oz = wrapZ(p.pz * ps - 2 * p.s - S.c[1]);
    if (!cull(ox, oz, ps, p, k)) continue;
    gl.uniform4f(u.uShO, ox, p.y0 - S.y, oz, S.iz);
    gl.uniform1f(u.uPosK, p.L ? 16 : 128);
    gl.uniform3f(
      u.uCovP,
      wrapX(p.px * ps - 2 * p.s - covOrigin[0]),
      wrapZ(p.pz * ps - 2 * p.s - covOrigin[1]),
      p.L + 1,
    );
    gl.bindVertexArray(p.vao);
    gl.drawElements(gl.TRIANGLES, (p.nSolid - p.nBush) * 6, gl.UNSIGNED_INT, 0);
  }
  gl.bindSampler(0, null);
  gl.bindSampler(3, null);
  gl.bindSampler(5, null);
  gl.disable(gl.POLYGON_OFFSET_FILL);
  gl.bindVertexArray(null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, mainFbo);
  gl.viewport(0, 0, F.w, F.h);
}
// the wide map. 256 to 1024 blocks around the view depending on zoom. Not in the nether, it has no sun
function updateShadow() {
  shadow.on = 0;
  shadow.k = 0;
  if (!voxDraw.length || DIMS[dimKey].n === 1 || !shReady(shadow)) return;
  const th = F.theta,
    [cs, sn] = lightOf(th);
  if (sn < SH_CUT) return;
  const R0 = clamp(Math.max(F.alt, cam.dist) * 3, 256, 1024),
    Rz = 2 ** Math.ceil(Math.log2(R0)),
    g = Rz / 16;
  const cx = Math.round(F.tx / g) * g,
    cz = Math.round(F.tz / g) * g,
    y = shRefY();
  const hu = shLadder(shadow.Rz === Rz ? shadow.hu : 0, Rz + 160 * Math.abs(cs / sn) + 16);
  shadow.on = 1;
  shadow.k = smooth(SH_CUT, SH_FULL, sn);
  shKeys(
    shadow,
    th,
    shGrid(shadow, covKey + '|' + cx + ',' + cz + '|' + Rz, hu, Rz, cx, cz, y),
    (ox, oz, ps, p, k) => oz <= Rz && oz + ps >= -Rz && shOver(shadow, ox, ps, p, k, 400),
    shDrawn > 0,
  );
}
// the sharp map (48 blocks around), only when the camera is less than 160 blocks up
function updateShadowNear() {
  shadow2.on = 0;
  shadow2.k = 0;
  shDrawn = 0;
  const now = performance.now();
  // slow frames switch to the coarse sun steps. Back to fine only after 10 good seconds
  if (frameEma > 26) {
    shFast = false;
    shSlowAt = now;
  } else if (!shFast && frameEma < 18 && now - shSlowAt > 10000) shFast = true;
  if (!voxDraw.length || DIMS[dimKey].n === 1 || F.alt > 160 || !shReady(shadow) || !shReady(shadow2)) return;
  const [cs, sn] = lightOf(F.theta);
  if (sn < SH_CUT) return;
  const R = SH2_R,
    g = 4,
    cx = Math.round(F.tx / g) * g,
    cz = Math.round(F.tz / g) * g;
  const hu = shLadder(shadow2.hu, R + 32 * Math.abs(cs / sn) + 6);
  shadow2.on = 1;
  shadow2.k = smooth(SH_CUT, SH_FULL, sn);
  shKeys(
    shadow2,
    F.theta,
    shGrid(shadow2, covKey + '|' + cx + ',' + cz, hu, R, cx, cz, shRefY()),
    (ox, oz, ps, p, k) => oz <= R * 1.2 && oz + ps >= -R * 1.2 && shOver(shadow2, ox, ps, p, k, 160),
    false,
  );
}

const OVL_Z = 32 / 2 ** 24,
  OVL_ZS = (gl.bindFramebuffer(gl.FRAMEBUFFER, null), 32 / 2 ** Math.min(24, gl.getParameter(gl.DEPTH_BITS) || 24));

// ---------- world border wall ----------
const WALL_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aU;
layout(location=2) in float aFade;
uniform mat4 uProj; uniform vec3 uTV; uniform mat3 uRotT; uniform float uBendK, uSea;
out vec2 vUV; out float vFade;
${BEND_GLSL}

void main() {
  vUV = vec2(aU, -(aPos.y + uSea) * 0.5); vFade = aFade;
  gl_Position = uProj * vec4(uTV + uRotT * bendMap(vec3(aPos.x, -aPos.z, aPos.y), uBendK), 1.0);
}`;
const WALL_FS = `#version 300 es
precision highp float;
in vec2 vUV; in float vFade; uniform sampler2D uTex; uniform float uT, uA; uniform vec3 uCol;
out vec4 o;
void main() {
  vec4 t = texture(uTex, vUV + uT);
  o = vec4(t.rgb * uCol, t.a * uA * vFade);
}`;
const wallProg = program(WALL_VS, WALL_FS),
  wallVao = gl.createVertexArray(),
  wallBuf = gl.createBuffer();
gl.bindVertexArray(wallVao);
gl.bindBuffer(gl.ARRAY_BUFFER, wallBuf);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
gl.enableVertexAttribArray(1);
gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 12);
gl.enableVertexAttribArray(2);
gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 20, 16);
gl.bindVertexArray(null);
// the wall only shows within 192 blocks of the border, and only 768 blocks of it to each side
const WALL_D = 192,
  WALL_ALONG = 768;
let wallTex = null;
{
  const px = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const p = (x + y) & 7,
        a = p < 4 ? [170, 150, 120, 60][p] : 0,
        o = (y * 16 + x) * 4;
      px[o] = px[o + 1] = px[o + 2] = 190;
      px[o + 3] = a;
    }
  wallTex = tex(16, 16, px, { repeat: true });
  const im = new Image();
  im.onload = () => {
    try {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, im);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      wallTex = t;
      dirty = true;
    } catch (e) {}
  };
  im.src = 'ui/forcefield.png';
}

// cuts the border near the camera into pieces of 4 blocks, so the wall can bend with the ground
function wallPieces(b0, x, z) {
  const b = [x - wrapX(x - b0[0]), z - wrapZ(z - b0[1]), ...b0.slice(2)];
  b.poly = b0.poly;
  const hx = b[2],
    hz = b[3] ?? b[2],
    shape = b[4] || 0,
    out = [],
    STEP = 4;
  const line = (ax, az, bx, bz) => {
    const dx = bx - ax,
      dz = bz - az,
      L = Math.hypot(dx, dz);
    if (L <= 0) return;
    const ux = dx / L,
      uz = dz / L,
      t = (x - ax) * ux + (z - az) * uz,
      off = Math.abs((x - ax) * uz - (z - az) * ux);
    if (off > WALL_D) return;
    const t0 = Math.max(0, Math.floor((t - WALL_ALONG) / STEP) * STEP),
      t1 = Math.min(L, t + WALL_ALONG);
    for (let a = t0; a < t1; a += STEP) {
      const e = Math.min(a + STEP, t1);
      out.push([ax + ux * a, az + uz * a, ax + ux * e, az + uz * e, a]);
    }
  };
  if (shape === 0) {
    const x0 = b[0] - hx,
      x1 = b[0] + hx,
      z0 = b[1] - hz,
      z1 = b[1] + hz;
    line(x0, z0, x1, z0);
    line(x1, z0, x1, z1);
    line(x1, z1, x0, z1);
    line(x0, z1, x0, z0);
  } else if (shape === 2) {
    const N = [b[0], b[1] - hz],
      E = [b[0] + hx, b[1]],
      S = [b[0], b[1] + hz],
      Wp = [b[0] - hx, b[1]];
    line(...N, ...E);
    line(...E, ...S);
    line(...S, ...Wp);
    line(...Wp, ...N);
  } else if (shape >= 3) {
    const P = borderPoly(b);
    for (let i = 0; i < P.length; i++) {
      const a = P[i],
        c = P[(i + 1) % P.length];
      line(b[0] + a[0], b[1] + a[1], b[0] + c[0], b[1] + c[1]);
    }
  } else {
    const th = Math.atan2((z - b[1]) / hz, (x - b[0]) / hx),
      r = Math.min(hx, hz),
      dA = STEP / Math.max(hx, hz),
      span = Math.min(PI, (WALL_ALONG * 1.5) / r);
    let along = 0;
    for (let a = th - span; a < th + span; a += dA) {
      const p0 = [b[0] + hx * Math.cos(a), b[1] + hz * Math.sin(a)],
        p1 = [b[0] + hx * Math.cos(a + dA), b[1] + hz * Math.sin(a + dA)],
        l = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      if (Math.min(Math.hypot(p0[0] - x, p0[1] - z), Math.hypot(p1[0] - x, p1[1] - z)) < WALL_ALONG)
        out.push([p0[0], p0[1], p1[0], p1[1], a * Math.max(hx, hz)]);
      along += l;
    }
  }
  return out;
}
function drawWall() {
  const w = WORLDS[dimKey],
    b = w && w.border;
  if (!b || F.ortho || travel) return;
  const x = F.tx + F.camF[0],
    z = F.tz - F.camF[1],
    up = Math.max(0, (F.alt || 0) - 320);
  const hx = b[2],
    hz = b[3] ?? b[2],
    shape = b[4] || 0,
    qx = wrapX(x - b[0]),
    qz = wrapZ(z - b[1]);
  const dist =
    shape >= 3
      ? polyDist(borderPoly(b), qx, qz)[0]
      : shape === 0
        ? Math.min(hx - Math.abs(qx), hz - Math.abs(qz))
        : shape === 2
          ? (1 - Math.abs(qx) / hx - Math.abs(qz) / hz) / Math.hypot(1 / hx, 1 / hz)
          : (1 - Math.hypot(qx / hx, qz / hz)) * Math.min(hx, hz);
  const a = Math.pow(clamp(1 - Math.hypot(dist, up) / WALL_D, 0, 1), 4);
  if (a <= 0.002) return;
  const pieces = wallPieces(b, x, z);
  if (!pieces.length) return;
  const yLo = -64 - SEA - 512,
    yHi = Math.max(F.alt || 0, 320) + 512 - SEA,
    v = new Float32Array(pieces.length * 6 * 5);
  let o = 0;
  const put = (px, py, pz, u, fd) => {
    v[o++] = wrapX(px - F.tx);
    v[o++] = py;
    v[o++] = wrapZ(pz - F.tz);
    v[o++] = u;
    v[o++] = fd;
  };
  const fade = (px, pz) => 1 - smooth(WALL_ALONG * 0.45, WALL_ALONG, Math.hypot(px - x, pz - z));
  for (const [x0, z0, x1, z1, al] of pieces) {
    const l = Math.hypot(x1 - x0, z1 - z0),
      u0 = -((al * 0.5) % 1),
      u1 = u0 - l * 0.5,
      f0 = fade(x0, z0),
      f1 = fade(x1, z1);
    if (f0 <= 0 && f1 <= 0) continue;
    put(x0, yLo, z0, u0, f0);
    put(x1, yLo, z1, u1, f1);
    put(x1, yHi, z1, u1, f1);
    put(x0, yLo, z0, u0, f0);
    put(x1, yHi, z1, u1, f1);
    put(x0, yHi, z0, u0, f0);
  }
  const u = wallProg.u;
  gl.useProgram(wallProg.p);
  gl.bindVertexArray(wallVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, wallBuf);
  gl.bufferData(gl.ARRAY_BUFFER, v, gl.STREAM_DRAW);
  gl.uniformMatrix4fv(u.uProj, false, F.proj);
  gl.uniform3fv(u.uTV, F.tv);
  gl.uniformMatrix3fv(u.uRotT, false, F.rotT);
  gl.uniform1f(u.uBendK, F.aziCube ? -F.bendK : F.bendK);
  if (u.uCubeM) gl.uniformMatrix3fv(u.uCubeM, false, F.cubeM);
  globeUniforms(u);
  gl.uniform1f(u.uSea, SEA);
  gl.uniform1f(u.uT, (animT % 3) / 3);
  gl.uniform1f(u.uA, a);
  // same blue as the vanilla border (#20a0ff), added on top of the picture like ingame
  gl.uniform3f(u.uCol, 0x20 / 255, 0xa0 / 255, 1);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, wallTex);
  gl.uniform1i(u.uTex, 0);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ZERO);
  gl.depthMask(false);
  gl.disable(gl.CULL_FACE);
  gl.enable(gl.POLYGON_OFFSET_FILL);
  gl.polygonOffset(-3, -3);
  gl.drawArrays(gl.TRIANGLES, 0, o / 5);
  gl.disable(gl.POLYGON_OFFSET_FILL);
  gl.depthMask(true);
  gl.disable(gl.BLEND);
  gl.bindVertexArray(null);
  if (playing) dirty = true;
}
function drawVox(fogCol, LP) {
  if (!voxDraw.length) return;
  if (potato) shadow.on = shadow2.on = 0;
  else {
    updateShadowNear();
    updateShadow();
  }
  const pot = LP.potato,
    u = LP.vox.u;
  gl.useProgram(LP.vox.p);
  if (pot) gl.uniform1i(u.uLM, LM_UNIT);
  else {
    gl.uniform1i(u.uShadow, 6);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, shadow.A.tex);
    gl.uniform1i(u.uShadowB, 12);
    gl.activeTexture(gl.TEXTURE12);
    gl.bindTexture(gl.TEXTURE_2D, shadow.B.tex);
    gl.uniform4fv(u.uShL, shadow.A.L);
    gl.uniform4fv(u.uShLB, shadow.B.L);
    gl.uniform4f(u.uShK, shadow.on ? shadow.k : 0, shadow.A.texel, shadow.w, shadow.B.texel);
    gl.uniform1i(u.uShadow2, 7);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, shadow2.A.tex);
    gl.uniform1i(u.uShadow2B, 13);
    gl.activeTexture(gl.TEXTURE13);
    gl.bindTexture(gl.TEXTURE_2D, shadow2.B.tex);
    gl.uniform4fv(u.uShL2, shadow2.A.L);
    gl.uniform4fv(u.uShL2B, shadow2.B.L);
    gl.uniform4f(u.uShK2, shadow2.on ? shadow2.k : 0, shadow2.A.texel, shadow2.w, shadow2.B.texel);
  }
  gl.uniformMatrix4fv(u.uProj, false, F.proj);
  gl.uniform3fv(u.uTV, F.tv);
  gl.uniformMatrix3fv(u.uRotT, false, F.rotT);
  gl.uniform1f(u.uBendK, F.aziCube ? -F.bendK : F.bendK);
  if (u.uCubeM) gl.uniformMatrix3fv(u.uCubeM, false, F.cubeM);
  globeUniforms(u);
  cloudUniforms(u, true);
  gl.uniform2f(u.uT, F.tx, F.tz);
  gl.uniform1f(u.uOvl, mainFbo ? OVL_Z : OVL_ZS);
  gl.uniform1f(u.uTheta, F.theta);
  gl.uniform1f(u.uFog, F.skyMix / (F.alt * 14 + 3000) + (F.hazeHi || 0));
  gl.uniform3fv(u.uFogCol, fogCol);
  lightUniforms(u, fogNow);
  waterUniforms(u);
  gl.uniform1i(u.uTA, 8);
  gl.uniform1f(u.uDepthOnly, 0);
  gl.uniform1f(u.uUnder, 0);
  gl.uniform1i(u.uSolidZ, SOLIDZ_UNIT);
  gl.uniform1f(u.uSpace, F.space);
  gl.uniform3f(u.uSunS, dot(F.sunSpace, F.E), dot(F.sunSpace, F.N), dot(F.sunSpace, F.U));
  gl.uniform1f(u.uDim, DIMS[dimKey].n);
  gl.uniform1f(u.uCut, WORLDS[dimKey].cut || 1e6);
  gl.uniform1f(u.uFlowT, (performance.now() / 1600) % 64);
  flowShown = voxDraw.some((p) => p.flow);
  gl.uniform1i(u.uArr, 0);
  gl.uniform1i(u.uB, 1);
  gl.uniform1i(u.uCov, 2);
  gl.uniform1i(u.uArr1, 3);
  gl.uniform1i(u.uArr2, 5);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, TIERS[1].tex);
  gl.activeTexture(gl.TEXTURE5);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, TIERS[2].tex);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, covTex);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texArr);
  // per patch setup. A patch reaches 2 cells past its square on every side (the - 2 * p.s)
  const each = (fn, list = voxDraw) => {
    for (const p of list) {
      const size = PATCH * p.s,
        x0 = p.px * size,
        z0 = p.pz * size;
      gl.uniform3f(u.uOrigin, wrapX(x0 - 2 * p.s - F.tx), p.y0 - SEA, wrapZ(z0 - 2 * p.s - F.tz));
      gl.uniform1f(u.uY0, p.y0);
      gl.uniform1f(u.uBorder, 2 * p.s);
      gl.uniform1f(u.uPosK, p.L ? 16 : 128);
      gl.uniform3f(u.uCovP, wrapX(x0 - 2 * p.s - covOrigin[0]), wrapZ(z0 - 2 * p.s - covOrigin[1]), p.L + 1);
      const gx = x0 + W / 2,
        gz = z0 + H / 2,
        src = pot && p.nq <= p.nSolid ? null : source(0, Math.floor(gx / TILE), Math.floor(gz / TILE));
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, src ? src.t.texB : emptyB);
      gl.activeTexture(gl.TEXTURE8);
      gl.bindTexture(gl.TEXTURE_2D, src ? src.t.texA : emptyA);
      if (src)
        gl.uniform4f(
          u.uH,
          src.ox + ((gx % TILE) / TILE) * src.s,
          src.oz + ((gz % TILE) / TILE) * src.s,
          src.s / TILE,
          1,
        );
      else gl.uniform4f(u.uH, 0, 0, 0, 0);
      if (pot) {
        gl.bindVertexArray(p.vao);
        fn(p);
        continue;
      }
      gl.uniform4f(
        u.uShO,
        wrapX(x0 - 2 * p.s - shadow.c[0]),
        p.y0 - shadow.y,
        wrapZ(z0 - 2 * p.s - shadow.c[1]),
        shadow.iz,
      );
      gl.uniform4f(
        u.uShO2,
        wrapX(x0 - 2 * p.s - shadow2.c[0]),
        p.y0 - shadow2.y,
        wrapZ(z0 - 2 * p.s - shadow2.c[1]),
        shadow2.iz,
      );
      gl.bindVertexArray(p.vao);
      fn(p);
    }
  };
  gl.enable(gl.CULL_FACE);
  // solid quads first. Bushes only near the camera, and unculled since both sides get seen
  const bushOn = F.alt < BUSH_ALT && !potato;
  each((p) => {
    gl.drawElements(gl.TRIANGLES, (p.nSolid - p.nBush) * 6, gl.UNSIGNED_INT, 0);
    if (!bushOn || !p.nBush) return;
    const size = PATCH * p.s,
      ax = Math.max(0, Math.abs(wrapX((p.px + 0.5) * size - F.tx)) - size / 2),
      az = Math.max(0, Math.abs(wrapZ((p.pz + 0.5) * size - F.tz)) - size / 2);
    if (ax * ax + az * az >= BUSH_D * BUSH_D) return;
    gl.disable(gl.CULL_FACE);
    gl.drawElements(gl.TRIANGLES, p.nBush * 6, gl.UNSIGNED_INT, (p.nSolid - p.nBush) * 6 * 4);
    gl.enable(gl.CULL_FACE);
  });
  const clear = (p) => {
      gl.drawElements(gl.TRIANGLES, (p.nq - p.nSolid) * 6, gl.UNSIGNED_INT, p.nSolid * 6 * 4);
    },
    seeThrough = voxDraw.filter((p) => p.nq > p.nSolid);
  /*
   * See-through quads (water, glass) come last. Depth only first, so that just
   * the front layer gets blended. If the solid depth could be copied, whats
   * behind that layer is drawn before it.
   */
  if (seeThrough.length) {
    const under = solidZCopy();
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.uniform1f(u.uDepthOnly, 1);
    each(clear, seeThrough);
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.uniform1f(u.uDepthOnly, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (under) {
      gl.depthFunc(gl.GREATER);
      gl.uniform1f(u.uUnder, 1);
      each(clear, seeThrough);
      gl.uniform1f(u.uUnder, 0);
    }
    gl.depthFunc(gl.LEQUAL);
    each(clear, seeThrough);
  }
  gl.disable(gl.BLEND);
  gl.depthMask(true);
  gl.depthFunc(gl.LESS);
  gl.disable(gl.CULL_FACE);
}

// the dimensions are planets around one sun. a = orbit (AU), T = year, ph = where it starts
const ORBIT = {
  nether: { a: 0.62, T: 17600, ph: 1.0 },
  overworld: { a: 1, T: 36000, ph: 0 },
  end: { a: 1.6, T: 72800, ph: 0.15 },
};
// 1 AU here is just 32 planet radii. Real scale would be a black screen with one dot
const AU = 32 * R_REF,
  RING = ['overworld', 'nether', 'end'];

let orbT = 0,
  animT = 0;

// Real radius of the sun is 0.00465 AU
const SUN_R = 0.00465 * AU,
  MOON_D = 4 * R_REF,
  MOON_R = 0.00542 * (MOON_D - R_REF),
  MOON_T = 6200;
const radiusOf = (k) =>
  WORLDS[k].free && WORLDS[k].planet > 0 ? WORLDS[k].planet / PI : (WORLDS[k].rx * 512) / (2 * PI);

// in the sky a planet is never bigger than 2 reference radii, sceneK scales the rest to match
const BODY_CAP = 2 * R_REF;
const planetR = (k) =>
  k === dimKey && aziP() > 0 ? aziP() / PI : WORLDS[k].planet > 0 ? WORLDS[k].planet / PI : radiusOf(k);
const bodyR = (k) => Math.min(planetR(k), BODY_CAP);
const sceneK = () => planetR(dimKey) / bodyR(dimKey);
const orbitPos = (k, now) => {
  const o = ORBIT[k],
    th = o.ph + (2 * PI * orbT) / o.T;
  return [o.a * AU * Math.cos(th), 0, o.a * AU * Math.sin(th)];
};
const moonPos = (now) => {
  const th = 2.4 + (2 * PI * orbT) / MOON_T;
  return add(orbitPos('overworld', now), [MOON_D * Math.cos(th), MOON_D * 0.09 * Math.sin(th), MOON_D * Math.sin(th)]);
};
let hoverBody = null,
  travel = null;
const lastSky = { sun: null, moon: null },
  SKY_NAMES = { sun: 'Sun', moon: 'Moon' };

// how much the sky is rolled in each dimension (radians), so its not the same sky everywhere
const ROLL = { overworld: 0.41, nether: -0.62, end: 1.05 };
// where the sun, the moon and the other dimensions are right now
function system(now) {
  const PA = orbitPos(dimKey, now),
    zs = norm(mul(PA, -1)),
    x0 = cross([0, 1, 0], zs),
    r = ROLL[dimKey] || 0,
    cr = Math.cos(r),
    sr = Math.sin(r);
  const xs = add(mul(x0, cr), [0, sr, 0]),
    ys = add(mul(x0, -sr), [0, cr, 0]),
    toSky = (v) => [dot(v, xs), dot(v, ys), dot(v, zs)];
  const w = 0;
  const K = sceneK();
  const flownB = travel && travel.dirG && travel.fwd ? mul(travel.dirG, travel.fwd) : [0, 0, 0],
    around = F
      ? mul(
          sub(F.eye, travel && travel.path && travel.dirG && travel.fwd ? mul(travel.path, travel.fwd) : flownB),
          1 / K,
        )
      : [0, 0, 0],
    flown = mul(flownB, 1 / K);
  const place = (k) => {
    const g = add(mul(around, k), flown),
      e = F ? F.sc.map((r) => dot(r, g)) : [0, 0, 0];
    return add(PA, add(add(mul(xs, e[0]), mul(ys, e[1])), mul(zs, e[2])));
  };
  let eye = place(w);
  const seen = (P, radius) => {
    const v = sub(P, eye),
      dist = len(v);
    return { dir: norm(toSky(v)), dist: dist * K, tan: radius / dist, sun: norm(toSky(mul(P, -1))) };
  };
  const list = [];
  for (const k of RING)
    if (k !== dimKey && WORLDS[k] && DIMS[k]) list.push({ key: k, ...seen(orbitPos(k, now), bodyR(k)) });
  const sun = seen([0, 0, 0], SUN_R);
  sun.sun = sun.dir;
  eye = place(Math.max(w, 0.1));
  return { xs, ys, zs, up: toSky([0, 1, 0]), bodies: list, sun, moon: seen(moonPos(now), MOON_R) };
}

function bodyFrame(sun, key, up) {
  const zb = sun,
    x0 = norm(cross(up, zb)),
    r = typeof key === 'number' ? key : ROLL[key] || 0,
    cr = Math.cos(r),
    sr = Math.sin(r);
  const xb = add(mul(x0, cr), mul(up, sr)),
    yb = add(mul(x0, -sr), mul(up, cr)),
    sc = F.sc,
    rows = [];
  for (let j = 0; j < 3; j++) rows.push(add(add(mul(xb, sc[0][j]), mul(yb, sc[1][j])), mul(zb, sc[2][j])));
  return rows;
}

function tiltedFrame(c) {
  const ax = norm([0.28, 1, 0.12]),
    ex = norm(cross(ax, c)),
    ez = cross(ex, ax),
    ca = Math.cos(0.62),
    sa = Math.sin(0.62);
  return [add(mul(ex, ca), mul(ez, sa)), ax, sub(mul(ez, ca), mul(ex, sa))];
}
const bodiesShown = () => F && F.skyMix < 0.97;

// how well a planet shows through the air (fades toward the horizon, in the Nether only up high)
function bodySky(b) {
  const dn = DIMS[dimKey].n,
    air = F.skyMix;
  if (dn === 1) return { tan: b.tan, glow: 0, show: 1 - smooth(0.45, 0.97, air) };
  const re = F.bendK > 0 && F.flat > 0 ? Math.min(1 / F.bendK, R * CUBE_BALL) : R,
    dip = Math.sin(Math.acos(clamp(re / (re + Math.max(F.airAlt || F.alt, 1)), -1, 1)));
  const elev = dot(skyToGlobe(b.dir), F.airUp || F.U) + dip,
    horizon = 1 - air * (1 - smooth(-0.02, 0.035, elev));
  return { tan: b.tan, glow: (0.18 + (dn ? 0 : 0.3) * F.day) * air, show: horizon };
}
const rowsToMat = (r) => [r[0][0], r[1][0], r[2][0], r[0][1], r[1][1], r[2][1], r[0][2], r[1][2], r[2][2]];

// clouds float 700 blocks above the sea on the reference world, less on smaller ones (SCC)
const CLOUD_H = 700;

let cloudEvo = null;

const cloudWH = () => {
  const ow = WORLDS.overworld;
  return ow.free ? [2 * (ow.planet || 98304), ow.planet || 98304] : [ow.rx * 512, ow.rz * 512];
};

const cloudSC = () => {
  const H = cloudWH()[1],
    min = (6144 * (192 - 63)) / 700;
  let n = 16;
  while (n > 4 && H / n < min) n -= 4;
  return H / (6144 * n);
};
const cloudDriftAt = (E) => -((E * 1024) % (10 * cloudWH()[0]));

/*
 * The cloud map holds 3 moments of the weather in R, G and B, 0.125 of cloud
 * time apart. Two get blended, the third is baked ahead in 8 strips (one per
 * frame) so nothing stutters.
 */
const CLOUD_DE = 0.125,
  CLOUD_STRIPS = 8;
const cb = { e: [NaN, NaN, NaN], key: '', job: null, dir: 1, last: NaN, a: 0, b: 0, f: 0, made: 0, rows: 0 };
function cloudBakeRows(ch, E, y0, y1) {
  const u = cloudBakeProg.u,
    ow = WORLDS.overworld;
  gl.bindFramebuffer(gl.FRAMEBUFFER, cloudFbo);
  gl.viewport(0, 0, CLOUD_TW, CLOUD_TH);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.colorMask(ch === 0, ch === 1, ch === 2, false);
  const part = y0 > 0 || y1 < CLOUD_TH;
  if (part) {
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, y0, CLOUD_TW, y1 - y0);
  }
  gl.useProgram(cloudBakeProg.p);
  gl.bindVertexArray(quad);
  gl.uniform2fv(u.uCWH, cloudWH());
  gl.uniform1f(u.uSC, cloudSC());
  gl.uniform1f(u.uZeqC, zeqOf.overworld ?? ow.zeq ?? 0);
  gl.uniform1f(u.uDrift, cloudDriftAt(E));
  gl.uniform1f(u.uEvo, E);
  gl.uniform1f(u.uOct, 5);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  if (part) gl.disable(gl.SCISSOR_TEST);
  gl.colorMask(true, true, true, true);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  cb.rows += y1 - y0;
}
function cloudMips() {
  gl.activeTexture(gl.TEXTURE0 + CLOUD_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, cloudTex);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.activeTexture(gl.TEXTURE0);
  cb.made++;
}

function bakeClouds() {
  const ow = WORLDS.overworld,
    key = ow.rx + ',' + ow.rz + ',' + (zeqOf.overworld ?? ow.zeq ?? 0);
  if (key !== cb.key) {
    cb.key = key;
    cb.e = [NaN, NaN, NaN];
    cb.job = null;
  }
  if (cloudEvo !== cb.last) {
    if (cb.last === cb.last) cb.dir = cloudEvo > cb.last ? 1 : -1;
    cb.last = cloudEvo;
  }
  const k = Math.floor(cloudEvo / CLOUD_DE),
    E0 = k * CLOUD_DE,
    E1 = E0 + CLOUD_DE;
  let a = cb.e.indexOf(E0),
    b = cb.e.indexOf(E1);
  // a moment needed right now is missing (first frame, or a time jump). Bake it whole, at once
  if (a < 0 || b < 0) {
    const keep = a < 0 ? b : a,
      E = a < 0 ? E0 : E1;
    let ch = [0, 1, 2].find((i) => i !== keep && !(cb.job && cb.job.ch === i));
    if (ch === undefined) ch = [0, 1, 2].find((i) => i !== keep);
    if (cb.job && cb.job.ch === ch) cb.job = null;
    cb.e[ch] = NaN;
    cloudBakeRows(ch, E, 0, CLOUD_TH);
    cb.e[ch] = E;
    cloudMips();
    if (a < 0) a = ch;
    else b = ch;
  } else {
    const En = cb.dir > 0 ? E1 + CLOUD_DE : E0 - CLOUD_DE;
    if (cb.e.indexOf(En) < 0) {
      if (!cb.job || cb.job.E !== En) {
        const ch = [0, 1, 2].find((i) => i !== a && i !== b);
        cb.e[ch] = NaN;
        cb.job = { ch, E: En, row: 0 };
      }
      const j = cb.job,
        y1 = Math.min(CLOUD_TH, j.row + CLOUD_TH / CLOUD_STRIPS);
      cloudBakeRows(j.ch, j.E, j.row, y1);
      j.row = y1;
      if (j.row >= CLOUD_TH) {
        cb.e[j.ch] = j.E;
        cb.job = null;
        cloudMips();
      }
    }
  }
  cb.a = a;
  cb.b = b < 0 ? a : b;
  cb.f = b < 0 ? 0 : clamp((cloudEvo - E0) / CLOUD_DE, 0, 1);
  if (b < 0 && cloudEvo > E0) dirty = true;
}

function cloudPicUniforms(u) {
  const Wo = cloudWH()[0],
    one = (i) => [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0];
  gl.uniform1i(u.uCloudTex, CLOUD_UNIT);
  gl.uniform2f(u.uCloudShift, ((cloudDriftAt(cloudEvo || 0) % Wo) + Wo) % Wo, 0);
  gl.uniform3fv(u.uChA, one(cb.a));
  gl.uniform3fv(u.uChB, one(cb.b));
  gl.uniform1f(u.uCloudF, cb.f);
}
let cloudT = null;
let cloudsOn = true;
try {
  cloudsOn = localStorage.getItem('clouds') !== '0';
} catch (e) {}

const cloudVis = () => 0.45 + 0.45 * smooth(CLOUD_H * SCC, Math.max(8000 * SC, 2 * CLOUD_H * SCC), F.airAlt);

// the 3D noise repeats every 6144 (shape) and 384 blocks (detail), nudged to fit the world evenly
const noisePer = () => {
  const [W, H] = DIMS[dimKey].n === 0 ? cloudWH() : [RX * 512, RZ * 512];
  return {
    sx: W / Math.max(1, Math.round(W / 6144)),
    sz: H / Math.max(1, Math.round(H / 6144)),
    dx: W / Math.max(1, Math.round(W / 384)),
    dz: H / Math.max(1, Math.round(H / 384)),
  };
};
const fract1 = (v) => v - Math.floor(v);

const HEAP_V = 1.5;
function noiseUniforms(u) {
  const p = noisePer(),
    ev = cloudEvo || 0,
    wind = 1024 * SC * ev;
  gl.uniform1i(u.uNoiseS, NOISE_S_UNIT);
  gl.uniform1i(u.uNoiseD, NOISE_D_UNIT);
  gl.uniform1f(u.uNoiseOn, noise.ok ? 1 : 0);
  gl.uniform1f(u.uHeapV, HEAP_V);
  gl.uniform4f(u.uNoiseK, 1 / p.sx, 1 / p.sz, 1 / p.dx, 1 / p.dz);
  gl.uniform4f(u.uNoiseO, fract1(wind / p.sx), fract1(ev * 0.015), fract1(wind / p.dx), fract1(ev * 0.1));
}
function cloudUniforms(u, land) {
  if (u.uNightK) gl.uniform1f(u.uNightK, 1 - (F.space || 0));
  gl.uniform2f(u.uWH, W, H);
  gl.uniform2fv(u.uCWH, cloudWH());
  gl.uniform1f(u.uSC, SC);
  cloudPicUniforms(u);
  noiseUniforms(u);
  if (u.uPoleLine) {
    const wd = WORLDS[dimKey];
    gl.uniform2f(u.uPoleLine, wrapZ(ZEQ - H / 2), wd && !wd.free && !F.flatS ? 1 : 0);
  }
  gl.uniform1f(
    u.uCloudLod,
    clamp(Math.log2(Math.max((F.airAlt * 2 * TANY) / F.h / (cloudWH()[0] / CLOUD_TW), 1)), 0, 8),
  );
  if (!land) return;
  const sun = F.sunG || F.sun,
    se = dot(sun, F.airUp),
    e = dot(sun, F.E),
    n = dot(sun, F.N),
    hl = Math.hypot(e, n) || 1;
  const on = cloudsOn && DIMS[dimKey].n === 0 && !potato;
  // cloud shadows land away from the sun, further when its low (4x the cloud height at most)
  const k = (CLOUD_H + 150) * SCC * Math.min(4, Math.sqrt(Math.max(1 - se * se, 0)) / Math.max(se, 0.05));
  gl.uniform1f(u.uCloudSh, on ? 0.62 * cloudVis() : 0);
  gl.uniform2f(u.uCloudOff, (e / hl) * k, (-n / hl) * k);
}

// volumetric clouds are drawn into a smaller buffer, color in one texture and depth in another
const cb2 = { w: 0, h: 0, fbo: null, c: null, d: null, ok: false };
function cloudBuf(w, h) {
  if (cb2.w === w && cb2.h === h) return cb2.ok;
  if (cb2.fbo) gl.deleteFramebuffer(cb2.fbo);
  for (const t of [cb2.c, cb2.d]) if (t) gl.deleteTexture(t);
  const tex = (filt) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  gl.activeTexture(gl.TEXTURE0);
  cb2.c = tex(gl.LINEAR);
  cb2.d = tex(gl.NEAREST);
  cb2.fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, cb2.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cb2.c, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, cb2.d, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  cb2.ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  cb2.w = w;
  cb2.h = h;
  gl.bindFramebuffer(gl.FRAMEBUFFER, mainFbo);
  return cb2.ok;
}

const cloudGov = { k: 1, at: 0, wait: 15000, downAt: -1e9, upAt: -1e9 };
// Cheaper clouds if FPS drops
function cloudGovern(now) {
  if (now - cloudGov.at < 1500) return;
  cloudGov.at = now;
  // down in steps of 1/8 to half res. Slow again within 8 s of going up? then the wait doubles
  if (frameEma > Math.max(24, refreshMs * 1.45) && cloudGov.k > 0.5) {
    if (now - cloudGov.upAt < 8000) cloudGov.wait = Math.min(cloudGov.wait * 2, 240000);
    cloudGov.k = Math.max(0.5, cloudGov.k - 0.125);
    cloudGov.downAt = now;
    dirty = true;
  } else if (frameEma < Math.max(18.5, refreshMs * 1.15) && cloudGov.k < 1 && now - cloudGov.downAt > cloudGov.wait) {
    cloudGov.k = Math.min(1, cloudGov.k + 0.125);
    cloudGov.upAt = now;
    dirty = true;
  }
}
function drawClouds(fogCol) {
  if (!cloudsOn || DIMS[dimKey].n !== 0 || F.ortho || cloudVis() < 0.01) return;
  const vol = !potato && cloudVProg.ready(),
    P = vol ? cloudVProg : cloudProg;
  if (!potato && !vol) dirty = true;
  const cFlat = F.cube > 0 && F.dis >= 0.5 ? 1 : F.flat;
  const u = P.u,
    re = F.bendK > 0 ? (cFlat >= 1 ? 1 / F.bendK : R + (1 / F.bendK - R) * cFlat * cFlat * cFlat) : R * 3000;
  // half res on sharp screens, 3/4 on normal ones, times what the FPS allows
  const ks = (F.w / Math.max(canvas.clientWidth, 1) >= 1.5 ? 0.5 : 0.75) * cloudGov.k,
    cw = Math.max(2, Math.round(F.w * ks)),
    ch = Math.max(2, Math.round(F.h * ks));
  if (vol && !cloudBuf(cw, ch)) return;
  if (vol) cloudGovern(performance.now());
  gl.useProgram(P.p);
  gl.bindVertexArray(quad);
  gl.uniform1f(u.uVolT, 600 * SCC);
  if (vol) {
    gl.uniform1f(u.uPxA, (2 * TANY) / ch);
    gl.uniform3fv(u.uZenCol, airLook(F.airUp).L);
    const ev = cloudEvo || 0,
      wa = 2 * Math.PI * fract1((1024 * SC * ev) / cloudWH()[0]),
      p = noisePer();
    gl.uniform2f(u.uWindCS, Math.cos(wa), Math.sin(wa));
    gl.uniform4f(u.uCi, (CLOUD_H + 1700) * SCC, fract1((2048 * SC * ev) / (16 * p.sx)), 0.5, fract1(ev * 0.01));
  }
  if (vol) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, cb2.fbo);
    gl.viewport(0, 0, cw, ch);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
  } else {
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }
  gl.uniformMatrix3fv(u.uV2G, false, [...F.right, ...F.up, ...F.back]);
  gl.uniformMatrix3fv(u.uRotT, false, F.rotT);
  gl.uniform2f(u.uTan, TANY * F.aspect, TANY);
  gl.uniform2f(u.uT, F.tx, F.tz);
  cloudUniforms(u, false);
  gl.uniform2f(u.uSunEN, dot(F.sunG, F.E), dot(F.sunG, F.N));
  gl.uniform2f(u.uP, F.proj[10], F.proj[14]);
  gl.uniform3fv(u.uEye, F.eye);
  gl.uniform3fv(u.uTV, F.tv);
  gl.uniform3fv(u.uSun, F.sunG);
  gl.uniform3fv(u.uUpF, F.airUp);
  gl.uniform3fv(u.uFogCol, fogCol);
  gl.uniform1f(u.uR, R);
  gl.uniform1f(u.uRe, re);
  if (u.uCubeM) gl.uniformMatrix3fv(u.uCubeM, false, F.cubeM);
  globeUniforms(u);
  gl.uniform1f(u.uHc, CLOUD_H * SCC);
  gl.uniform1f(u.uFlat, cFlat);
  gl.uniform1f(u.uZeq, ZEQ);
  gl.uniform1f(u.uFogK, F.hazeHi > 0 ? 1 : F.skyMix);
  gl.uniform1f(u.uFogD, F.hazeHi > 0 ? 1 / (F.skyMix / (26000 * SC) + F.hazeHi) : 26000 * SC);
  gl.uniform1f(
    u.uVis,
    vol ? 0.97 : 0.8 + 0.16 * smooth(CLOUD_H * SCC, Math.max(8000 * SC, 2 * CLOUD_H * SCC), F.airAlt),
  );
  gl.uniform1f(u.uBendH, Math.min(F.bendH, 1e9));
  gl.uniform1f(u.uMixD, Math.min(F.mixD, 1e9));
  gl.uniform1f(u.uCube, F.cube > 0 ? 1 : 0);
  gl.uniform1f(u.uAzi, aziP() > 0 && !(F.cube > 0) && !F.flatS ? (F.aziCube ? 2 : 1) : 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  if (vol) {
    const c = cloudCProg.u;
    gl.bindFramebuffer(gl.FRAMEBUFFER, mainFbo);
    gl.viewport(0, 0, F.w, F.h);
    gl.useProgram(cloudCProg.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, cb2.c);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, cb2.d);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(c.uCC, 0);
    gl.uniform1i(c.uCD, 1);
    gl.uniform2f(c.uCSize, cw, ch);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  gl.disable(gl.BLEND);
  gl.depthMask(true);
  gl.depthFunc(gl.LESS);
}

// Four slots for the planet shader (two other dimensions, the sun, the moon).
// Runs twice, once for whats behind our planet and once (near) for whats in front of it
function drawBodies(tSec, sys, sunDirSky, near) {
  if (near && F.flatS) return;
  if (!bodyProg.ready()) {
    dirty = true;
    return;
  }
  const u = bodyProg.u,
    inSpace = 1 - smooth(0.45, 0.97, F.skyMix),
    dn = DIMS[dimKey].n,
    inAir = dn ? 1 - F.skyMix : 1;
  const bc = [],
    bk = [],
    bm = [],
    bs = [],
    rim = [],
    bd = [],
    bf = [];
  let any = false;
  const freeOf = (k) => {
    const w = k && WORLDS[k],
      b = k && baseOf[k];
    if (!w || !w.free || !b || !b.free || !b.win) return [0, 0, 0, 0];
    const win = b.win,
      [cx, cz] = midOf(k);
    return [
      (w.planet || 98304) / (PI * win.S),
      (cx - win.cx + win.S / 2) / win.S,
      (cz - win.cz + win.S / 2) / win.S,
      1,
    ];
  };
  const put = (dir, tan, kind, hover, voff, show, rows, sun, col, dist = 1e30, fk = null) => {
    bd.push(dist);
    bc.push(...dir, tan);
    bk.push(kind, hover, voff, show);
    bf.push(...freeOf(fk));
    bm.push(...rowsToMat(rows));
    bs.push(...sun);
    rim.push(...col);
    if (show > 0) any = true;
  };
  const none = () =>
    put(
      [0, 0, 1],
      0,
      0,
      0,
      0,
      0,
      [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      [0, 0, 1],
      [0, 0, 0],
    );
  const here = (dist) => dist < F.eyeLen === near;
  for (let i = 0; i < 2; i++) {
    const b = sys.bodies[i];
    const bsk = b ? bodySky(b) : null;
    if (!b || bsk.show <= 0.01 || !here(b.dist)) {
      none();
      continue;
    }
    put(
      b.dir,
      bsk.tan,
      DIMS[b.key].n,
      Math.max(hoverBody === b.key ? 1 : 0, bsk.glow),
      (zeqOf[b.key] ?? WORLDS[b.key].zeq ?? 0) / (WORLDS[b.key].rz * 512),
      bsk.show,
      bodyFrame(b.sun, b.key, sys.up),
      b.sun,
      DIMS[b.key].rim,
      b.dist,
      b.key,
    );
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, baseOf[b.key] ? baseOf[b.key].tex : b.key === 'end' ? emptyA : baseDefault);
  }
  const k8 = F.cube > 0 ? 1 / 0.8 : 1;
  if (!near) {
    put(
      sunDirSky,
      sys.sun.tan * k8 * (1 + 1.8 * F.skyMix),
      3,
      0,
      0,
      inAir,
      tiltedFrame(sunDirSky),
      sunDirSky,
      [1.0, 0.8, 0.45],
      sys.sun.dist,
    );
    lastSky.sun = { dir: sunDirSky, tan: sys.sun.tan, show: inAir };
    lastSky.moon = { dir: sys.moon.dir, tan: sys.moon.tan, show: dn ? inSpace : 1 };
  } else none();
  if (here(sys.moon.dist))
    put(
      sys.moon.dir,
      sys.moon.tan * k8,
      4,
      0,
      0,
      dn ? inSpace : 1,
      tiltedFrame(sys.moon.dir),
      sys.moon.sun,
      [0.55, 0.62, 0.85],
      sys.moon.dist,
    );
  else none();
  if (!any) return;
  gl.useProgram(bodyProg.p);
  gl.bindVertexArray(quad);
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.uniformMatrix3fv(u.uV2G, false, [...F.right, ...F.up, ...F.back]);
  gl.uniformMatrix3fv(u.uG2S, false, F.g2s);
  gl.uniform2f(u.uTan, TANY * F.aspect, TANY);
  gl.uniform1f(u.uTime, tSec);
  gl.uniform1f(u.uCube, shape === 'cube' ? 1 : 0);
  gl.uniform3f(u.uAirW, 1, 1, 0);
  gl.uniform4fv(u.uVeil, [0, 0, 0, 0]);
  lightUniforms(u, null);
  gl.uniform3fv(u.uSunTint, F.sunTint ? F.sunTint.c : [1, 1, 1]);
  {
    const P = F.sunPhys;
    gl.uniform4f(u.uSunPhys, P ? P.T[0] : 1, P ? P.T[1] : 1, P ? P.T[2] : 1, P ? P.w : 0);
  }
  gl.uniform4fv(u['uBC[0]'], bc);
  gl.uniform4fv(u.uBDist, bd);
  gl.uniform4fv(u['uBK[0]'], bk);
  gl.uniform4fv(u['uBFree[0]'], bf);
  gl.uniformMatrix3fv(u['uBM[0]'], false, bm);
  gl.uniform3fv(u['uBSun[0]'], bs);
  gl.uniform3fv(u['uBRim[0]'], rim);
  gl.uniform1i(u.uBTex0, 0);
  gl.uniform1i(u.uBTex1, 1);
  gl.uniform1f(u.uNightK, 0);
  {
    const lt = dimKey !== 'overworld' ? lightsTex() : null;
    gl.activeTexture(gl.TEXTURE0 + LIGHTS_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, lt || emptyA);
    gl.uniform1i(u.uBLights, LIGHTS_UNIT);
    gl.uniform1f(u.uBLightK, lt ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
  }
  {
    const ow = WORLDS.overworld;
    gl.uniform2f(u.uWH, ow.rx * 512, ow.rz * 512);
    gl.uniform2fv(u.uCWH, cloudWH());
    gl.uniform1f(u.uSC, cloudSC());
    gl.uniform1f(u.uZeqC, zeqOf.overworld ?? ow.zeq ?? 0);
    cloudPicUniforms(u);
    gl.uniform1f(u.uCloudLod, 4);
    gl.uniform1f(u.uBClouds, cloudsOn ? 1 : 0);
  }
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.disable(gl.BLEND);
}

function skyToScreen(dir) {
  const g = add(add(mul(F.sc[0], dir[0]), mul(F.sc[1], dir[1])), mul(F.sc[2], dir[2])),
    v = toView(g);
  if (v[2] >= -1e-6) return null;
  return [
    ((v[0] / -v[2] / (TANY * F.aspect) + 1) / 2) * canvas.clientWidth,
    ((1 - v[1] / -v[2] / TANY) / 2) * canvas.clientHeight,
    v,
  ];
}

// which planet, sun or moon is under the mouse? 14 px of slack, so small ones can be hit
function bodyAt(px, py) {
  if (travel) return null;
  const nx = (px / canvas.clientWidth) * 2 - 1,
    ny = 1 - (py / canvas.clientHeight) * 2,
    dv = norm([nx * TANY * F.aspect, ny * TANY, -1]);
  const d = add(add(mul(F.right, dv[0]), mul(F.up, dv[1])), mul(F.back, dv[2])),
    ds = F.sc.map((r) => dot(r, d));
  const slack = (14 * 2 * TANY) / canvas.clientHeight;
  let best = null;
  for (const b of system(performance.now()).bodies) {
    const k = bodySky(b);
    if (k.show < 0.3) continue;
    const ang = Math.acos(clamp(dot(ds, b.dir), -1, 1));
    if (ang < Math.max(Math.atan(k.tan) * 1.15, slack) && (!best || ang < best.ang)) best = { key: b.key, ang };
  }
  for (const k of ['sun', 'moon']) {
    const b = lastSky[k];
    if (!b || b.show <= 0) continue;
    const ang = Math.acos(clamp(dot(ds, b.dir), -1, 1));
    if (ang < Math.max(Math.atan(b.tan) * 1.3, slack) && (!best || ang < best.ang)) best = { key: k, ang };
  }
  const re = F.bendK > 0 && F.flat > 0 ? Math.min(1 / F.bendK, R * CUBE_BALL) : R,
    dip = Math.acos(clamp(re / (re + Math.max(F.airAlt || F.alt, 1)), -1, 1));
  const hidden = fly ? dot(d, F.airUp || F.U) < -Math.sin(dip) + 0.01 : !!pick(px, py);
  return best && !hidden ? best.key : null;
}

// The trip takes 4.2 s, plus 1.2 s of backing off at the other end.
// K1, K2, K3 cut it into wind up, kick, cruise and braking
const T_HYPER = 4200,
  T_OUT = 1200,
  K1 = 0.16,
  K2 = 0.24,
  K3 = 0.74;
// Starts the flight to another dimension
function travelTo(key) {
  if (travel || key === dimKey || !WORLDS[key] || !DIMS[key]) return;
  // the flat map has no sky to fly through. It just switches and stays over the same spot
  if (shape === 'flat') {
    const fx = xOf(cam.lon) / W,
      fz = wrapZ(zOf(cam.lat) - ZEQ0) / H,
      kd = cam.dist / R;
    if (fly) flyExit();
    spin = null;
    glide = null;
    anim = null;
    hoverBody = null;
    tipUi(null);
    switchWorld(key);
    cam.lon = lonOf(fx * W);
    cam.lat = latOf(ZEQ0 + fz * H);
    cam.dist = cam.goal = clamp(kd * R, MIN_DIST, MAX_DIST);
    dimUi();
    dirty = true;
    return;
  }
  spin = null;
  glide = null;
  anim = null;
  hoverBody = null;
  tipUi(null);
  frame();
  const now = performance.now(),
    b = system(now).bodies.find((x) => x.key === key);
  if (!b) return;
  const dirG = skyToGlobe(b.dir),
    turn = Math.acos(clamp(-dot(F.back, dirG), -1, 1));
  travel = {
    from: dimKey,
    to: key,
    t0: now,
    tAim: 420 + (780 * turn) / PI,
    phase: 'aim',
    q: 0,
    fwd: 0,
    whole: 0,
    k: 0,
    run: 0,
    flash: 0,
    vig: 0,
    fov: 1,
    dirG,
    dirS: b.dir,
    last: now,
    tan0: fly ? TAN_FLY : 0,
    tanK: 0,
  };
  if (fly) {
    flyKeys.clear();
    flyStick = flyLook = null;
    flyVert = 0;
    $('flyHint').hidden = true;
  }
  dimUi();
  dirty = true;
}
function skyToGlobe(d) {
  return add(add(mul(F.sc[0], d[0]), mul(F.sc[1], d[1])), mul(F.sc[2], d[2]));
}

/*
 * What the trip looks like at k (0 to 1)
 *   p        how much of the way is done
 *   fov      stretches the view
 *   run      moves the tunnel streaks
 *   flashes  two of them, they hide the rough spots
 */
function flight(k) {
  let p, speed, fov, run, vig;
  if (k < K1) {
    const u = k / K1,
      e = u * u * (3 - 2 * u);
    p = 0.004 * u * u;
    speed = 0.06 + 0.24 * u;
    fov = 1 - 0.14 * e;
    run = -1.1 * u;
    vig = 0.65 * e;
  } else if (k < K2) {
    const u = (k - K1) / (K2 - K1),
      e = 1 - (1 - u) ** 3;
    p = 0.004 + 0.026 * u * u * u;
    speed = 0.3 + 0.7 * e;
    fov = 0.86 + 1.74 * e;
    run = -1.1 + 8.6 * e;
    vig = 0.65 - 0.4 * e;
  } else if (k < K3) {
    const u = (k - K2) / (K3 - K2);
    p = 0.03 + 0.77 * u;
    speed = 1;
    fov = 2.6 + 0.07 * Math.sin(u * 3 * PI);
    run = 7.5;
    vig = 0.25;
  } else {
    const u = (k - K3) / (1 - K3),
      d = (1 - u) * (1 - u);
    p = 0.8 + 0.2 * (1 - d);
    speed = 0.1 + 0.9 * d;
    fov = 0.94 + 1.66 * (1 - u) ** 3;
    run = 0.25 + 7.25 * d;
    vig = 0.25 * (1 - u);
  }
  const bump = (c, w, a) => a * Math.exp(-(((k - c) / w) ** 2));
  return { p, speed, fov, run, vig, flash: Math.min(1, bump(K2 - 0.012, 0.022, 0.9) + bump(K3 + 0.012, 0.03, 0.55)) };
}
function travelStep(now) {
  const dt = Math.min(0.1, (now - travel.last) / 1000);
  travel.last = now;
  // phases are aim, hyper, out. This is out, backing off in the new dimension
  if (travel.phase === 'out') {
    const k = clamp((now - travel.t2) / T_OUT, 0, 1),
      e = 1 - (1 - k) ** 3;
    cam.dist = cam.goal = travel.d1 + (homeD() - travel.d1) * e;
    travel.k = 0.1 * (1 - k);
    travel.fov = 1 - 0.06 * (1 - Math.min(1, k * 3)) ** 2;
    travel.flash = 0;
    travel.vig = 0;
    travel.run += dt * 0.25;
    dirty = true;
    if (k >= 1) {
      travel = null;
      dimUi();
    }
    return;
  }
  if (travel.phase === 'aim') {
    const k = clamp((now - travel.t0) / travel.tAim, 0, 1);
    travel.q = k * k * (3 - 2 * k);
    travel.k = 0.06 * travel.q;
    travel.run += dt * 0.25;
    if (k >= 1) {
      travel.q = 1;
      frame();
      const t = system(now).bodies.find((x) => x.key === travel.to);
      travel.dirG = travel.path = skyToGlobe(t.dir);
      travel.dirS = t.dir;
      travel.whole = Math.max(0, t.dist - bodyR(travel.to) * sceneK() * 5.6);
      travel.phase = 'hyper';
      travel.t1 = now;
    }
  } else {
    const k = clamp((now - travel.t1) / T_HYPER, 0, 1),
      f = flight(k);
    travel.tanK = smooth(K2, 0.7, k);
    travel.k = f.speed;
    travel.fov = f.fov;
    travel.flash = f.flash;
    travel.vig = f.vig;
    travel.run += dt * f.run;
    // the world gets swapped right in the middle of the second flash, nobody sees it happen
    if (!travel.over && k >= K3 + 0.012) changeOver(now, f.p);
    if (travel.over) {
      cam.dist = cam.goal = Math.max(homeD(), travel.over.d - (f.p - travel.over.p) * travel.whole);
      travel.fwd = 0;
    } else travel.fwd = f.p * travel.whole;
    if (k >= 1) arrived(now);
  }
  dirty = true;
}

function arrived(now) {
  if (!travel.over) changeOver(now, 1);
  travel.d1 = Math.max(homeD(), cam.dist);
  travel.phase = 'out';
  travel.t2 = now;
  travel.dirG = null;
  travel.fwd = 0;
  travel.q = 0;
  travel.fov = 0.94;
  travel.flash = 0;
  travel.vig = 0;
  travel.tanK = 1;
}

// Swaps the dimension in mid flight. The camera comes out above the side of the new
// planet that was facing it, turned so north is where it was on screen
function changeOver(now, pAt) {
  frame();
  const sysNow = system(now),
    b = sysNow.bodies.find((x) => x.key === travel.to),
    M = bodyFrame(b.sun, travel.to, sysNow.up),
    toB = (v) => [dot(M[0], v), dot(M[1], v), dot(M[2], v)];
  const p = norm(toB(mul(b.dir, -1))),
    lon = Math.atan2(p[0], p[2]),
    lat = Math.asin(clamp(p[1], -1, 1));
  const N = enu(lon, lat).N,
    Ns = add(add(mul(M[0], N[0]), mul(M[1], N[1])), mul(M[2], N[2])),
    Ng = skyToGlobe(Ns);
  const heading = Math.atan2(-dot(Ng, F.right), dot(Ng, F.up)),
    key = travel.to,
    dist = b.dist;
  travel.dirG = travel.dirS = travel.path = null;
  travel.fwd = 0;
  travel.q = 0;
  if (fly) {
    fly = null;
    flyKeys.clear();
    flyStick = flyLook = null;
    flyVert = 0;
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    if (flyFull) fsLeave();
    flyFull = false;
    flyUi();
    for (const id of ['cx', 'cy', 'cz']) txt($(id), '-');
  }
  switchWorld(key);
  travel.over = { d: Math.max(homeD(), dist - R), p: pAt };
  cam.lon = lon;
  cam.lat = clamp(lat, -PI / 2 + 0.0015, PI / 2 - 0.0015);
  cam.heading = heading;
  cam.tilt = 0;
  cam.dist = cam.goal = travel.over.d;
  cam.groundY = SEA;
  const fw = WORLDS[key];
  // a free world has just the one mapped spot, always land on its middle
  if (fw && fw.free) {
    const md = fw.look || midOf(key);
    cam.lon = lonOf(md[0]);
    cam.lat = latOf(md[1]);
    cam.heading = 0;
  }
}
function drawWarp() {
  if (!travel || travel.k <= 0.001) return;
  const u = warpProg.u;
  gl.useProgram(warpProg.p);
  gl.bindVertexArray(quad);
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.uniform2f(u.uTan, TANY * F.aspect, TANY);
  gl.uniform1f(u.uK, travel.k);
  gl.uniform1f(u.uFlash, travel.flash || 0);
  gl.uniform1f(u.uVig, travel.vig || 0);
  gl.uniform1f(u.uPhase, travel.run);
  gl.uniform3fv(u.uCol, DIMS[travel.to].warp);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.disable(gl.BLEND);
  gl.enable(gl.DEPTH_TEST);
}

// Throws out everything of the old dimension (tiles, voxels, shadows, index) and starts
// loading the new one. worldGen goes up, so answers still on their way get ignored
function switchWorld(key, at) {
  spaceNow = null;
  worldGen++;
  for (const t of tiles.values())
    if (t.texA) {
      gl.deleteTexture(t.texA);
      gl.deleteTexture(t.texB);
      gl.deleteTexture(t.texS);
    }
  tiles.clear();
  has.length = 0;
  hasFree = null;
  uploads.length = 0;
  drawList = [];
  wanted = [];
  for (const p of vox.values())
    if (p.vao) {
      gl.deleteVertexArray(p.vao);
      gl.deleteBuffer(p.vbo);
    }
  vox.clear();
  splitMemo.clear();
  voxBytes = 0;
  voxDraw = [];
  covKey = '';
  shadowReset();
  indexV = 0;
  baseV = null;
  regionCount = 0;
  setWorld(key);
  setMaxDist();
  ZEQ = ZEQ0 = zeqOf[key] ?? WORLDS[key].zeq ?? 0;
  eqS = null;
  base = baseOf[key] || null;
  baseTex = base ? base.tex : baseDefault;
  if (at) {
    cam.lon = lonOf(wrapX(at[0]));
    cam.lat = clamp(latOf(wrapZ(at[1])), -PI / 2 + 0.0015, PI / 2 - 0.0015);
    cam.heading = 0;
    cam.tilt = 0;
    cam.groundY = SEA;
  }
  livePlayers();
  loadIndex();
  if (!baseOf[key]) loadBase(key);
  try {
    localStorage.setItem('dim', key);
  } catch (e) {}
  brandUi();
  dimUi();
}
function dimUi() {
  for (const k of Object.keys(DIMS)) {
    const b = $('dim-' + k);
    if (!b) continue;
    b.hidden = !WORLDS[k];
    b.classList.toggle('on', (travel ? travel.to : dimKey) === k);
  }
}
function tipUi(key, px, py) {
  const el = $('bodyTip');
  if (!el) return;
  if (!key) {
    el.hidden = true;
    canvas.classList.remove('body');
    return;
  }
  el.hidden = false;
  txt(el, DIMS[key] ? DIMS[key].name : SKY_NAMES[key]);
  el.style.left = px + 14 + 'px';
  el.style.top = py + 14 + 'px';
  canvas.classList.toggle('body', !!DIMS[key]);
}

const markEls = {};

let hudAt = 0,
  hudList = [],
  hudEdge = [8, 8, 8, 8];
// where the UI panels are, so planet markers can stay out of them (measured every 500 ms)
function hudBoxes() {
  const now = performance.now();
  if (now - hudAt < 500) return hudList;
  hudAt = now;
  hudList = [];
  for (const id of ['brand', 'dims', 'tools', 'coords', 'time', 'load', 'flyHint']) {
    const el = $(id);
    if (!el || el.hidden) continue;
    const r = el.getBoundingClientRect();
    if (r.width) hudList.push([r.left - 6, r.top - 6, r.right + 6, r.bottom + 6]);
  }
  const at = (id, p) => {
    const el = $(id),
      v = el ? parseFloat(getComputedStyle(el)[p]) : NaN;
    return Math.max(8, (v > 0 ? v : 12) - 4);
  };
  hudEdge = [
    at('brand', 'left'),
    at('brand', 'top'),
    at('tools', 'right'),
    at(fly && touchScreen() ? 'flyHint' : 'time', 'bottom'),
  ];
  return hudList;
}

// markers at the screen edge for planets that are off screen. A click on one flies there
function marksUi(sys) {
  const show = bodiesShown() && !travel && !fly && !(F && F.flatS),
    w = canvas.clientWidth,
    h = canvas.clientHeight,
    cx = w / 2,
    cy = h / 2,
    placed = [];
  const list = RING.map((k) => ({
    k,
    b: show && sys.bodies.find((x) => x.key === k),
    name: DIMS[k] && DIMS[k].name,
    col: DIMS[k] && `rgb(${DIMS[k].rim.map((c) => Math.round(c * 255)).join(',')})`,
    go: true,
  }));
  for (const it of list) {
    const k = it.k,
      b = it.b;
    let el = markEls[k];
    if (!b) {
      if (el) el.hidden = true;
      continue;
    }
    const s = skyToScreen(b.dir),
      g = skyToGlobe(b.dir),
      v = toView(g);
    if (s && s[0] > 8 && s[0] < w - 8 && s[1] > 8 && s[1] < h - 8) {
      if (el) el.hidden = true;
      continue;
    }
    if (!el) {
      el = markEls[k] = document.createElement('div');
      el.className = it.go ? 'pmark' : 'pmark sky';
      el.innerHTML = '<i></i><span></span>';
      el.style.setProperty('--c', it.col);
      if (it.go) el.onclick = () => travelTo(k);
      $('players').appendChild(el);
      txt(el.lastChild, it.name);
    }
    let dx = v[0],
      dy = -v[1];
    const l = Math.hypot(dx, dy) || 1;
    dx /= l;
    dy /= l;
    el.hidden = false;
    const hw = el.offsetWidth / 2,
      hh = el.offsetHeight / 2,
      vw = el.clientWidth / 2,
      vh = el.clientHeight / 2;
    let t = Math.min(
      (cx - vw - (dx > 0 ? 64 : 12)) / Math.abs(dx || 1e-6),
      (cy - vh - (dy > 0 ? 130 : 92)) / Math.abs(dy || 1e-6),
    );
    let px = cx + dx * t,
      py = cy + dy * t;
    // small screens are crowded, a marker has to dodge the panels AND the other markers there
    if (Math.min(w, h) < 600) {
      const boxes = hudBoxes(),
        [eL, eT, eR, eB] = hudEdge,
        box = (x, y) =>
          y - vh < eT ||
          y + vh > h - eB ||
          x - vw < eL ||
          x + vw > w - eR ||
          boxes.some((q) => x + vw > q[0] && x - vw < q[2] && y + vh > q[1] && y - vh < q[3]);
      const tag = (x, y) =>
        placed.find((q) => Math.abs(q[0] - x) < q[2] + hw + 5.99 && Math.abs(q[1] - y) < q[3] + hh + 3.99);
      t = Math.min(
        (cx - vw - (dx > 0 ? eR : eL)) / Math.abs(dx || 1e-6),
        (cy - vh - (dy > 0 ? eB : eT)) / Math.abs(dy || 1e-6),
      );
      while (t > 24 && box(cx + dx * t, cy + dy * t)) t -= 4;
      px = cx + dx * t;
      py = cy + dy * t;
      const q = tag(px, py);
      if (q) {
        const under = q[1] + q[3] + hh + 4,
          over = q[1] - q[3] - hh - 4;
        if (!box(px, under) && !tag(px, under)) py = under;
        else if (!box(px, over) && !tag(px, over)) py = over;
        else {
          while (t > 24 && (box(cx + dx * t, cy + dy * t) || tag(cx + dx * t, cy + dy * t))) t -= 4;
          px = cx + dx * t;
          py = cy + dy * t;
        }
      }
    } else
      for (const q of placed)
        if (Math.abs(q[0] - px) < q[2] + hw + 6 && Math.abs(q[1] - py) < q[3] + hh + 4) py = q[1] + q[3] + hh + 4;
    placed.push([px, py, hw, hh]);
    el.style.left = Math.round(px) + 'px';
    el.style.top = Math.round(py) + 'px';
    el.firstChild.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
  }
}

let drawList = [],
  wanted = [];

// ---------- which tiles to draw (finer ones near the camera) ----------
function select() {
  drawList = [];
  wanted = [];
  const tanX = TANY * F.aspect,
    kx = Math.hypot(1, tanX),
    ky = Math.hypot(1, TANY);
  // coarser tiles when render scale is down, the net is slow or memory is short. LIMIT caps the count
  const coarse = (1 + (1 - QUAL.scale) * 1.6) * (NET_SLOW ? 1.5 : 1) * (LOW_MEM ? 1.25 : 1);
  const LIMIT = Math.round(260 / coarse),
    FINE = 1.15 * coarse * (PHONE ? 1.5 : 1);
  // adds a tile if its on screen. One that the pole line runs through is drawn as two parts
  const add = (L, tx, tz, part) => {
    const size = TILE << L,
      dLon = (size / W) * 2 * PI,
      dLat = (size / H) * PI;
    const z0 = tz * size - H / 2,
      zc = z0 + size / 2,
      pole = wrapZ(ZEQ - H / 2),
      cut = F.flat < 1 && pole > z0 && pole < z0 + size;
    if (cut && !part) {
      add(L, tx, tz, 1);
      add(L, tx, tz, 2);
      return;
    }
    if (part && !cut) {
      if ((zc < pole ? 1 : 2) !== part) return;
      part = 0;
    }
    const lon0 = (((tx + 0.5) * size) / W - 0.5) * 2 * PI,
      lat0 = part === 1 ? -PI / 2 + ((pole - zc) / H) * PI : part === 2 ? PI / 2 - ((zc - pole) / H) * PI : latOf(zc);
    const lim = part === 1 ? [-PI / 2 - lat0, 10] : part === 2 ? [-10, PI / 2 - lat0] : [-10, 10];
    const b = enu(lon0, lat0),
      angR = 0.5 * Math.hypot(dLon * Math.cos(Math.max(0, Math.abs(lat0) - dLat / 2)), dLat);
    let dist;
    // Close up, on the bent map. The box around the tile goes from y -64 to 512, its 8
    // corners + the 4 points nearest the camera are checked. All off the same edge = gone
    const flatDist = () => {
      let dist;
      const half = size / 2,
        cx = wrapX((tx + 0.5) * size - W / 2 - F.tx),
        cn = -wrapZ((tz + 0.5) * size - H / 2 - F.tz),
        m = F.rotT,
        t = F.tv;
      if (Math.hypot(cx, cn) - half * 1.42 > F.bendHorizon) return -1;
      const PAD = 48,
        mx = F.oh * F.aspect,
        my = F.oh;
      let out = 31;
      const nx = clamp(0, cx - half, cx + half),
        nn = clamp(0, cn - half, cn + half),
        qx = clamp(F.camF[0], cx - half, cx + half),
        qn = clamp(F.camF[1], cn - half, cn + half);
      for (let k = 0; k < 12 && out; k++) {
        const [fx, fn, hh] =
          k < 8
            ? bent(cx + (k & 1 ? half : -half), cn + (k & 2 ? half : -half), k & 4 ? 449 : -127)
            : k < 10
              ? bent(nx, nn, k & 1 ? 449 : -127)
              : bent(qx, qn, k & 1 ? 449 : -127);
        const v0 = t[0] + m[0] * fx + m[3] * fn + m[6] * hh,
          v1 = t[1] + m[1] * fx + m[4] * fn + m[7] * hh,
          v2 = t[2] + m[2] * fx + m[5] * fn + m[8] * hh;
        out &= F.ortho
          ? (v2 > PAD ? 1 : 0) |
            (v0 > mx + PAD ? 2 : 0) |
            (v0 < -mx - PAD ? 4 : 0) |
            (v1 > my + PAD ? 8 : 0) |
            (v1 < -my - PAD ? 16 : 0)
          : (v2 > PAD ? 1 : 0) |
            (v0 + v2 * tanX > PAD * kx ? 2 : 0) |
            (-v0 + v2 * tanX > PAD * kx ? 4 : 0) |
            (v1 + v2 * TANY > PAD * ky ? 8 : 0) |
            (-v1 + v2 * TANY > PAD * ky ? 16 : 0);
      }
      if (out) return -1;
      const ex = Math.max(Math.abs(cx - F.camF[0]) - half, 0),
        en = Math.max(Math.abs(cn - F.camF[1]) - half, 0);
      dist = Math.max(F.ortho ? 0 : Math.hypot(ex, en, F.alt * 0.9), F.alt * 0.9, 8);
      return dist;
    };
    // on the globe. A ball around the tile is checked against the horizon and the screen edges
    const blendDist = () => {
      let dist;
      if (F.cube <= 0 && F.flat <= 0 && Math.acos(clamp(dot(b.U, F.eyeDir), -1, 1)) - angR > F.horizon) return -1;
      if (
        F.cube <= 0 &&
        F.flat > 0 &&
        Math.hypot(wrapX((tx + 0.5) * size - W / 2 - F.tx), wrapZ((tz + 0.5) * size - H / 2 - F.tz)) - size * 0.71 >
          F.bendHorizon
      )
        return -1;
      const p = mul(b.U, rOf(b.U)),
        rg = 2 * R * Math.sin(Math.min(angR, PI) / 2) * (1 + 0.5 * F.cube) + 450;
      const c =
        F.flat > 0 && !part
          ? toViewBlock((tx + 0.5) * size - W / 2, SEA, (tz + 0.5) * size - H / 2)
          : toView(sub(p, F.eye));
      const r = F.flat > 0 && !part ? rg * (1 - F.flat) + (size * 0.75 + 450) * F.flat : rg;
      if (F.cube > 0 && angR < 0.2) {
        const a = b.U.map(Math.abs),
          k = a[0] >= a[1] && a[0] >= a[2] ? 0 : a[1] >= a[2] ? 1 : 2;
        if (Math.sign(b.U[k]) * (F.eye[k] - p[k]) < -(r + 40000 * F.flat)) return -1;
      }
      if (c[2] > r) return -1;
      if ((Math.abs(c[0]) + c[2] * tanX) / kx > r || (Math.abs(c[1]) + c[2] * TANY) / ky > r) return -1;
      dist = Math.max(len(c) - r, F.alt * 0.9, 8);
      return dist;
    };
    if (F.flat >= 1) {
      dist = flatDist();
      if (dist < 0) return;
    } else if (L < MAXL - 1 || bigTop) {
      dist = blendDist();
      if (F.dis > 0) {
        const fd = flatDist();
        dist = dist < 0 ? fd : fd < 0 ? dist : Math.min(dist, fd);
      }
      if (dist < 0) return;
    } else dist = Math.max(F.alt, 8);
    // px = screen pixels per texel of this tile. Thats what decides the split
    const data = hasData(L, tx, tz),
      px = ((1 << L) * F.focal) / dist;
    drawList.push({
      L,
      tx,
      tz,
      lon0,
      lat0,
      dLon,
      dLat,
      b,
      size,
      data,
      dist,
      lim,
      part: part || 0,
      px: L > 0 && (data || L > 4) ? px : 0,
    });
  };
  if (hasFree) {
    const size = TILE << MAXL,
      nr = RX >> MAXL,
      rad =
        (F.globe[3] > 0
          ? Math.hypot(F.globe[0], F.globe[1]) + aziP() * (F.globe[2] > 1.5 ? 2.5 : 1)
          : Math.min(F.bendHorizon || 1e9, 2 * aziP())) + size;
    const x0 = Math.floor((F.tx + W / 2 - rad) / size),
      x1 = Math.floor((F.tx + W / 2 + rad) / size),
      z0 = Math.floor((F.tz + H / 2 - rad) / size),
      z1 = Math.floor((F.tz + H / 2 + rad) / size);
    for (let tz = Math.max(0, z0); tz <= Math.min(nr - 1, z1); tz++)
      for (let tx = Math.max(0, x0); tx <= Math.min(nr - 1, x1); tx++) add(MAXL, tx, tz);
  } else for (let tz = 0; tz < RZ >> MAXL; tz++) for (let tx = 0; tx < RX >> MAXL; tx++) add(MAXL, tx, tz);
  /*
   * Starts with the coarsest tiles. Then the blurriest one is swapped for its
   * 4 children, over and over, until all are sharp enough or the limit is hit.
   */
  while (drawList.length + 3 <= LIMIT) {
    let best = -1,
      bp = FINE;
    for (let i = 0; i < drawList.length; i++)
      if (drawList[i].px > bp) {
        bp = drawList[i].px;
        best = i;
      }
    if (best < 0) break;
    const e = drawList[best];
    drawList[best] = drawList[drawList.length - 1];
    drawList.pop();
    for (let q = 0; q < 4; q++) add(e.L - 1, e.tx * 2 + (q & 1), e.tz * 2 + (q >> 1), e.part);
  }
  for (const d of drawList) if (d.data) wanted.push({ L: d.L, tx: d.tx, tz: d.tz, dist: d.dist });
  // the whole coarsest level is always requested, everything else falls back on it.
  // Not when its big (bigTop), then its tiles wait in the queue below like all the others
  if (hasFree) {
    for (const i of hasFree[MAXL]) request(MAXL, i % (RX >> MAXL), Math.floor(i / (RX >> MAXL)));
  } else if (!bigTop)
    for (let tz = 0; tz < RZ >> MAXL; tz++)
      for (let tx = 0; tx < RX >> MAXL; tx++) if (hasData(MAXL, tx, tz)) request(MAXL, tx, tz);
  wanted.sort((a, b) => a.dist - b.dist);
  const now = performance.now();
  for (const w of wanted) {
    if (loading >= 6) break;
    const t = tiles.get(key(w.L, w.tx, w.tz));
    if (!t) request(w.L, w.tx, w.tz);
    else if (t.state === 'error' && now > t.retry) {
      tiles.delete(key(w.L, w.tx, w.tz));
      request(w.L, w.tx, w.tz);
    }
  }
}

/*
 * Post processing, 4 modes in one shader
 *   pick out the bright parts
 *   blur them (bloom)
 *   smear them away from the sun (rays)
 *   put it all together, with a vignette
 */
const POST_FS = `#version 300 es
precision highp float;
in vec2 vNdc; out vec4 o;
uniform sampler2D uTex, uBloom, uRays; uniform float uMode, uRaysK, uBloomK, uHue; uniform vec2 uPx, uSunUv;
vec3 shine(vec3 c) {
  float l = mix(dot(c, vec3(0.30, 0.55, 0.15)), max(c.r, max(c.g, c.b)), uHue);
  return c * smoothstep(0.86, 1.0, l);
}
void main() {
  vec2 uv = vNdc * 0.5 + 0.5;
  if (uMode < 0.5) {
    vec3 c = shine(texture(uTex, uv + vec2(-uPx.x, -uPx.y)).rgb) + shine(texture(uTex, uv + vec2(uPx.x, -uPx.y)).rgb)
        + shine(texture(uTex, uv + vec2(-uPx.x, uPx.y)).rgb) + shine(texture(uTex, uv + uPx).rgb);
    o = vec4(c * 0.25, 1.0);
  } else if (uMode < 1.5) {
    vec3 c = texture(uTex, uv).rgb * 0.227;
    c += (texture(uTex, uv + uPx * 1.385).rgb + texture(uTex, uv - uPx * 1.385).rgb) * 0.316;
    c += (texture(uTex, uv + uPx * 3.231).rgb + texture(uTex, uv - uPx * 3.231).rgb) * 0.070;
    o = vec4(c, 1.0);
  } else if (uMode < 2.5) {
    vec2 d = (uv - uSunUv) / 26.0, p = uv; vec3 c = vec3(0.0); float w = 1.0;
    for (int i = 0; i < 26; i++) { p -= d; c += texture(uTex, p).rgb * w; w *= 0.93; }
    o = vec4(c / 12.0, 1.0);
  } else {
    vec3 c = texture(uTex, uv).rgb + texture(uBloom, uv).rgb * uBloomK + texture(uRays, uv).rgb * uRaysK;
    float m = max(c.r, max(c.g, c.b));
    c = mix(mix(c, 0.82 + 0.18 * (1.0 - exp(-(c - 0.82) / 0.18)), step(0.82, c)), c
        * (m > 0.82 ? (0.82 + 0.18 * (1.0 - exp(-(m - 0.82) / 0.18))) / m : 1.0), uHue);
    float l = dot(c, vec3(0.30, 0.55, 0.15));
    c = mix(vec3(l), c, 1.07); c += (c - 0.5) * 0.05 * (1.0 - abs(c - 0.5) * 2.0);
    c *= 1.0 - 0.13 * pow(length(vNdc * vec2(0.92, 1.0)), 2.6);
    o = vec4(c, 1.0);
  }
}`;
const postProg = program(SKY_VS, POST_FS);
const post = { w: 0, h: 0, ok: false, ms: null, res: null, tex: null, q: [] };
let fancyOn = true;
try {
  const v = localStorage.getItem('fancy');
  if (v === '0') fancyOn = false;
  else if (v === '1') fancyOn = true;
} catch (e) {}
const potatoUi = () => {
  const b = $('potato');
  if (b) {
    b.classList.toggle('on', potato);
    b.title = potato ? 'Potato mode: on' : 'Potato mode: off';
  }
};
if ($('potato'))
  $('potato').onclick = () => {
    potato = !potato;
    try {
      localStorage.setItem('potato', potato ? '1' : '0');
    } catch (e) {}
    potatoUi();
    shadowReset();
    dirty = true;
    potatoTipHide();
  };
potatoUi();

const cloudsUi = () => {
  const b = $('clouds');
  if (b) {
    b.classList.toggle('on', cloudsOn);
    b.title = cloudsOn ? 'Clouds: on' : 'Clouds: off';
  }
};
if ($('clouds'))
  $('clouds').onclick = () => {
    cloudsOn = !cloudsOn;
    try {
      localStorage.setItem('clouds', cloudsOn ? '1' : '0');
    } catch (e) {}
    cloudsUi();
    shadowReset();
    dirty = true;
  };
cloudsUi();
loadLights();

// pxPic, pxSvg and compassI are in index.html. They draw the buttons before this script has loaded

function potatoTip(force, ms) {
  if (!force && (potato || potatoTip.done || travel)) return;
  potatoTip.done = true;
  if (!force)
    try {
      if (localStorage.getItem('potatoTip')) return;
      localStorage.setItem('potatoTip', '1');
    } catch (e) {}
  const el = $('potatoTip'),
    b = $('potato');
  if (!el || !b || !b.offsetWidth) return;
  const r = b.getBoundingClientRect();
  el.hidden = false;
  el.style.top = Math.round(r.top + r.height / 2) + 'px';
  el.style.right = Math.round(document.documentElement.clientWidth - r.left + 8) + 'px';
  clearTimeout(potatoTip.t);
  potatoTip.t = setTimeout(potatoTipHide, ms || 12000);
}
function potatoTipHide() {
  const el = $('potatoTip');
  if (el) el.hidden = true;
  clearTimeout(potatoTip.t);
}
if ($('potatoTip'))
  $('potatoTip').addEventListener('click', () => {
    potatoTipHide();
    if (!potato) $('potato').onclick();
  });
addEventListener('resize', potatoTipHide);
let mainFbo = null;

// copy of the depth after the solid stuff, for the see-through pass. Off if the GPU refuses
const SOLIDZ_UNIT = 4;
let solidZBad = false,
  solidZTry = 0;
function solidZCopy() {
  if (!mainFbo || mainFbo !== post.ms || !post.zFbo || solidZBad) return false;
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, post.ms);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, post.zFbo);
  gl.blitFramebuffer(0, 0, post.w, post.h, 0, 0, post.w, post.h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
  if (solidZTry < 3) {
    solidZTry++;
    if (gl.getError() !== gl.NO_ERROR) solidZBad = true;
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, mainFbo);
  gl.activeTexture(gl.TEXTURE0 + SOLIDZ_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, post.zTex);
  gl.activeTexture(gl.TEXTURE0);
  return !solidZBad;
}
// buffers for the fancy path, up to 4x multisampled. Bloom and rays work at quarter size
function postSize(w, h) {
  if (post.w === w && post.h === h) return post.ok;
  for (const x of [post.ms, post.res, post.zFbo, ...post.q.map((q) => q.fbo)]) if (x) gl.deleteFramebuffer(x);
  for (const x of [post.tex, post.zTex, ...post.q.map((q) => q.tex)]) if (x) gl.deleteTexture(x);
  for (const x of [post.rbC, post.rbD]) if (x) gl.deleteRenderbuffer(x);
  post.w = w;
  post.h = h;
  post.q = [];
  const n = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) || 1);
  post.ms = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, post.ms);
  post.rbC = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, post.rbC);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, n, gl.RGBA8, w, h);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, post.rbC);
  post.rbD = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, post.rbD);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, n, gl.DEPTH_COMPONENT24, w, h);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, post.rbD);
  let ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  const target = (tw, th) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    ok = ok && gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    return { tex, fbo, w: tw, h: th };
  };
  const r = target(w, h);
  post.res = r.fbo;
  post.tex = r.tex;
  {
    post.zTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, post.zTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    post.zFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, post.zFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, post.zTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(post.zFbo);
      post.zFbo = null;
    }
    solidZBad = false;
    solidZTry = 0;
  }
  const qw = Math.max(2, w >> 2),
    qh = Math.max(2, h >> 2);
  for (let i = 0; i < 3; i++) post.q.push(target(qw, qh));
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  post.ok = ok;
  return ok;
}

function postDraw() {
  const u = postProg.u,
    w = post.w,
    h = post.h,
    [A, B, C] = post.q;
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, post.ms);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, post.res);
  gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.disable(gl.DEPTH_TEST);
  gl.depthMask(false);
  gl.disable(gl.BLEND);
  gl.disable(gl.CULL_FACE);
  gl.useProgram(postProg.p);
  gl.bindVertexArray(quad);
  gl.uniform1i(u.uTex, 0);
  gl.uniform1i(u.uBloom, 1);
  gl.uniform1i(u.uRays, 2);
  gl.uniform1f(u.uHue, F.atmK || 0);
  const pass = (to, from, mode, px, py) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.fbo : null);
    gl.viewport(0, 0, to ? to.w : w, to ? to.h : h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, from);
    gl.uniform1f(u.uMode, mode);
    gl.uniform2f(u.uPx, px, py);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  // bright parts go into A, then two rounds of blur ping pong with B (the second one wider)
  pass(A, post.tex, 0, 1 / w, 1 / h);
  pass(B, A.tex, 1, 1 / A.w, 0);
  pass(A, B.tex, 1, 0, 1 / A.h);
  pass(B, A.tex, 1, 2.2 / A.w, 0);
  pass(A, B.tex, 1, 0, 2.2 / A.h);
  let raysK = 0,
    su = [0.5, 0.5];
  if (lastSky.sun && lastSky.sun.show > 0) {
    const p = skyToScreen(lastSky.sun.dir);
    if (p) {
      su = [p[0] / canvas.clientWidth, 1 - p[1] / canvas.clientHeight];
      raysK =
        (0.42 - 0.24 * F.day * F.skyMix) *
        F.skyMix *
        lastSky.sun.show *
        (1 - smooth(0.55, 1.1, Math.hypot(su[0] - 0.5, su[1] - 0.5)));
    }
  }
  if (raysK > 0.01) {
    gl.uniform2f(u.uSunUv, su[0], su[1]);
    pass(C, A.tex, 2, 0, 0);
  }
  gl.uniform1f(u.uRaysK, raysK > 0.01 ? raysK : 0);
  gl.uniform1f(u.uBloomK, 0.75 - 0.5 * F.day * F.skyMix);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, A.tex);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, C.tex);
  pass(null, post.tex, 3, 0, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.depthMask(true);
}
let fogNow = null;
// One whole frame, from the sky in the back to the post effects at the end
function draw() {
  flushMips();
  freeTick();
  const LP = landProgs(),
    u = LP.tile.u,
    S = skyProg.u,
    dn = DIMS[dimKey].n,
    sys = system(performance.now());
  lastSys = sys;
  // clouds get baked in the overworld, and also when the overworld hangs in the sky as a planet
  if (
    cloudsOn &&
    (dn === 0 ? !(potato && F.ortho) : sys.bodies.some((b) => b.key === 'overworld' && bodySky(b).show > 0.01))
  ) {
    bakeClouds();
    if (dn === 0) makeNoise();
  }
  // fancy = the frame goes into an offscreen buffer, the post shader runs over it at the end
  const fancy = fancyOn && !potato && postSize(F.w, F.h);
  mainFbo = fancy ? post.ms : null;
  gl.bindFramebuffer(gl.FRAMEBUFFER, mainFbo);
  gl.viewport(0, 0, F.w, F.h);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  const dusk = 1 - smooth(0.08, 0.5, Math.abs(F.elev));
  const tSec = animT % 4000;
  const sunG = turnTo(F.sunLocal, skyToGlobe(sys.sun.dir), F.space, F.E),
    sunDirSky = F.sc.map((r) => dot(r, sunG));
  // Air for this frame. airAlt = height above the ground the way its drawn (bent),
  // airUp = up at the camera, airRe = radius of the ground under the air (5 R at most)
  F.sunG = sunG;
  F.airAlt = Math.max(F.eyeLen - rOf(F.eyeDir), 0);
  F.airThin = 1 - 0.72 * smooth(3 * airOf().h * R, 14 * airOf().h * R, F.airAlt);
  F.airRe =
    F.cube > 0 || F.flatS
      ? F.bendK > 0 && F.flat > 0
        ? clamp(1 / F.bendK, R * 5, R * CUBE_BALL)
        : R * 5
      : Math.min(R + (1 / F.bendK - R) * F.flat * F.flat * F.flat, R * 5);
  F.airAlt = Math.max(F.eyeLen - rOf(F.eyeDir), 0);
  F.airUp = norm(mix3(F.eyeDir, F.U, F.flat));
  const wEye = F.cube > 0 ? smooth(0.9, 1, F.flat) : F.flat;
  if (F.bendK > 0 && wEye > 0) {
    const reB = 1 / F.bendK,
      v = sub(F.eye, sub(F.tgt, mul(F.U, reB))),
      lv = len(v);
    F.airUp = norm(mix3(F.airUp, mul(v, 1 / lv), wEye));
    F.airAlt = Math.max(F.airAlt + (lv - reB - F.airAlt) * wEye, 0);
    F.airThin = 1 - 0.72 * smooth(3 * airOf().h * R, 14 * airOf().h * R, F.airAlt);
  }
  {
    const lo = airLow(airOf(), F.cube > 0 ? R + (F.airRe - R) * F.flat : F.airRe, R, dot(F.airUp, sunG));
    F.atmPK = lo.pk;
    F.atmMS = lo.ms;
    F.atmPC = lo.pc;
    F.atmK = lo.k;
    F.sunTint = sunTint();
    F.atmFW = lo.fw * (1 - smooth(0.19, 0.25, (F.sunTint.T || [0, 0, 0])[2]));
  }
  {
    const ow = !DIMS[dimKey].n && !!airOf().low,
      mus = dot(F.airUp, sunG),
      air = ow ? F.skyMix : 0;
    F.sunPhys = {
      T: F.sunTint.T || [1, 1, 1],
      w: air,
      r: sys.sun.tan * (F.cube > 0 ? 1 / 0.8 : 1) * (1 + 1.8 * F.skyMix),
      M: rowsToMat(tiltedFrame(sunDirSky)),
      cube: shape === 'cube' ? 1 : 0,
      glare: [0.06, 1.0, 0.02, 5.0],
      twi: [
        smooth(-0.03, -0.09, mus),
        smooth(-0.07, -0.14, mus),
        smooth(-0.11, -0.21, mus),
        smooth(-0.12, -0.24, mus),
        Math.pow(clamp(0.75 - 2 * mus, 0, 1), 2),
      ].map((v) => 1 + (v - 1) * air),
    };
  }
  lightLut();
  gl.activeTexture(gl.TEXTURE0 + LIGHT_UNIT);
  gl.bindTexture(gl.TEXTURE_2D, lightTex);
  gl.activeTexture(gl.TEXTURE0);
  // fog = color of the sky just above the horizon, straight ahead
  let fogCol = airLook(norm(add(F.fwd, mul(F.U, 0.05)))).L;
  fogNow = fogSamples(fogCol);
  skyNow = skyRing(fogCol);
  F.hazeHi = 0;
  if ((F.cube > 0 || F.flatS) && F.flat >= 1 && !dn) {
    const k = 1 - F.skyMix,
      hor = skyNow.hor;
    F.hazeHi = (k * 0.063) / Math.max(F.alt, 800 * SC);
    if (k > 0) {
      for (let i = 0; i < 15; i++) fogNow.cols[i] += (hor[i] - fogNow.cols[i]) * k;
      const U = F.U,
        sn = F.sunG || F.sun,
        sh = sub(sn, mul(U, dot(sn, U))),
        sl = len(sh),
        h = sl > 1e-4 ? mul(sh, 1 / sl) : F.E,
        fh = sub(F.fwd, mul(U, dot(F.fwd, U))),
        fl = len(fh);
      const a = fl > 1e-4 ? (Math.acos(clamp(dot(fh, h) / fl, -1, 1)) * 4) / PI : 0,
        i = Math.min(Math.floor(a), 3),
        t = a - i;
      fogCol = mix3(
        fogCol,
        [0, 1, 2].map((c) => hor[i * 3 + c] + (hor[(i + 1) * 3 + c] - hor[i * 3 + c]) * t),
        k,
      );
    }
  }
  // sky first, in two parts. Part 1 comes after stars and far planets and lays the air over them
  gl.disable(gl.DEPTH_TEST);
  gl.depthMask(false);
  gl.useProgram(skyProg.p);
  gl.bindVertexArray(quad);
  gl.uniformMatrix3fv(S.uV2G, false, [...F.right, ...F.up, ...F.back]);
  gl.uniform2f(S.uTan, TANY * F.aspect, TANY);
  gl.uniform3fv(S.uEye, F.eye);
  gl.uniform3fv(S.uSun, sunG);
  gl.uniform3fv(S.uSunSpace, F.sunSpace);
  gl.uniform3fv(S.uUp, F.U);
  gl.uniform1f(S.uR, R);
  gl.uniform1f(S.uSkyMix, F.skyMix);
  gl.uniform1f(S.uDay, F.day);
  gl.uniform1f(S.uDusk, dusk);
  gl.uniform1f(S.uSunSize, 0.016 + 0.03 * F.skyMix);
  gl.uniform1f(S.uRim, 1 - F.skyMix);
  gl.uniform1f(S.uHasTex, hasSprites);
  {
    const gc = F.aziCube && F.globe[3] > 0;
    gl.uniform1f(S.uCube, gc ? 1 : F.cube);
    airCubeUniforms(S, gc);
  }
  gl.uniformMatrix3fv(S.uG2S, false, F.g2s);
  gl.uniform1f(S.uDim, dn);
  gl.uniform3fv(S.uRimCol, DIMS[dimKey].rim);
  {
    const A = airOf();
    gl.uniform1f(S.uAtmPK, F.atmPK);
    gl.uniform1f(S.uAtmMS, F.atmMS);
    gl.uniform1f(S.uAtmPC, F.atmPC);
    gl.uniform1f(S.uSunLow, F.atmK * F.sunTint.vis);
    gl.uniform1f(S.uAtmH, A.h * R * F.airThin);
    gl.uniform3fv(S.uAtmR, A.r);
    gl.uniform1f(S.uAtmM, A.m);
    gl.uniform3fv(S.uAtmGlow, A.glow);
    gl.uniform1f(S.uAtmSun, A.sun);
    gl.uniform3fv(S.uAtmA, airEff(A, F.atmK).a);
    gl.uniform1f(S.uAtmExp, A.exp * (1 - 0.45 * smooth(3 * A.h * R, 14 * A.h * R, F.airAlt)));
    gl.uniform1f(S.uAirRe, F.airRe);
    gl.uniform1f(S.uSunTan, sys.sun.tan * (F.cube > 0 ? 1.25 : 1) * (1 + 1.8 * F.skyMix));
    gl.uniform1f(S.uAirFlat, F.aziCube && F.globe[3] > 0 ? 1 - F.globe[3] : F.flat);
    gl.uniform1f(S.uAirAlt, F.airAlt);
    gl.uniform3fv(S.uAirUp, F.airUp);
    const P = F.sunPhys;
    gl.uniform4f(S.uSunPhys, P.T[0], P.T[1], P.T[2], P.w);
    gl.uniform4f(S.uSunB, sunDirSky[0], sunDirSky[1], sunDirSky[2], P.r);
    gl.uniformMatrix3fv(S.uSunM, false, P.M);
    gl.uniform1f(S.uSunCube, P.cube);
    gl.uniform4fv(S.uGlare, P.glare);
    gl.uniform1f(S.uAtmFW, F.atmFW);
    gl.uniform3f(S.uTwi, P.twi[0], P.twi[1], P.twi[2]);
  }
  const xs = sys.xs,
    ys = sys.ys,
    zs = sys.zs,
    sc = F.sc,
    starRow = (a, i) => add(add(mul(a[0], xs[i]), mul(a[1], ys[i])), mul(a[2], zs[i]));
  gl.uniform1f(S.uPart, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, sunTex);
  gl.uniform1i(S.uSunTex, 0);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, moonTex);
  gl.uniform1i(S.uMoonTex, 1);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  {
    const c = F.skyRot,
      c0 = [c[0], c[1], c[2]],
      c1 = [c[3], c[4], c[5]],
      c2 = [c[6], c[7], c[8]];
    const cc = [c0, c1, c2],
      starRot = [...starRow(cc, 0), ...starRow(cc, 1), ...starRow(cc, 2)];
    const r = ROLL[dimKey] || 0,
      cr = Math.cos(r),
      sr = Math.sin(r),
      x0 = sub(mul(xs, cr), mul(ys, sr)),
      y0 = add(mul(xs, sr), mul(ys, cr)),
      z0 = zs;
    const row = (a, i) => add(add(mul(a[0], x0[i]), mul(a[1], y0[i])), mul(a[2], z0[i]));
    const mod = {
      rot: [...row(cc, 0), ...row(cc, 1), ...row(cc, 2)],
      fade: dn === 1 ? 1 - F.skyMix : F.sunPhys.twi[4],
    };
    sky.draw(
      starRot,
      [TANY * F.aspect, TANY],
      Math.max(0.8, F.h / 1000),
      dn === 1 ? 1 - F.skyMix : F.sunPhys.twi[3],
      dn === 1 ? 1 - F.skyMix : F.sunPhys.twi[0],
      mod,
    );
  }
  drawBodies(tSec, sys, sunDirSky, false);
  marksUi(sys);
  gl.useProgram(skyProg.p);
  gl.bindVertexArray(quad);
  gl.uniform1f(S.uPart, 1);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.SRC_ALPHA);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.disable(gl.BLEND);
  gl.enable(gl.DEPTH_TEST);
  gl.depthMask(true);
  gl.enable(gl.CULL_FACE);
  // terrain tiles. First everything thats the same for all of them (a looong list)
  gl.useProgram(LP.tile.p);
  gl.bindVertexArray(grid.vao);
  if (LP.potato) {
    lightmapUpdate(Math.sin(F.theta), 0.5);
    gl.activeTexture(gl.TEXTURE0 + LM_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, lmTex);
    gl.uniform1i(u.uLM, LM_UNIT);
  }
  gl.uniformMatrix4fv(u.uProj, false, F.proj);
  gl.uniform1f(u.uR, R);
  gl.uniform1f(u.uTheta, F.theta);
  gl.uniform1f(u.uSpace, F.space);
  gl.uniform1f(u.uRim, 1 - F.skyMix);
  gl.uniform1f(u.uFog, F.skyMix / (F.alt * (22 - 8 * F.flat) + 5000 - 2000 * F.flat) + (F.hazeHi || 0));
  gl.uniform3fv(u.uFogCol, fogCol);
  lightUniforms(u, fogNow);
  waterUniforms(u);
  gl.uniform1i(u.uA, 0);
  gl.uniform1i(u.uB, 1);
  gl.uniform1i(u.uBase, 2);
  gl.uniform1i(u.uS, 3);
  gl.uniform1f(u.uFlat, F.flat);
  gl.uniform1f(u.uBendK, F.aziCube ? -F.bendK : F.bendK);
  if (u.uCubeM) gl.uniformMatrix3fv(u.uCubeM, false, F.cubeM);
  globeUniforms(u);
  gl.uniform1f(u.uBendH, Math.min(F.mixD, 1e9));
  cloudUniforms(u, true);
  gl.uniform3fv(u.uTV, F.tv);
  gl.uniformMatrix3fv(u.uRotT, false, F.rotT);
  gl.uniform1f(u.uCube, F.cube);
  gl.uniformMatrix3fv(u.uViewRot, false, F.viewRot);
  gl.uniform3fv(u.uEyeV, F.eyeV);
  gl.uniform1f(u.uDim, dn);
  gl.uniform1f(u.uCrust, F.crust);
  gl.uniform1f(u.uTime, tSec);
  gl.uniform1f(u.uCut, WORLDS[dimKey].cut || 1e6);
  gl.uniform3fv(u.uRimCol, DIMS[dimKey].rim);
  gl.uniform1i(u.uCov, 4);
  gl.activeTexture(gl.TEXTURE4);
  gl.bindTexture(gl.TEXTURE_2D, covTex);
  gl.uniform3f(u.uCovO, F.tx - covOrigin[0], F.tz - covOrigin[1], voxDraw.length ? 1 : 0);
  gl.uniform3f(u.uPush, F.proj[10], F.proj[14], F.ortho ? 0 : 1.5);
  gl.uniform1f(u.uAzi, aziP() > 0 && !(F.cube > 0) && !F.flatS ? (F.aziCube ? 2 : 1) : 0);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, baseTex);
  gl.uniform4fv(u.uBaseWin, baseWin());
  {
    const lt = dimKey === 'overworld' ? lightsTex() : null;
    gl.activeTexture(gl.TEXTURE0 + LIGHTS_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, lt || emptyA);
    gl.uniform1i(u.uLights, LIGHTS_UNIT);
    gl.uniform2f(u.uLightK, lt ? 1 : 0, nightL.texel);
    gl.uniform1f(u.uAirK, 1 - Math.exp(-Math.max(F.alt, 0) / ((AIR[dimKey] || AIR.overworld).h * R)));
    // Lights are asked for again while the server isnt done with them (every 2.5 s in a
    // free world, else 30 s), and in a free world when the camera moved 16000 blocks
    {
      const fw = WORLDS.overworld && WORLDS.overworld.free,
        since = performance.now() - nightL.asked;
      if (
        (!nightL.done && since > (fw ? 2500 : 30000)) ||
        (fw &&
          dimKey === 'overworld' &&
          since > 1500 &&
          (nightL.qx === undefined || Math.abs(F.tx - nightL.qx) > 16000 || Math.abs(F.tz - nightL.qz) > 16000))
      )
        loadLights();
    }
  }
  gl.uniform2f(u.uDpLim, -10, 10);
  // cube and flat map get one giant empty tile first, so theres ground where no tiles are
  if ((F.cube > 0 || F.flatS) && F.flat >= 1 && !F.ortho) {
    const S = FAR_GROUND * SC,
      b = enu(cam.lon, cam.lat),
      rows = [F.right, F.up, F.back],
      cols = [b.E, b.N, b.U],
      m = [];
    for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) m.push(dot(rows[i], cols[j]));
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.uniformMatrix3fv(u.uRot, false, m);
    gl.uniform3fv(u.uCenter, toView(sub(mul(b.U, R), F.eye)));
    gl.uniform4f(u.uGeo, 1e-7, 1e-7, Math.sin(cam.lat), Math.cos(cam.lat));
    gl.uniform1f(u.uLat0, cam.lat);
    gl.uniform1f(u.uSkirt, 0);
    gl.uniform3f(u.uFlatC, 0, 0, S);
    gl.uniform4f(u.uWorld, (F.tx + W / 2 - S / 2) / W, (F.tz + H / 2 - S / 2) / H, S / W, S / H);
    gl.uniform4f(u.uTileF, 0, 0, 0, 1);
    gl.uniform2f(u.uTileP, 0, 0);
    gl.uniform4f(u.uBord, 0, 0, 1e9, 0);
    gl.uniform3f(u.uSunTile, dot(F.sunSpace, b.E), dot(F.sunSpace, b.N), dot(F.sunSpace, b.U));
    gl.uniformMatrix3fv(u.uEnuG, false, [...b.E, ...b.N, ...b.U]);
    gl.uniform3f(u.uUpT, dot(F.U, b.E), dot(F.U, b.N), dot(F.U, b.U));
    gl.uniform3f(u.uEastT, dot(F.E, b.E), dot(F.E, b.N), dot(F.E, b.U));
    gl.uniform1f(u.uHasTile, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, emptyA);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, emptyB);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, emptyS);
    gl.uniform4f(u.uTex, 0, 0, 0, 0);
    gl.uniform1f(u.uTexel, 1);
    gl.drawElements(gl.TRIANGLES, grid.count, gl.UNSIGNED_SHORT, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
  }
  gl.uniform2f(u.uPole, F.poleN, F.poleS);
  // Normally one pass. While the globe turns into the bent map its mode 1, and near the
  // end of that (dis) the tiles are drawn a second time, fully flat, as mode 2
  const passes =
    F.flat > 0 && F.flat < 1
      ? F.dis > 0
        ? [
            [F.flat, 1],
            [1, 2],
          ]
        : [[F.flat, 1]]
      : [[F.flat, 0]];
  for (const [passFlat, passMode] of passes) {
    gl.uniform1f(u.uFlat, passFlat);
    gl.uniform3f(u.uDis, passMode, F.dis, 0);
    for (const d of drawList) {
      const { E, N, U } = d.b,
        c = toView(sub(mul(U, R), F.eye));
      const rows = [F.right, F.up, F.back],
        cols = [E, N, U],
        m = [];
      for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) m.push(dot(rows[i], cols[j]));
      gl.uniformMatrix3fv(u.uRot, false, m);
      gl.uniform3fv(u.uCenter, c);
      gl.uniform4f(u.uGeo, d.dLon, d.dLat, Math.sin(d.lat0), Math.cos(d.lat0));
      gl.uniform1f(u.uLat0, d.lat0);
      gl.uniform2f(u.uDpLim, d.lim[0], d.lim[1]);
      gl.uniform1f(u.uSkirt, d.size * 0.03 + 24);
      if (F.flat > 0)
        gl.uniform3f(
          u.uFlatC,
          wrapX((d.tx + 0.5) * d.size - W / 2 - F.tx),
          wrapZ((d.tz + 0.5) * d.size - H / 2 - F.tz),
          d.size,
        );
      gl.uniform4f(u.uWorld, (d.tx * d.size) / W, (d.tz * d.size) / H, d.size / W, d.size / H);
      gl.uniform4fv(u.uBord, bordOf(d.tx * d.size - W / 2, d.tz * d.size - H / 2));
      tileFree(u, d.tx * d.size - W / 2, d.tz * d.size - H / 2, d.size);
      {
        const bb = WORLDS[dimKey].border;
        gl.uniform2f(u.uBord2, bb ? (bb[3] ?? bb[2]) : 1e9, bb ? bb[4] || 0 : 0);
        const P = bb && borderPoly(bb);
        if (P && u['uPoly[0]']) {
          gl.uniform2fv(
            u['uPoly[0]'],
            new Float32Array(20).map((v, i) => (i < P.length * 2 ? P[i >> 1][i & 1] : 0)),
          );
          gl.uniform1f(u.uPolyN, P.length);
        }
      }
      gl.uniform3f(u.uSunTile, dot(F.sunSpace, E), dot(F.sunSpace, N), dot(F.sunSpace, U));
      gl.uniformMatrix3fv(u.uEnuG, false, [...E, ...N, ...U]);
      gl.uniform3f(u.uUpT, dot(F.U, E), dot(F.U, N), dot(F.U, U));
      gl.uniform3f(u.uEastT, dot(F.E, E), dot(F.E, N), dot(F.E, U));
      const s = d.data ? source(d.L, d.tx, d.tz) : null;
      gl.uniform1f(u.uHasTile, s ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, s ? s.t.texA : emptyA);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, s ? s.t.texB : emptyB);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, s ? s.t.texS : emptyS);
      if (s) {
        gl.uniform4f(u.uTex, s.ox, s.oz, s.s, s.s);
        gl.uniform1f(u.uTexel, 1 << s.l);
      } else {
        gl.uniform4f(u.uTex, 0, 0, 0, 0);
        gl.uniform1f(u.uTexel, 1);
      }
      gl.drawElements(gl.TRIANGLES, grid.count, gl.UNSIGNED_SHORT, 0);
    }
  }
  gl.uniform1f(u.uFlat, F.flat);
  gl.uniform3f(u.uDis, 0, 0, 0);
  gl.disable(gl.CULL_FACE);
  // ...and everything that goes on top. DONT reorder these, most blend over whats already there
  drawVox(fogCol, LP);
  drawWall();
  drawClouds(fogCol);
  drawBodies(tSec, sys, sunDirSky, true);
  drawWarp();
  if (fancy) postDraw();
}

// the clock of the game, 64 pictures over a day from noon on. It turns as the clock in the game
// (DimensionType.timeOfDay), slower around noon than around midnight
let lastIco = -1;
function timeUi() {
  const m = Math.floor(timeMin) % 1440,
    hh = String(Math.floor(m / 60)).padStart(2, '0'),
    mm = String(m % 60).padStart(2, '0');
  txt($('clock'), hh + ':' + mm);
  const d = ((((m - 720) / 1440) % 1) + 1) % 1,
    ico = Math.round(((2 * d + 0.5 - Math.cos(d * Math.PI) / 2) / 3) * 64) % 64;
  if (ico !== lastIco) {
    lastIco = ico;
    let s = $('timeIco').querySelector('svg');
    if (!s) {
      s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      s.setAttribute('width', '33');
      s.setAttribute('height', '33');
      $('timeIco').appendChild(s);
    }
    pxSvg(s, pxPic('clock_' + String(ico).padStart(2, '0')), () => lastIco === ico);
  }
  if (document.activeElement !== $('slider') || playing) $('slider').value = m;
}
$('slider').addEventListener('input', (e) => {
  timeMin = +e.target.value;
  playing = false;
  playUi();
  dirty = true;
});
const playUi = () => {
  $('play').classList.toggle('on', playing);
  $('play').innerHTML = playing
    ? '<svg viewBox="0 0 11 11" fill="currentColor"><rect x="2" y="2" width="3" height="7"/>' +
      '<rect x="6" y="2" width="3" height="7"/></svg>'
    : '<svg viewBox="0 0 11 11" fill="currentColor"><rect x="3" y="1" width="2" height="9"/>' +
      '<rect x="5" y="2" width="2" height="7"/><rect x="7" y="4" width="2" height="3"/></svg>';
};
$('play').onclick = () => {
  playing = !playing;
  playUi();
  dirty = true;
};

// play speeds. Right half of the button = faster, left half or right click = slower
const SPEEDS = [1, 2, 4, 8, 16, 32, 64];
let speedI = 0;
try {
  speedI = Math.max(0, SPEEDS.indexOf(+localStorage.getItem('playSpeed')));
} catch (e) {}
const speedUi = () => {
  txt($('speedT'), SPEEDS[speedI] + 'x');
  $('speed').title = 'Speed ' + SPEEDS[speedI] + 'x: right half faster, left half slower';
};
const speedBy = (d, round) => {
  let i = speedI + d;
  if (i >= SPEEDS.length) i = round ? 0 : SPEEDS.length - 1;
  if (i < 0) i = round ? SPEEDS.length - 1 : 0;
  if (i === speedI) return;
  speedI = i;
  try {
    localStorage.setItem('playSpeed', SPEEDS[i]);
  } catch (e) {}
  speedUi();
  dirty = true;
};
$('speed').onclick = (e) => {
  const r = $('speed').getBoundingClientRect();
  if (e.detail === 0 || e.clientX >= r.left + r.width / 2) speedBy(1, true);
  else speedBy(-1, true);
};
$('speed').oncontextmenu = (e) => {
  e.preventDefault();
  speedBy(-1, true);
};
$('speed').addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    speedBy(e.deltaY < 0 ? 1 : -1);
  },
  { passive: false },
);

const toast = (msg) => {
  const t = $('toast');
  t.hidden = false;
  txt(t, msg);
  clearTimeout(toast.h);
  toast.h = setTimeout(() => {
    t.hidden = true;
  }, 1800);
};
let cursor = null,
  hover = null,
  touchUi = false;
const crossEl = $('cross');

// minecraft:dark_forest -> Dark Forest
const bioName = (id) =>
  id
    ? id
        .replace(/^[^:]+:/, '')
        .replace(/_/g, ' ')
        .replace(/(^| )[a-z]/g, (c) => c.toUpperCase())
    : '';
const line = (id, t) => {
  const el = $(id);
  el.hidden = !t;
  if (t) txt(el, t);
};
// coordinates and biome under the cursor (or of the camera when flying)
function coordsUi() {
  if (fly) {
    const x = Math.floor(wrapX(fly.x)),
      z = Math.floor(wrapZ(fly.z)),
      y = Math.floor(fly.y),
      t = terrainAt(x, z),
      bio = t ? t.biome : baseBiome(x, z);
    hover = { x, z, y };
    txt($('cx'), x);
    txt($('cy'), y);
    txt($('cz'), z);
    line('cb', bioName(bio));
    {
      const v = flySpeed * (fly ? flyFast() : 1);
      line(
        'cs',
        touchScreen() && performance.now() - flySpeedAt > 2000
          ? ''
          : (v < 10 ? v.toFixed(1) : Math.round(v)) + ' blocks/s',
      );
    }
    return;
  }
  if (!cursor && !touchUi) return;
  const at = cursor || [canvas.clientWidth / 2, canvas.clientHeight / 2];
  const g = pick(at[0], at[1]);
  if (!g) {
    hover = null;
    txt($('cx'), '-');
    txt($('cy'), '-');
    txt($('cz'), '-');
    line('cb', hoverBody ? (DIMS[hoverBody] ? DIMS[hoverBody].name : SKY_NAMES[hoverBody]) : 'Space');
    line('cs', '');
    return;
  }
  const x = Math.floor(wrapX(xOf(g.lon))),
    z = Math.floor(zOf(g.lat)),
    t = terrainAt(x, z),
    bio = t ? t.biome : baseBiome(x, z);
  hover = { x, z, y: t ? t.y : null };
  txt($('cx'), x);
  txt($('cz'), z);
  txt($('cy'), t ? t.y : '-');
  line('cb', bioName(bio));
  line('cs', '');
}

// the clipboard API only works on https. On plain http its the old hidden textarea trick
function copyText(s) {
  const old = () => {
    const t = document.createElement('textarea');
    t.value = s;
    t.setAttribute('readonly', '');
    t.style.cssText = 'position:fixed;left:-99px;top:0;opacity:0';
    document.body.appendChild(t);
    t.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {}
    t.remove();
    canvas.focus();
    return ok ? Promise.resolve() : Promise.reject();
  };
  return navigator.clipboard && window.isSecureContext ? navigator.clipboard.writeText(s).catch(old) : old();
}
function copyCoords() {
  if (!hover) return;
  // ready to paste behind /tp (with ~ when the height isnt known)
  const s = `${hover.x} ${hover.y ?? '~'} ${hover.z}`;
  copyText(s).then(
    () => toast('Copied ' + s),
    () => toast('Cannot copy ' + s),
  );
}
$('coords').onclick = copyCoords;

// max tilt. Up to 80 degrees near the ground, less further out, never lower than 22 blocks up
const maxTilt = () =>
  view2d
    ? 0
    : Math.min(((80 * PI) / 180) * (1 - smooth(R * 0.15, R * 1.6, cam.dist)), Math.acos(clamp(22 / cam.dist, 0, 1)));

let spin = null,
  tracking = false,
  trackT = 0;
const dragTurn = { v: [0, 0, 0], t: 0 };
// turns the globe under the camera. While dragging it tracks the speed, for the spin after
function turnCam(axis, ang) {
  if (!(Math.abs(ang) > 1e-9)) return;
  if (tracking) {
    const now = trackT || performance.now(),
      dt = Math.max(8, now - dragTurn.t) / 1000,
      w = mul(axis, ang / dt);
    dragTurn.v = dragTurn.t && now - dragTurn.t < 120 ? mix3(dragTurn.v, w, 0.55) : w;
    dragTurn.t = now;
  }
  const { E, N, U } = enu(cam.lon, cam.lat),
    f = add(mul(E, Math.sin(cam.heading)), mul(N, Math.cos(cam.heading)));
  const c = Math.cos(ang),
    sn = Math.sin(ang),
    turn = (v) => add(add(mul(v, c), mul(cross(axis, v), sn)), mul(axis, dot(axis, v) * (1 - c)));
  const U2 = norm(turn(U)),
    f2 = turn(f);
  cam.lat = clamp(Math.asin(clamp(U2[1], -1, 1)), -PI / 2 + 0.0015, PI / 2 - 0.0015);
  cam.lon = Math.atan2(U2[0], U2[2]);
  const b = enu(cam.lon, cam.lat);
  cam.heading = Math.atan2(dot(f2, b.E), dot(f2, b.N));
}

let glide = null;
const dragMove = { v: [0, 0], t: 0 };
function moveBlocks(dx, dz) {
  if (tracking) {
    const now = trackT || performance.now(),
      dt = Math.max(8, now - dragMove.t) / 1000,
      w = [dx / dt, dz / dt];
    dragMove.v =
      dragMove.t && now - dragMove.t < 120
        ? [dragMove.v[0] * 0.45 + w[0] * 0.55, dragMove.v[1] * 0.45 + w[1] * 0.55]
        : w;
    dragMove.t = now;
  }
  cam.lon = lonOf(wrapX(xOf(cam.lon) + dx));
  if (shape === 'flat') {
    cam.lat = latOf(ZEQ0 + clamp(wrapZ(zOf(cam.lat) - ZEQ0) + dz, -H / 2 + 1, H / 2 - 1));
    return;
  }
  cam.lat = clamp(latOf(zOf(cam.lat) + dz), -PI / 2 + 1e-5, PI / 2 - 1e-5);
}
const flatMode = () => F && F.flat > 0.5;
// dragging. Moves the camera so the spot that was grabbed (g0) is under the pointer again
function moveTo(g0, px, py, drag) {
  frame();
  if (flatMode()) {
    let q = pick(px, py);
    if (!q) return false;
    const lim = Math.max(200, F.alt * 3);
    if (!(F.cube > 0 && F.flat < 1)) {
      const dx = wrapX(xOf(g0.lon) - xOf(q.lon)),
        dz = wrapZ(zOf(g0.lat) - zOf(q.lat));
      moveBlocks(clamp(dx, -lim, lim), clamp(dz, -lim, lim));
      return true;
    }
    const x0 = xOf(cam.lon),
      z0 = zOf(cam.lat);
    let gain = 1;
    for (let it = 0; it < 3; it++) {
      const dx = wrapX(xOf(g0.lon) - xOf(q.lon)),
        dz = wrapZ(zOf(g0.lat) - zOf(q.lat));
      if (Math.hypot(dx, dz) < 0.5) break;
      const mx = clamp(dx / gain, -lim, lim),
        mz = clamp(dz / gain, -lim, lim),
        lon0 = cam.lon,
        lat0 = cam.lat;
      cam.lon = lonOf(wrapX(xOf(cam.lon) + mx));
      cam.lat = clamp(latOf(zOf(cam.lat) + mz), -PI / 2 + 1e-5, PI / 2 - 1e-5);
      frame();
      const q2 = pick(px, py);
      if (!q2) {
        cam.lon = lon0;
        cam.lat = lat0;
        frame();
        break;
      }
      const ex = wrapX(xOf(g0.lon) - xOf(q2.lon)),
        ez = wrapZ(zOf(g0.lat) - zOf(q2.lat));
      const did = ((dx - ex) * mx + (dz - ez) * mz) / Math.max(mx * mx + mz * mz, 1e-9);
      if (Math.hypot(ex, ez) > Math.hypot(dx, dz)) {
        cam.lon = lon0;
        cam.lat = lat0;
        frame();
        gain = clamp(gain * 2, 1, 16);
        continue;
      }
      gain = clamp(gain * (did > 0.05 ? did : 2), 0.5, 16);
      q = q2;
    }
    const nx = wrapX(xOf(cam.lon) - x0),
      nz = wrapZ(zOf(cam.lat) - z0);
    cam.lon = lonOf(x0);
    cam.lat = latOf(z0);
    moveBlocks(nx, nz);
    return true;
  }
  const p = drag ? pickDrag(px, py) : pick(px, py);
  if (!p) return false;
  const a = enu(p.lon, p.lat).U,
    b = enu(g0.lon, g0.lat).U,
    ax = cross(a, b),
    l = len(ax);
  if (l > 1e-10) turnCam(mul(ax, 1 / l), Math.min(Math.atan2(l, dot(a, b)), 0.6));
  return true;
}
const pointers = new Map();
let grab = null,
  gesture = null,
  zoomAnchor = null,
  moved = 0;

/*
 * Touch
 *   tap         under 280 ms and 14 px
 *   double tap  within 330 ms and 44 px
 *   ROT_TH      how far two fingers have to twist (rad) before the map turns
 */
const TAP_MS = 280,
  TAP_PX = 14,
  DTAP_MS = 330,
  DTAP_PX = 44,
  ROT_TH = 0.2;
let lastTap = null,
  tapDown = null,
  dtap = null,
  twoTap = null,
  multi = false,
  pinchEnd = null,
  touchAt = -1e9;

const evT = (e) =>
  e.timeStamp > 0 && Math.abs(performance.now() - e.timeStamp) < 60000 ? e.timeStamp : performance.now();
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (travel) return;
  if (fly) {
    flyDown(e);
    return;
  }
  // touch has no hover. First tap on a planet shows its name, the second one flies there
  if (e.pointerType === 'touch' && F && !pointers.size) {
    const b = bodyAt(e.clientX, e.clientY);
    if (b) {
      if (hoverBody === b) travelTo(b);
      else {
        hoverBody = b;
        tipUi(b, e.clientX, e.clientY);
        dirty = true;
      }
      lastTap = null;
      return;
    }
    if (hoverBody) {
      hoverBody = null;
      tipUi(null);
    }
  }
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch (err) {}
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  canvas.focus();
  moved = 0;
  spin = null;
  dragTurn.t = 0;
  glide = null;
  dragMove.t = 0;
  const now = evT(e);
  if (e.pointerType === 'touch') {
    touchUi = true;
    crossEl.hidden = false;
    touchAt = performance.now();
    pinchEnd = null;
    if (pointers.size === 1) {
      multi = false;
      tapDown = { t: now, x: e.clientX, y: e.clientY };
      dtap = null;
      // second tap, quick and close enough. Keep it down and slide = zoom with one finger
      if (lastTap && now - lastTap.t < DTAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DTAP_PX) {
        frame();
        dtap = {
          x: lastTap.x,
          y: lastTap.y,
          x0: e.clientX,
          y0: e.clientY,
          d0: cam.goal,
          g: pickDrag(lastTap.x, lastTap.y),
          drag: false,
        };
      }
      lastTap = null;
    } else {
      multi = true;
      dtap = null;
      tapDown = null;
      twoTap = pointers.size === 2 ? { t: now } : null;
    }
  }
  if (pointers.size === 1) {
    const rot = e.button === 2 || e.button === 1 || e.ctrlKey || e.shiftKey;
    frame();
    grab = dtap ? null : { rot, g: rot ? null : pickDrag(e.clientX, e.clientY), x: e.clientX, y: e.clientY };
    canvas.classList.add('drag');
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const mx = (a.x + b.x) / 2,
      my = (a.y + b.y) / 2;
    frame();
    if (twoTap) {
      twoTap.x = mx;
      twoTap.y = my;
    }
    gesture = {
      d: Math.hypot(a.x - b.x, a.y - b.y),
      ang: Math.atan2(b.y - a.y, b.x - a.x),
      dist: cam.goal,
      heading: cam.heading,
      my,
      tilt: cam.tilt,
      g: pickDrag(mx, my),
      mode: null,
      a0: { ...a },
      b0: { ...b },
      rot: 0,
      zv: 0,
      zt: 0,
      lx: mx,
      ly: my,
    };
    grab = null;
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (fly) {
    flyMove(e);
    return;
  }
  cursor = [e.clientX, e.clientY];
  if (pointers.size) dirty = true;
  else uiDirty = true;
  if (!pointers.size && F) {
    const b = bodyAt(e.clientX, e.clientY);
    if (b !== hoverBody) {
      hoverBody = b;
      dirty = true;
    }
    tipUi(b, e.clientX, e.clientY);
  }
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x,
    dy = e.clientY - p.y;
  p.x = e.clientX;
  p.y = e.clientY;
  moved += Math.abs(dx) + Math.abs(dy);
  if (twoTap && moved > 24) twoTap = null;
  if (pointers.size === 1 && dtap) {
    const sx = e.clientX - dtap.x0,
      sy = e.clientY - dtap.y0;
    if (!dtap.drag && Math.max(Math.abs(sx), Math.abs(sy)) > 10) {
      if (Math.abs(sy) >= Math.abs(sx)) {
        dtap.drag = true;
        dtap.y0 = e.clientY;
      } else {
        frame();
        grab = { rot: false, g: pickDrag(dtap.x0, dtap.y0), x: dtap.x0, y: dtap.y0 };
        dtap = null;
      }
    }
    if (dtap) {
      if (dtap.drag) {
        cam.goal = cam.dist = clamp(dtap.d0 * Math.exp(-(e.clientY - dtap.y0) * 0.009), MIN_DIST, MAX_DIST);
        zoomAnchor = null;
        cam.tilt = Math.min(cam.tilt, maxTilt());
        if (dtap.g) moveTo(dtap.g, dtap.x, dtap.y, true);
      }
      return;
    }
  }
  if (pointers.size === 1 && grab) {
    if (grab.rot) {
      cam.heading -= dx * 0.006;
      cam.tilt = clamp(cam.tilt - dy * 0.006, 0, maxTilt());
    } else {
      tracking = true;
      trackT = evT(e);
      if (!grab.g || !moveTo(grab.g, e.clientX, e.clientY, true)) {
        if (flatMode()) {
          const bpp = (cam.dist * TANY * 2) / canvas.clientHeight,
            ch = Math.cos(cam.heading),
            sh = Math.sin(cam.heading);
          moveBlocks(-(ch * dx - sh * dy) * bpp, -(sh * dx + ch * dy) * bpp);
        } else {
          const k = Math.min((cam.dist * TANY * 2) / canvas.clientHeight / R, 0.004),
            ax = add(mul(F.fwd, -dx), mul(F.side, -dy)),
            l = len(ax);
          if (l > 0) turnCam(mul(ax, 1 / l), l * k);
        }
      }
      tracking = false;
      trackT = 0;
    }
  } else if (pointers.size === 2 && gesture) {
    const [a, b] = [...pointers.values()],
      d = Math.hypot(a.x - b.x, a.y - b.y),
      ang = Math.atan2(b.y - a.y, b.x - a.x);
    const mx = (a.x + b.x) / 2,
      my = (a.y + b.y) / 2;
    let da = ang - gesture.ang;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    // Two fingers. Waits for 22 px of movement and then decides. Both going up or down
    // together = tilt, everything else = zoom and turn
    if (!gesture.mode) {
      const ya = a.y - gesture.a0.y,
        yb = b.y - gesture.b0.y,
        xa = a.x - gesture.a0.x,
        xb = b.x - gesture.b0.x;
      const pinch = Math.abs(d - gesture.d),
        twist = (Math.abs(da) * gesture.d) / 2,
        slide = Math.min(Math.abs(ya), Math.abs(yb));
      if (Math.max(Math.abs(ya), Math.abs(yb), Math.abs(xa), Math.abs(xb)) > 22) {
        const together =
          ya * yb > 0 && slide > 9 && Math.abs(xa) < Math.abs(ya) * 0.7 && Math.abs(xb) < Math.abs(yb) * 0.7;
        gesture.mode = together && pinch < slide * 0.6 && twist < slide * 0.6 ? 'tilt' : 'zoom';
        if (gesture.mode === 'tilt') gesture.my = my - (ya + yb) / 2;
      }
    }
    if (gesture.mode === 'tilt') cam.tilt = clamp(gesture.tilt - (my - gesture.my) * 0.007, 0, maxTilt());
    else if (gesture.mode === 'zoom') {
      const nd = clamp((gesture.dist * gesture.d) / Math.max(d, 1), MIN_DIST, MAX_DIST),
        now = evT(e),
        gap = now - gesture.zt;
      if (!gesture.zt) {
        gesture.zt = now;
        gesture.zd = nd;
      } else if (gap > 4) {
        const v = Math.log(nd / gesture.zd) / (gap / 1000);
        gesture.zv = gap < 100 ? gesture.zv * 0.4 + v * 0.6 : v;
        gesture.zt = now;
        gesture.zd = nd;
      }
      cam.goal = nd;
      cam.dist = cam.goal;
      // turning only kicks in after 0.2 rad of twist, or a plain pinch wobbles the map
      if (!gesture.rot && Math.abs(da) > ROT_TH) gesture.rot = Math.sign(da) * ROT_TH;
      cam.heading = gesture.heading - (gesture.rot ? da - gesture.rot : 0);
      cam.tilt = Math.min(cam.tilt, maxTilt());
      gesture.lx = mx;
      gesture.ly = my;
      if (gesture.g) moveTo(gesture.g, mx, my, true);
    }
  }
});
const release = (e) => {
  if (fly) {
    flyUp(e);
    return;
  }
  const had = pointers.delete(e.pointerId);
  const now = evT(e),
    touch = had && e.pointerType === 'touch',
    ok = e.type === 'pointerup';
  if (pointers.size < 2 && gesture) {
    pinchEnd =
      gesture.mode === 'zoom' && now - gesture.zt < 120 && Math.abs(gesture.zv) > 1.2
        ? { at: now, v: gesture.zv, x: gesture.lx, y: gesture.ly }
        : null;
    gesture = null;
  }
  if (pointers.size === 1) {
    const [p] = [...pointers.values()];
    frame();
    grab = { rot: false, g: pickDrag(p.x, p.y), x: p.x, y: p.y };
  }
  if (!pointers.size && touch) {
    touchAt = performance.now();
    const d = dtap,
      two = twoTap,
      tap =
        !multi && tapDown && now - tapDown.t < TAP_MS && moved < TAP_PX ? { t: now, x: tapDown.x, y: tapDown.y } : null;
    dtap = null;
    twoTap = null;
    tapDown = null;
    lastTap = null;
    // double tap zooms in, a two finger tap zooms out, a fast pinch coasts on a bit
    if (ok && d && !d.drag) {
      cam.goal = clamp(cam.goal * 0.45, MIN_DIST, MAX_DIST);
      zoomAnchor = [d.x, d.y];
    } else if (ok && two && now - two.t < 320 && two.x !== undefined) {
      cam.goal = clamp(cam.goal * 2, MIN_DIST, MAX_DIST);
      zoomAnchor = [two.x, two.y];
    } else if (ok && pinchEnd && now - pinchEnd.at < 200) {
      cam.goal = clamp(cam.dist * Math.exp(clamp(pinchEnd.v * 0.06, -0.35, 0.35)), MIN_DIST, MAX_DIST);
      zoomAnchor = [pinchEnd.x, pinchEnd.y];
    } else if (ok && tap) lastTap = tap;
    pinchEnd = null;
    if (d) {
      grab = null;
      canvas.classList.remove('drag');
      cursor = null;
      dirty = true;
      return;
    }
  }
  // let go while moving faster than 40 px/s and it keeps going (spin on the globe, glide up close)
  if (!pointers.size) {
    const sp = len(dragTurn.v),
      bpp = (2 * cam.dist * TANY) / canvas.clientHeight,
      gv = Math.hypot(dragMove.v[0], dragMove.v[1]);
    const pxRate = (sp * R) / bpp;
    if (grab && !grab.rot && evT(e) - dragTurn.t < 90 && pxRate > 40) spin = mul(dragTurn.v, Math.min(1, 5 / sp));
    else if (grab && !grab.rot && evT(e) - dragMove.t < 90 && gv / bpp > 40) glide = [dragMove.v[0], dragMove.v[1]];
    grab = null;
    canvas.classList.remove('drag');
    if (e.pointerType === 'touch') cursor = null;
  }
  dirty = true;
};
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
canvas.addEventListener('pointerleave', () => {
  if (!pointers.size) {
    cursor = null;
    if (hoverBody) dirty = true;
    hoverBody = null;
    tipUi(null);
  }
});
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (travel) return;
    if (fly) {
      flyWheel(e);
      return;
    }
    // deltaMode 1 = the wheel comes in lines, not pixels (Firefox). I count 30 px for a line
    const k = Math.exp((e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY) * 0.0016);
    cam.goal = clamp(cam.goal * k, MIN_DIST, MAX_DIST);
    zoomAnchor = [e.clientX, e.clientY];
    dirty = true;
  },
  { passive: false },
);
canvas.addEventListener('dblclick', (e) => {
  // double taps on a touch screen end up here too, those were already handled above
  if (travel || performance.now() - touchAt < 800) return;
  frame();
  const locked = document.pointerLockElement === canvas,
    b = bodyAt(locked ? canvas.clientWidth / 2 : e.clientX, locked ? canvas.clientHeight / 2 : e.clientY);
  if (b) {
    travelTo(b);
    return;
  }
  if (fly) return;
  cam.goal = clamp(cam.goal * 0.45, MIN_DIST, MAX_DIST);
  zoomAnchor = [e.clientX, e.clientY];
  dirty = true;
});
const zoomBy = (k) => {
  if (travel) return;
  if (fly) {
    flySpeedBy(k < 1 ? 1.5 : 1 / 1.5);
    return;
  }
  cam.goal = clamp(cam.goal * k, MIN_DIST, MAX_DIST);
  zoomAnchor = null;
  dirty = true;
};
$('zin').onclick = () => zoomBy(0.5);
$('zout').onclick = () => zoomBy(2);
let anim = null;
const ease = (h1, t1, T) => {
  const h0 = Math.atan2(Math.sin(cam.heading), Math.cos(cam.heading));
  anim = { t0: performance.now(), h0, h1: h1 === null ? h0 : h1, t: cam.tilt, t1, T: T || 500 };
  dirty = true;
};
const northUp = () => {
  if (fly) {
    fly.yaw = 0;
    flyApply();
    return;
  }
  ease(0, 0);
};
function setView(to2d) {
  if (fly) flyExit();
  view2d = to2d;
  try {
    localStorage.setItem('view', to2d ? '2d' : '3d');
  } catch (e) {}
  viewUi();
  if (to2d) ease(null, 0);
  else {
    const lim = Math.min(
      ((80 * PI) / 180) * (1 - smooth(R * 0.15, R * 1.6, cam.dist)),
      Math.acos(clamp(22 / cam.dist, 0, 1)),
    );
    ease(null, Math.min((50 * PI) / 180, lim));
  }
}
const viewUi = () => {
  const b = $('view');
  txt(b, view2d ? '2D' : '3D');
  b.title = view2d ? 'Flat view' : '3D view';
};
$('view').onclick = () => setView(!view2d);
viewUi();
$('north').onclick = northUp;

let zoomAnim = null;
function zoomTo(d1) {
  const d0 = cam.dist,
    T = clamp(600 + 330 * Math.abs(Math.log(d1 / d0)), 900, 3000);
  cam.goal = d1;
  zoomAnchor = null;
  spin = null;
  glide = null;
  zoomAnim = { t0: performance.now(), T, l0: Math.log(d0), l1: Math.log(d1), d1 };
  dirty = true;
  return T;
}
$('home').onclick = () => {
  if (travel) return;
  if (fly) flyExit();
  const T = zoomTo(homeD());
  ease(0, 0, Math.max(500, T * 0.6));
};
// keys. F flies, 2 and 3 switch the view, C copies the coords, P goes to the next dimension
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  if (e.code === 'KeyF' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    fly ? flyExit() : flyEnter();
    return;
  }
  if ((e.key === '2' || e.key === '3') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    setView(e.key === '2');
    return;
  }
  if (e.code === 'KeyC' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    copyCoords();
    return;
  }
  if (e.code === 'KeyP' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const ks = Object.keys(WORLDS).filter((k) => DIMS[k]);
    travelTo(ks[(ks.indexOf(dimKey) + 1) % ks.length]);
    return;
  }
  if (travel) return;
  if (fly) {
    if (flyKey(e, true)) e.preventDefault();
    return;
  }
  // Ctrl+Plus, Ctrl+H and so on belong to the browser, the map stays out of those
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const step = (cam.dist * 0.12) / R;
  if (e.key === '+' || e.key === '=') zoomBy(0.6);
  else if (e.key === '-') zoomBy(1 / 0.6);
  else if (e.key === 'n' || e.key === 'N') northUp();
  else if (e.key === 'h' || e.key === 'H') $('home').click();
  else if (e.key.startsWith('Arrow')) {
    frame();
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
    if (!d) return;
    if (flatMode()) {
      const b = cam.dist * 0.12,
        ch = Math.cos(cam.heading),
        sh = Math.sin(cam.heading);
      moveBlocks((ch * d[0] + sh * d[1]) * b, -(-sh * d[0] + ch * d[1]) * b);
    } else if (d[0]) turnCam(F.fwd, -d[0] * step);
    else turnCam(F.side, -d[1] * step);
  } else if (e.key === ' ') {
    // on a focused button the browser clicks that button with Space already
    if (e.target.tagName === 'BUTTON') return;
    e.preventDefault();
    $('play').click();
  } else return;
  dirty = true;
});
window.addEventListener('keyup', (e) => {
  if (fly) flyKey(e, false);
});
window.addEventListener('blur', () => flyKeys.clear());
window.addEventListener('resize', () => {
  dirty = true;
});

function viewInAddress() {
  try {
    if (location.hash.length > 1) return decodeURIComponent(location.hash.slice(1));
    const m = /[?&](at|fly)=([^&#]*)/.exec(location.search);
    return m ? (m[1] === 'fly' ? 'fly,' : '') + decodeURIComponent(m[2]) : '';
  } catch {
    return '';
  }
}
// Camera from the address, ?at= or ?fly=
function readHash() {
  spaceNow = null;
  eqS = null;
  const h = viewInAddress();
  {
    const m = /@([a-z]+)$/.exec(h),
      k = m && WORLDS[m[1]] && DIMS[m[1]] ? m[1] : 'overworld';
    if (k !== dimKey && !travel) switchWorld(k, [0, 0]);
  }
  if (h.startsWith('fly,')) {
    const q = h.slice(4).replace(/@.*$/, '').split(',').map(Number);
    if (q.length < 3 || !q.every(Number.isFinite)) return;
    fly = {
      x: q[0],
      y: q[1],
      z: q[2],
      yaw: ((q[3] || 0) * PI) / 180,
      pitch: clamp(((q[4] || 0) * PI) / 180, -1.55, 1.55),
      ground: SEA,
      v: [0, 0, 0],
    };
    if (q[5] >= 0) timeMin = q[5] % 1440;
    flyApply();
    flyUi();
    return;
  }
  if (fly) flyExit();
  // x, z, distance, heading and tilt (degrees), time (minutes), and @dimension if not overworld
  const p = h.replace(/@.*$/, '').split(',').map(Number);
  // isFinite and not isNaN, 1e999 is Infinity and that breaks every matrix until a reload
  if (p.length < 3 || !p.every(Number.isFinite)) return;
  cam.lon = lonOf(p[0]);
  cam.lat = latOf(p[1]);
  cam.dist = cam.goal = clamp(p[2], MIN_DIST, MAX_DIST);
  cam.heading = ((p[3] || 0) * PI) / 180;
  cam.tilt = clamp(((p[4] || 0) * PI) / 180, 0, maxTilt());
  if (p[5] >= 0) timeMin = p[5] % 1440;
  dirty = true;
}

let hashT = 0,
  hashAt = -1e9,
  hashLast = '';
const hashStr = () => {
  const deg = (a) => Math.round((a * 180) / PI),
    n = fly
      ? [wrapX(fly.x), fly.y, wrapZ(fly.z)].map(Math.round).concat(deg(fly.yaw) % 360, deg(fly.pitch))
      : [wrapX(xOf(cam.lon)), zOf(cam.lat), cam.goal].map(Math.round).concat(deg(cam.heading) % 360, deg(cam.tilt));
  return (
    (fly ? 'fly=' : 'at=') + n.concat(Math.floor(timeMin)).join(',') + (dimKey === 'overworld' ? '' : '@' + dimKey)
  );
};
// the address follows the camera, but only every 500 ms. Browsers hate replaceState spam
function writeHash() {
  if (hashT) return;
  hashT = setTimeout(
    () => {
      hashT = 0;
      if (travel) return;
      const v = hashStr();
      if (v === hashLast) return;
      hashLast = v;
      hashAt = performance.now();
      addrWrite(v);
    },
    Math.max(0, 500 - (performance.now() - hashAt)),
  );
}
function addrWrite(v) {
  const keep = location.search
    .slice(1)
    .split('&')
    .filter((q) => q && !/^(at|fly)=/.test(q));
  try {
    history.replaceState(null, '', location.pathname + '?' + keep.concat(v).join('&'));
  } catch (e) {}
}

let glLost = false,
  glReloading = false;
// WebGL context lost, reload the page (not in a loop tho)
function glReload() {
  if (!glLost || glReloading || document.hidden) return;
  glReloading = true;
  let n = [];
  try {
    n = JSON.parse(sessionStorage.getItem('glReload') || '[]').filter((t) => Date.now() - t < 60000);
  } catch (e) {}
  // 3 reloads in a minute and I give up
  if (n.length >= 3) return;
  n.push(Date.now());
  try {
    sessionStorage.setItem('glReload', JSON.stringify(n));
  } catch (e) {}
  if (!travel) addrWrite(hashStr());
  location.reload();
}
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  glLost = true;
  setTimeout(glReload, 2500);
});
canvas.addEventListener('webglcontextrestored', glReload);
document.addEventListener('visibilitychange', () => {
  if (glLost) setTimeout(glReload, 300);
});
window.addEventListener('hashchange', readHash);

const live = { players: [], all: [] };
const livePlayers = () => {
  const id = WORLDS[dimKey].id || 'minecraft:overworld';
  live.players = live.all.filter((p) => (p.dim || 'minecraft:overworld') === id);
};
const playerEls = new Map();
let liveSig = '',
  liveFails = 0;
// markers glide from where they were shown to the newest position over one poll (2 s), instead of jumping every 2 s
// A jump of more than 256 blocks or into another dimension (teleport, the wrapped world edge) is shown at once
const markGlide = new Map(),
  MARK_GLIDE_MS = 2000;
function markGlideUpdate() {
  const now = performance.now(),
    have = new Set();
  for (const p of live.all) {
    have.add(p.uuid);
    const d = p.dim || 'minecraft:overworld',
      g = markGlide.get(p.uuid);
    if (!g || g.dim !== d || Math.hypot(p.x - g.tx, p.z - g.tz) > 256) {
      markGlide.set(p.uuid, { dim: d, fx: p.x, fy: p.y, fz: p.z, tx: p.x, ty: p.y, tz: p.z, t0: now });
      continue;
    }
    const k = clamp((now - g.t0) / MARK_GLIDE_MS, 0, 1);
    g.fx += (g.tx - g.fx) * k;
    g.fy += (g.ty - g.fy) * k;
    g.fz += (g.tz - g.fz) * k;
    g.tx = p.x;
    g.ty = p.y;
    g.tz = p.z;
    g.t0 = now;
  }
  for (const id of [...markGlide.keys()]) if (!have.has(id)) markGlide.delete(id);
}
// where a marker is now, and whether it still moves
function markGlideAt(p) {
  const g = markGlide.get(p.uuid);
  if (!g) return [p.x, p.y, p.z, false];
  const k = clamp((performance.now() - g.t0) / MARK_GLIDE_MS, 0, 1);
  return [g.fx + (g.tx - g.fx) * k, g.fy + (g.ty - g.fy) * k, g.fz + (g.tz - g.fz) * k, k < 1];
}
// players, borders and areas, asked every 2 s
async function loadLive() {
  if (document.hidden) return;
  try {
    const j = await (await fetch('api/live')).json();
    // data older than 20 s = the server stopped updating it. Better to show nobody then
    const ok = j.age != null && j.age < 20;
    live.all = ok ? j.players || [] : [];
    markGlideUpdate();
    livePlayers();
    if (ok && j.areas)
      for (const k in j.areas) {
        const w = WORLDS[k];
        if (!w || !w.free) continue;
        const na = j.areas[k];
        if (JSON.stringify(na) !== JSON.stringify(w.area || null)) {
          if (na) w.area = na;
          else delete w.area;
          if (k === dimKey) setMaxDist();
          dirty = true;
        }
      }
    if (ok && j.borders)
      for (const k in j.borders) {
        const w = WORLDS[k];
        if (!w) continue;
        const nb = j.borders[k],
          ob = w.border;
        if (JSON.stringify(nb) !== JSON.stringify(ob ? ob.slice(0, 5) : null)) {
          if (nb) w.border = nb;
          else delete w.border;
          if (k === dimKey) setMaxDist();
          dirty = true;
        }
      }
    const sig = JSON.stringify(live.all);
    if (sig !== liveSig) {
      liveSig = sig;
      uiDirty = true;
    }
    liveFails = 0;
  } catch (e) {
    // Server or proxy is down. After 5 misses (10 s) the players go, same as when the server sends old data
    if (++liveFails === 5 && live.all.length) {
      live.all = [];
      markGlideUpdate();
      livePlayers();
      liveSig = '[]';
      uiDirty = true;
    }
  }
}
function playersUi() {
  const seen = new Set();
  for (const p of live.players) {
    seen.add(p.uuid);
    let el = playerEls.get(p.uuid);
    if (!el) {
      el = document.createElement('div');
      el.className = 'player';
      el.innerHTML = '<div class="head"><i></i><i></i></div><div class="name"></div>';
      // face = the 8x8 at 8,8 of the skin, hat = the one at 40,8. Scaled 8x, so only that shows
      if (p.skin) {
        const [face, hat] = el.querySelectorAll('i'),
          u = `url(skin/${encodeURIComponent(p.skin)})`;
        for (const [n, ox] of [
          [face, 8],
          [hat, 40],
        ]) {
          n.style.backgroundImage = u;
          n.style.backgroundSize = '800% 800%';
          n.style.backgroundPosition = `${(ox / 56) * 100}% ${(8 / 56) * 100}%`;
        }
      }
      el.onclick = () => {
        // p is from the poll that made this marker, by now the player can be far from there
        const at = live.players.find((q) => q.uuid === p.uuid) || p;
        cam.lon = lonOf(at.x);
        cam.lat = latOf(at.z);
        cam.goal = Math.min(cam.goal, 400);
        zoomAnchor = null;
        dirty = true;
      };
      $('players').appendChild(el);
      playerEls.set(p.uuid, el);
      txt(el.querySelector('.name'), p.name);
    }
    const [gx, gy, gz, moving] = markGlideAt(p),
      s = project(gx, gy + 2, gz);
    if (moving) uiDirty = true;
    el.hidden = !s;
    if (s) {
      el.style.left = s[0] + 'px';
      el.style.top = s[1] + 'px';
    }
  }
  for (const [id, el] of playerEls)
    if (!seen.has(id)) {
      el.remove();
      playerEls.delete(id);
    }
}

const shapeUi = () => {
  $('shape').classList.toggle('round', shape === 'sphere');
  $('shape').classList.toggle('flatmap', shape === 'flat');
  const dm = $('dims');
  if (dm) dm.classList.toggle('round', shape !== 'cube');
  $('shape').title = shape === 'cube' ? 'Cube planet' : shape === 'flat' ? 'Flat map' : 'Round planet';
};
$('shape').onclick = () => {
  if (travel) return;
  shape = shape === 'sphere' ? 'cube' : shape === 'cube' ? 'flat' : 'sphere';
  try {
    localStorage.setItem('shape', shape);
  } catch (e) {}
  setMaxDist();
  if (shape === 'cube' && cam.dist > R) cam.goal = Math.max(cam.goal, homeD());
  cam.goal = Math.min(cam.goal, MAX_DIST);
  cam.dist = Math.min(cam.dist, MAX_DIST);
  eqS = null;
  zoomAnim = null;
  shapeUi();
  dirty = true;
};
shapeUi();

/*
 * Free flight just drives the normal camera. Its target is put 8 blocks in
 * front of the eye, so the eye itself lands exactly on the fly position.
 * Sneaky, but it saves a second camera path.
 */
const FLY_D = 8,
  flyKeys = new Set();

let flySpeed = 16;
try {
  flySpeed = clamp(+localStorage.getItem('flySpeed') || 16, 1, 6000);
} catch (e) {}
let flyStick = null,
  flyLook = null,
  flyVert = 0;
function flyApply() {
  fly.y = Math.min(fly.y, flyTop());
  const cp = Math.cos(fly.pitch),
    sp = Math.sin(fly.pitch);
  cam.lon = lonOf(wrapX(fly.x + Math.sin(fly.yaw) * cp * FLY_D));
  cam.lat = clamp(latOf(fly.z - Math.cos(fly.yaw) * cp * FLY_D), -PI / 2 + 1e-5, PI / 2 - 1e-5);
  cam.dist = cam.goal = FLY_D;
  cam.heading = fly.yaw;
  cam.tilt = fly.pitch + PI / 2;
  cam.groundY = fly.y + sp * FLY_D;
  const g = terrainAt(Math.floor(wrapX(fly.x)), Math.floor(wrapZ(fly.z)));
  fly.ground = g ? g.y : SEA;
  dirty = true;
}

// ceiling is 10000 blocks above the sea (less on small worlds). The higher, the faster
const flyTop = () => Math.round(SEA + 10000 * SCG);
const flyFast = () => Math.max(1, (fly.y - fly.ground) / (1500 * Math.max(SC, 0.25)));
function flyUi() {
  const on = !!fly;
  document.body.classList.toggle('flying', on);
  $('fly').classList.toggle('on', on);
  $('flyHint').hidden = !on;
  crossEl.hidden = !on && !touchUi;
  if (!on) {
    line('cb', '');
    line('cs', '');
  }
  flyLockUi();
  if (!on) {
    timeOpen(false);
    $('fsHint').hidden = true;
    for (const b of document.querySelectorAll('#flyHint .held')) b.classList.remove('held');
  }
}
function flyEnter() {
  if (fly) return;
  // a drag thats still going never gets its release in fly mode and the map would stick to the mouse after
  pointers.clear();
  grab = null;
  gesture = null;
  if (view2d) {
    view2d = false;
    try {
      localStorage.setItem('view', '3d');
    } catch (e) {}
    viewUi();
  }
  frame();
  // flight starts where the eye is. On the bent map that spot has to be unbent first
  let gx = F.tx + dot(F.back, F.E) * cam.dist,
    gz = F.tz - dot(F.back, F.N) * cam.dist,
    gy = dot(F.back, F.U) * cam.dist + cam.groundY;
  if (F.flat >= 0.5 && F.bendK > 0) {
    const e = dot(F.back, F.E) * cam.dist,
      n = dot(F.back, F.N) * cam.dist,
      u = dot(F.back, F.U) * cam.dist + cam.groundY - SEA,
      re = 1 / F.bendK;
    const hz = Math.hypot(e, n),
      r = Math.atan2(hz, re + u) * re,
      k = hz > 1e-9 ? r / hz : 1;
    gx = F.tx + e * k;
    gz = F.tz - n * k;
    gy = SEA + Math.hypot(hz, re + u) - re;
  }
  if (F.flat < 0.5) {
    const ue = norm(F.eye);
    gx = wrapX(xOf(Math.atan2(ue[0], ue[2])));
    gz = zOf(Math.asin(clamp(ue[1], -1, 1)));
    gy = SEA + F.eyeLen - rOf(ue);
  }
  const nw = WORLDS[dimKey],
    up = nw.near && cam.dist > nw.far;
  fly = {
    x: up ? nw.mid[0] : gx,
    y: up ? SEA + 120 : gy,
    z: up ? nw.mid[1] + 180 : gz,
    yaw: up ? 0 : cam.heading,
    pitch: up ? -0.4 : clamp(cam.tilt - PI / 2, -1.55, 1.55),
    ground: SEA,
    v: [0, 0, 0],
  };
  spin = null;
  glide = null;
  anim = null;
  flyKeys.clear();
  flyApply();
  flyUi();
}
function flyExit() {
  if (!fly) return;
  const h = Math.max(30, fly.y - fly.ground),
    tilt = clamp(fly.pitch + PI / 2, 0, (70 * PI) / 180),
    ahead = Math.min(3000, h * Math.tan(tilt));
  cam.lon = lonOf(wrapX(fly.x + Math.sin(fly.yaw) * ahead));
  cam.lat = clamp(latOf(fly.z - Math.cos(fly.yaw) * ahead), -PI / 2 + 1e-5, PI / 2 - 1e-5);
  cam.dist = cam.goal = clamp(h / Math.cos(tilt), MIN_DIST, MAX_DIST);
  cam.heading = fly.yaw;
  cam.tilt = tilt;
  cam.groundY = fly.ground;
  fly = null;
  flyKeys.clear();
  flyStick = flyLook = null;
  flyVert = 0;
  if (document.pointerLockElement === canvas) document.exitPointerLock();
  if (flyFull) fsLeave();
  flyFull = false;
  flyUi();
  dirty = true;
}
function flySpeedBy(k) {
  flySpeed = clamp(flySpeed * k, 1, 6000);
  try {
    localStorage.setItem('flySpeed', String(flySpeed));
  } catch (e) {}
  dirty = true;
  flySpeedAt = performance.now();
  clearTimeout(flySpeedBy.t);
  flySpeedBy.t = setTimeout(() => {
    dirty = true;
  }, 2100);
}
let flySpeedAt = -1e9;
const flyWheel = (e) => flySpeedBy(Math.exp(-(e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY) * 0.0022));
const FLY_CODES = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'Space',
  'ShiftLeft',
  'ShiftRight',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'KeyE',
  'KeyQ',
]);
function flyKey(e, down) {
  if (down && e.code === 'Escape') {
    if (document.pointerLockElement !== canvas) flyExit();
    return true;
  }
  if (!FLY_CODES.has(e.code)) return false;
  if (down) flyKeys.add(e.code);
  else flyKeys.delete(e.code);
  dirty = true;
  return true;
}
function flyTurn(dx, dy, k) {
  fly.yaw += dx * k;
  fly.pitch = clamp(fly.pitch - dy * k, -1.55, 1.55);
  flyApply();
}
document.addEventListener('mousemove', (e) => {
  if (fly && !travel && document.pointerLockElement === canvas) flyTurn(e.movementX, e.movementY, 0.0024);
});
function flyDown(e) {
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch (err) {}
  canvas.focus();
  // on touch, the left half of the screen is the stick to move and the right half looks around
  if (e.pointerType === 'touch') {
    touchUi = true;
    if (e.clientX < canvas.clientWidth / 2 && !flyStick)
      flyStick = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 };
    else if (!flyLook) flyLook = { id: e.pointerId, x: e.clientX, y: e.clientY };
    return;
  }
  flyLook = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 };
}
function flyMove(e) {
  if (flyStick && e.pointerId === flyStick.id) {
    flyStick.dx = clamp((e.clientX - flyStick.x0) / 70, -1, 1);
    flyStick.dy = clamp((e.clientY - flyStick.y0) / 70, -1, 1);
    dirty = true;
    return;
  }
  if (flyLook && !travel && e.pointerId === flyLook.id && document.pointerLockElement !== canvas) {
    const dx = e.clientX - flyLook.x,
      dy = e.clientY - flyLook.y;
    flyLook.x = e.clientX;
    flyLook.y = e.clientY;
    flyLook.moved = (flyLook.moved || 0) + Math.abs(dx) + Math.abs(dy);
    if (e.pointerType === 'touch') flyTurn(dx, dy, 0.005);
    else flyTurn(-dx, -dy, 0.004);
    return;
  }
  if (!flyLook && !flyStick && !travel && document.pointerLockElement !== canvas && F && e.pointerType !== 'touch') {
    const b = bodyAt(e.clientX, e.clientY);
    hoverBody = b;
    tipUi(b, e.clientX, e.clientY);
  }
}

// a click without dragging goes fullscreen and locks the mouse, then it feels like ingame
function flyImmerse() {
  const lock = () => {
    if (!fly || !canvas.requestPointerLock) return;
    try {
      const r = canvas.requestPointerLock();
      if (r && r.catch) r.catch(() => {});
    } catch (err) {}
  };
  const el = document.documentElement;
  if (!document.fullscreenElement && el.requestFullscreen) {
    flyFull = true;
    el.requestFullscreen({ navigationUI: 'hide' }).then(lock, lock);
  } else lock();
}
let flyFull = false;

function flyLockUi() {
  document.body.classList.toggle('flylock', !!fly && document.pointerLockElement === canvas);
}
document.addEventListener('pointerlockchange', flyLockUi);

function fsEl() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
function fsLeave() {
  const f = document.exitFullscreen || document.webkitExitFullscreen;
  if (!f || !fsEl()) return;
  try {
    const r = f.call(document);
    if (r && r.catch) r.catch(() => {});
  } catch (err) {}
}
function flyFullscreen() {
  const el = document.documentElement,
    req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (fsEl() || navigator.standalone || matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches)
    return;
  if (req && (document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
    flyFull = true;
    try {
      const r = req.call(el, { navigationUI: 'hide' });
      if (r && r.catch) r.catch(() => {});
    } catch (err) {}
    return;
  }
  // iPhones dont let a page go fullscreen at all (thanks Apple). They get a hint, once
  if (!/iPhone|iPod/.test(navigator.userAgent)) return;
  try {
    if (localStorage.getItem('fsHint')) return;
    localStorage.setItem('fsHint', '1');
  } catch (e) {}
  const h = $('fsHint');
  h.hidden = false;
  clearTimeout(flyFullscreen.t);
  flyFullscreen.t = setTimeout(() => {
    h.hidden = true;
  }, 8000);
}
$('fsHint').addEventListener('pointerdown', () => {
  $('fsHint').hidden = true;
});

function timeOpen(on) {
  const t = $('time');
  clearTimeout(timeOpen.t);
  t.classList.toggle('open', !!on);
  document.body.classList.toggle('timeopen', !!on);
  hudAt = 0;
  if (on) timeOpen.t = setTimeout(() => timeOpen(false), 5000);
}

$('time').addEventListener('pointerdown', (e) => {
  if (fly && touchScreen())
    timeOpen(!$('time').classList.contains('open') || !!e.target.closest('#slider, #play, #speed'));
});
$('slider').addEventListener('input', () => {
  if ($('time').classList.contains('open')) timeOpen(true);
});
function touchScreen() {
  return (touchScreen.mq || (touchScreen.mq = matchMedia('(pointer: coarse)'))).matches;
}
function flyUp(e) {
  if (flyStick && e.pointerId === flyStick.id) flyStick = null;
  if (flyLook && e.pointerId === flyLook.id) {
    if (e.pointerType === 'mouse' && (flyLook.moved || 0) < 4) flyImmerse();
    flyLook = null;
  }
}
for (const [id, dir] of [
  ['flyUp', 1],
  ['flyDown', -1],
]) {
  const b = $(id);
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    flyVert = dir;
    dirty = true;
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave'])
    b.addEventListener(ev, () => {
      flyVert = 0;
    });
}

for (const [id, k] of [
  ['flyFaster', 1.5],
  ['flySlower', 1 / 1.5],
]) {
  const b = $(id);
  // holding it keeps changing the speed. One step at once, then one every 220 ms
  let t = 0,
    held = null;
  const n = (ms) => (ms < 450 ? 1 : 2 + Math.floor((ms - 450) / 220));
  const at = (e) => (Math.abs(performance.now() - e.timeStamp) < 60000 ? e.timeStamp : performance.now());
  const set = (ms) => {
    if (!held || !fly) {
      clearInterval(t);
      held = null;
      return;
    }
    const m = n(ms);
    if (m !== held.n) {
      held.n = m;
      flySpeedBy((held.s0 * k ** m) / flySpeed);
    }
  };
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    clearInterval(t);
    held = { s0: flySpeed, t0: at(e), n: 0 };
    set(0);
    if (held) t = setInterval(() => held && set(performance.now() - held.t0), 50);
  });
  const up = (e) => {
    clearInterval(t);
    if (held) set(at(e) - held.t0);
    held = null;
  };
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, up);
}

for (const b of document.querySelectorAll('#flyHint .mc')) {
  b.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  b.addEventListener('pointerdown', () => b.classList.add('held'));
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave'])
    b.addEventListener(ev, () => b.classList.remove('held'));
}
document.addEventListener('selectstart', (e) => {
  if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
});

// stops phones from doing their own thing (long press menu, pinch zoom of the page)
{
  let lastPtr = '';
  document.addEventListener(
    'pointerdown',
    (e) => {
      lastPtr = e.pointerType;
    },
    true,
  );
  document.addEventListener('contextmenu', (e) => {
    if (lastPtr === 'touch' && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
  });
  if (navigator.maxTouchPoints > 0)
    for (const ev of ['gesturestart', 'gesturechange'])
      document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
  document.addEventListener('touchstart', () => {}, { passive: true });
}
$('fly').onclick = () => {
  if (fly) {
    flyExit();
    return;
  }
  flyEnter();
  if (fly && touchScreen()) flyFullscreen();
};
// free flight, one step of moving around (keys, touch stick, the up/down buttons)
function flyStep(dt) {
  const K = flyKeys,
    has = (...c) => c.some((k) => K.has(k));
  let f = (has('KeyW', 'ArrowUp') ? 1 : 0) - (has('KeyS', 'ArrowDown') ? 1 : 0),
    s = (has('KeyD', 'ArrowRight') ? 1 : 0) - (has('KeyA', 'ArrowLeft') ? 1 : 0);
  let u = (has('Space', 'KeyE') ? 1 : 0) - (has('ShiftLeft', 'ShiftRight', 'KeyQ') ? 1 : 0) + flyVert;
  if (flyStick) {
    f -= flyStick.dy;
    s += flyStick.dx;
  }
  const n = Math.hypot(f, s);
  if (n > 1) {
    f /= n;
    s /= n;
  }
  const sp = flySpeed * flyFast(),
    sy = Math.sin(fly.yaw),
    cy = Math.cos(fly.yaw);
  const want = [(sy * f + cy * s) * sp, u * sp, (-cy * f + sy * s) * sp],
    k = Math.min(1, dt * 10);
  for (let i = 0; i < 3; i++) fly.v[i] += (want[i] - fly.v[i]) * k;
  if (Math.hypot(fly.v[0], fly.v[1], fly.v[2]) < 0.02) {
    fly.v = [0, 0, 0];
    return;
  }
  const flatK = F ? F.flat : 1,
    cl = Math.max(0.05, Math.cos(latOf(fly.z)) * (1 - flatK) + flatK);
  let x = fly.x + (fly.v[0] * dt) / cl,
    zr = wrapZ(fly.z - ZEQ) + fly.v[2] * dt;
  // flew right over a pole. It comes out on the other side of the world, turned around
  if (flatK < 1 && Math.abs(zr) > H / 2) {
    zr = Math.sign(zr) * H - zr;
    x += W / 2;
    fly.yaw += PI;
    fly.v[0] = -fly.v[0];
    fly.v[2] = -fly.v[2];
  }
  // close to the ground a cylinder just ends, the flight stops at its edge
  if (CYL) zr = clamp(zr, -H / 2 + 1, H / 2 - 1);
  fly.x = wrapX(x);
  fly.z = wrapZ(zr + ZEQ);
  fly.y = clamp(fly.y + fly.v[1] * dt, -64, flyTop());
  {
    const w = WORLDS[dimKey],
      b = keepIn(w);
    if (b) [fly.x, fly.z] = borderIn(b, fly.x, fly.z);
  }
  flyApply();
}

let last = performance.now();
let autoDirty = false,
  autoAt = 0;
let autoWait = 0,
  uiDirty = false,
  lastSys = null,
  keepAt = 0;

const loadUi = () => {
  const ld = $('load');
  ld.hidden = !(loading || uploads.length || voxLoading > voxQuiet);
  if (!ld.hidden) txt(ld, voxLoading > voxQuiet ? 'Loading blocks' : 'Loading terrain');
};
// How long can the next frame wait when nobody touches anything? Slow things like
// planets only need one after they moved about 0.3 px, the Nether glow every 50 ms
function autoMs() {
  if (!F || playing || travel) return 0;
  const focal = F.h / (2 * TANY);
  let w = 0,
    ms = Infinity;
  if (!fly && F.space > 0) w += ((0.3 * F.space * PI) / 720) * Math.max(1, R / Math.max(F.alt, 1));
  if (bodiesShown()) w += 1.2e-3;
  if (w > 0) ms = clamp((0.3 / (w * focal)) * 1000, 16, 250);
  if (F.crust > 0) ms = Math.min(ms, 50);
  if (bodiesShown() && lastSys)
    for (const b of lastSys.bodies)
      if (b.key === 'nether') {
        const p = skyToScreen(b.dir),
          r = ((b.tan / TANY) * canvas.clientHeight) / 2;
        if (p && r > 3 && p[0] > -r && p[0] < canvas.clientWidth + r && p[1] > -r && p[1] < canvas.clientHeight + r)
          ms = Math.min(ms, 66);
      }
  return ms;
}
const gyScan = { x: NaN, z: NaN, at: 0, y: 0 };

function tick(now) {
  if (glLost) {
    requestAnimationFrame(tick);
    return;
  }
  try {
    step(now);
  } catch (e) {
    // todo tell the user something broke, now the map just freezes
    if (!tick.failed) console.error(e);
    tick.failed = true;
  }
  requestAnimationFrame(tick);
}

let shown = false,
  firstAt = 0;
const baseNone = {};
// wait for the shaders before the first frame, but max 5 s
function firstReady(now) {
  if (!firstAt) firstAt = now;
  if (now - firstAt > 5000) return true;
  if (!allProgs.every((p) => p.later || p.ready())) return false;
  const b = baseOf[dimKey];
  if (!b) return !!baseNone[dimKey];
  return !b.free || (b.painted || 0) > 0 || !!b.pvNone;
}
function step(now) {
  const dtMs = now - last,
    dt = Math.min(0.1, dtMs / 1000);
  last = now;
  if (redrew) adaptBudget(dtMs, now);
  else measureRefresh(dtMs, now);
  redrew = false;
  // at 1x a whole day takes 20 minutes, same as ingame
  if (playing) {
    timeMin = (timeMin + dt * 1.2 * SPEEDS[speedI]) % 1440;
    autoDirty = true;
  }
  if (cloudEvo === null) {
    cloudEvo = timeMin / 60;
    cloudT = timeMin;
  }
  // clouds follow the clock, backward too. Over midnight it takes the short way
  {
    const dT = ((timeMin - cloudT + 2160) % 1440) - 720;
    cloudT = timeMin;
    cloudEvo += dT / 60;
  }
  if (playing && (!travel || travel.phase === 'out')) orbT += dt * SPEEDS[speedI];
  if (playing) animT += dt;
  if (travel) travelStep(now);
  if (playing && F && (bodiesShown() || F.crust > 0)) autoDirty = true;
  if (fly && !travel) flyStep(dt);
  // coasting after a drag (glide and spin). Slows down, stops below 4 px/s
  if (glide && !fly) {
    const gv = Math.hypot(glide[0], glide[1]);
    if (gv < (4 * 2 * cam.dist * TANY) / canvas.clientHeight) glide = null;
    else {
      moveBlocks(glide[0] * dt, glide[1] * dt);
      const k = Math.exp(-dt * 2.6);
      glide = [glide[0] * k, glide[1] * k];
      dirty = true;
    }
  }
  if (spin && !fly) {
    const sp = len(spin);
    if (sp < ((2 * cam.dist * TANY) / canvas.clientHeight / R) * 4) spin = null;
    else {
      turnCam(mul(spin, 1 / sp), sp * dt);
      spin = mul(spin, Math.exp(-dt * 2.6));
      dirty = true;
    }
  }
  if (anim && !fly) {
    const k = smooth(0, 1, (now - anim.t0) / anim.T);
    cam.heading = anim.h0 + (anim.h1 - anim.h0) * k;
    cam.tilt = anim.t + (anim.t1 - anim.t) * k;
    dirty = true;
    if (k >= 1) anim = null;
  }
  if (zoomAnim && (fly || travel || cam.goal !== zoomAnim.d1)) zoomAnim = null;
  if (zoomAnim) {
    const k = (now - zoomAnim.t0) / zoomAnim.T;
    cam.dist = k >= 1 ? zoomAnim.d1 : Math.exp(zoomAnim.l0 + (zoomAnim.l1 - zoomAnim.l0) * smooth(0, 1, k));
    cam.tilt = Math.min(cam.tilt, maxTilt());
    dirty = true;
    if (k >= 1) zoomAnim = null;
  } else if (!fly && !travel && Math.abs(cam.goal - cam.dist) > cam.dist * 0.0005) {
    frame();
    const a = zoomAnchor ? pick(zoomAnchor[0], zoomAnchor[1]) : null;
    cam.dist += (cam.goal - cam.dist) * Math.min(1, dt * 11);
    cam.tilt = Math.min(cam.tilt, maxTilt());
    if (a) moveTo(a, zoomAnchor[0], zoomAnchor[1]);
    dirty = true;
  }
  // the camera looks at the highest ground within 24 blocks, followed slowly so it doesnt hop
  if (!fly) {
    let gy = -1e9;
    const tx0 = xOf(cam.lon),
      tz0 = zOf(cam.lat);
    if (tx0 === gyScan.x && tz0 === gyScan.z && now - gyScan.at < 250) gy = gyScan.y;
    else {
      for (let j = -24; j <= 24; j += 8)
        for (let i = -24; i <= 24; i += 8) {
          const g = terrainAt(tx0 + i, tz0 + j);
          if (g && g.y > gy) gy = g.y;
        }
      if (gy < -1e8) gy = SEA;
      gyScan.x = tx0;
      gyScan.z = tz0;
      gyScan.at = now;
      gyScan.y = gy;
    }
    if (Math.abs(gy - cam.groundY) > 0.05) {
      cam.groundY += (gy - cam.groundY) * Math.min(1, dt * 1.8);
      dirty = true;
    }
    if (cam.tilt > maxTilt() && !anim) {
      cam.tilt = maxTilt();
      dirty = true;
    }
  }
  upload();
  const asked = dirty;
  if (autoDirty && (dirty || now - autoAt >= Math.max(autoWait, potato ? 30 : 0) - 4)) {
    autoDirty = false;
    dirty = true;
  }
  // while something is loading theres a frame at least 4 times a second
  const busy = loading || uploads.length || voxLoading;
  if (busy && now - autoAt >= 250) dirty = true;
  qualityStep(now, dirty && !busy);
  if (!dirty && F) {
    if (uiDirty) {
      uiDirty = false;
      coordsUi();
      playersUi();
      loadUi();
    }
    if (now - keepAt > 2000) {
      keepAt = now;
      const ck = covKey;
      select();
      selectVox();
      if (covKey !== ck) dirty = true;
    }
  }
  // first frame waits for shaders and the preview. After it, the put off shaders start compiling
  if (dirty && !shown) {
    frame();
    freeTick();
    if (!firstReady(now)) return;
    shown = true;
    for (const q of allProgs) q.start();
  }
  if (dirty) {
    dirty = false;
    uiDirty = false;
    flowAt = performance.now();
    redrew = true;
    drewAt = flowAt;
    autoAt = now;
    keepAt = now;
    frame();
    select();
    selectVox();
    draw();
    timeUi();
    coordsUi();
    playersUi();
    writeHash();
    evict();
    autoWait = autoMs();
    if (fly && document.pointerLockElement === canvas) {
      const mx = canvas.clientWidth / 2,
        my = canvas.clientHeight / 2,
        b = travel ? null : bodyAt(mx, my);
      if (b !== hoverBody) {
        hoverBody = b;
        tipUi(b, mx, my);
      }
    }
    // the compass of the game, 32 pictures. Picture 16 points up, the number grows clockwise
    const ci = (((16 - Math.round((cam.heading / (2 * Math.PI)) * 32)) % 32) + 32) % 32;
    if (ci >= 0 && ci !== compassI) {
      compassI = ci;
      pxSvg($('compass'), pxPic('compass_' + String(ci).padStart(2, '0')), () => compassI === ci);
    }
    loadUi();
  }
}
for (const k of Object.keys(DIMS)) {
  const b = $('dim-' + k);
  if (b) b.onclick = () => travelTo(k);
}
dimUi();
loadIndex();
loadBases();
loadLive();
setInterval(loadIndex, 60000);
setInterval(loadBases, 300000);
setInterval(loadLive, 2000);
readHash();
playUi();
speedUi();
requestAnimationFrame(tick);
