/*
 * The night sky behind the world. Star fields, nebulae, named stars and planets.
 * The data in sky/sky.json comes from the Stellar View mod, so the sky here
 * matches what players see ingame with that mod.
 */

const DEG = Math.PI / 180;
// ra, dec (degrees) -> direction. y points to the north pole of the sky
const dirOf = (ra, dec) => [
  Math.cos(dec * DEG) * Math.cos(ra * DEG),
  Math.sin(dec * DEG),
  Math.cos(dec * DEG) * Math.sin(ra * DEG),
];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

// Sprites are drawn as points. Whatever is behind the camera gets thrown off screen
const VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aDir; layout(location=1) in float aSize; layout(location=2) in vec4 aCol;
uniform mat3 uRot; uniform vec2 uTan; uniform float uPx;
out vec4 vCol;
void main() {
  vec3 v = uRot * aDir;
  gl_Position = v.z > -0.02 ? vec4(3.0, 3.0, 3.0, 1.0) : vec4(v.x / -v.z / uTan.x, v.y / -v.z / uTan.y, 0.999, 1.0);
  gl_PointSize = max(1.0, aSize * uPx); vCol = aCol;
}`;
// uMode 0 = plain dot, 1 = texture added on top, 2 = texture with normal alpha
const FS = `#version 300 es
precision mediump float;
in vec4 vCol; uniform sampler2D uTex; uniform float uMode, uFade; out vec4 o;
void main() {
  if (uMode < 0.5) { o = vec4(vCol.rgb * vCol.a * uFade, 0.0); return; }
  vec4 t = texture(uTex, gl_PointCoord);
  float a = t.a * vCol.a * uFade;
  o = uMode < 1.5 ? vec4(t.rgb * vCol.rgb * a, 0.0) : vec4(t.rgb * vCol.rgb * a, a);
}`;

/*
 * java.util.Random, bit for bit. The stars only land where Stellar View puts
 * them ingame if every random number is exactly the one Java would give.
 * JS has no 64 bit ints, so the 48 bit state lives in two halves of 24.
 */
function javaRandom(seed) {
  let hi = (Math.floor(seed / 16777216) ^ 0x5de) & 0xffffff,
    lo = ((seed & 0xffffff) ^ 0xece66d) & 0xffffff;
  const next = (bits) => {
    const p = lo * 0xece66d + 0xb,
      c = Math.floor(p / 16777216),
      h = hi * 0xece66d + lo * 0x5de + c;
    lo = p - c * 16777216;
    hi = h - Math.floor(h / 16777216) * 16777216;
    return Math.floor((hi * 16777216 + lo) / Math.pow(2, 48 - bits)) | 0;
  };
  const R = {
    nextInt: () => next(32),
    nextDouble: () => (next(26) * 134217728 + next(27)) * 1.1102230246251565e-16,
    nextFloat: () => next(24) / 16777216,
    intRange(origin, bound) {
      let r = next(32);
      const n = bound - origin,
        m = n - 1;
      if ((n & m) === 0) return (r & m) + origin;
      for (let u = r >>> 1; ((u + m - (r = u % n)) | 0) < 0; u = next(32) >>> 1);
      return r + origin;
    },
    floatRange(origin, bound) {
      let r = Math.fround(Math.fround(R.nextFloat() * Math.fround(bound - origin)) + origin);
      // Java steps one float down here. In JS that has to go through the bits
      if (r >= bound) {
        const a = new Float32Array([bound]),
          i = new Int32Array(a.buffer);
        i[0]--;
        r = a[0];
      }
      return r;
    },
  };
  return R;
}
const DEFAULT_DUST = [
  {
    rgb: { red: 107, green: 107, blue: 107 },
    min_size: 2,
    max_size: 7,
    min_brightness: 255,
    max_brightness: 255,
    weight: 1,
  },
];

// Builds a star field the way Stellar View does.
// DONT reorder the random calls in here, every single one has to stay in step with the mod
export function skyGen(field, starTypes, dustTypes) {
  const f32 = Math.fround,
    D2R = Math.PI / 180,
    ar = field.axis_rotation || { x_axis: 0, y_axis: 0, z_axis: 0 },
    ax = ar.x_axis * D2R,
    ay = ar.y_axis * D2R,
    az = ar.z_axis * D2R;
  const one = { x: 1, y: 1, z: 1 },
    ss = field.star_stretch || one,
    ds = field.dust_cloud_stretch || one,
    arms = field.spiral_arms || [];
  const clumpStars = field.clump_stars_in_center !== false,
    clumpDust = field.clump_dust_clouds_in_center !== false;
  // 3 detail groups by how far a star type stays visible. Each group has its own random
  const lodOf = (d) => (d >= 10000000 ? 0 : d >= 5000000 ? 1 : 2),
    lod = [[], [], []],
    weight = [0, 0, 0];
  for (const t of starTypes) {
    const k = lodOf(t.max_visible_distance === undefined ? Infinity : t.max_visible_distance);
    lod[k].push(t);
    weight[k] += t.weight;
  }
  const total = weight[0] + weight[1] + weight[2],
    D = field.diameter_ly,
    mult = D / 30,
    stars = [],
    dust = [];
  const pick = (types, sum, random, plus) => {
    let i = 0;
    for (let w = random.intRange(0, sum + plus); i < types.length - 1; i++) {
      w -= types[i].weight;
      if (w <= 0) break;
    }
    return types[i];
  };
  const size = (t, random) => {
    const a = f32(t.min_size),
      b = f32(t.max_size);
    return a === b ? b : random.floatRange(a, b);
  };
  const bright = (t, random) =>
    t.min_brightness === t.max_brightness ? t.max_brightness : random.intRange(t.min_brightness, t.max_brightness + 1);
  const rotate = (x, y, z) => {
    let c = Math.cos(ay),
      s = Math.sin(ay);
    const x1 = x * c + z * s,
      z1 = -x * s + z * c;
    c = Math.cos(az);
    s = Math.sin(az);
    const x2 = x1 * c - y * s,
      y2 = x1 * s + y * c;
    c = Math.cos(ax);
    s = Math.sin(ax);
    return [x2, y2 * c - z1 * s, y2 * s + z1 * c];
  };
  const share = (n, k) => Math.trunc(f32(n * f32(weight[k] / total))),
    n1 = share(field.stars, 0),
    n2 = share(field.stars, 1),
    counts = [n1, n2, field.stars - n1 - n2];
  const newStar = (k, random, v) => {
    const t = pick(lod[k], weight[k], random, 0),
      b = bright(t, random),
      s = size(t, random),
      rot = random.nextDouble() * Math.PI * 2;
    stars.push({
      lod: k + 1,
      x: v[0],
      y: v[1],
      z: v[2],
      rgb: t.rgb,
      bright: b,
      size: s,
      rot,
      maxDist: t.max_visible_distance,
    });
  };
  for (let k = 0; k < 3; k++) {
    const random = javaRandom(field.seed + k);
    for (let i = 0; i < counts[k]; i++) {
      const dist = clumpStars ? random.nextDouble() : Math.cbrt(random.nextDouble()),
        theta = random.nextDouble() * 2 * Math.PI,
        phi = Math.acos(2 * random.nextDouble() - 1),
        r = dist * D;
      newStar(
        k,
        random,
        rotate(
          r * Math.sin(phi) * Math.sin(theta) * ss.x,
          r * Math.cos(phi) * ss.y,
          r * Math.sin(phi) * Math.cos(theta) * ss.z,
        ),
      );
    }
    for (const arm of arms) {
      const a1 = share(arm.stars, 0),
        a2 = share(arm.stars, 1),
        m = k === 0 ? a1 : k === 1 ? a2 : arm.stars - a1 - a2,
        rotA = arm.arm_rotation * D2R,
        clump = arm.clump_stars_in_center !== false;
      for (let i = 0; i < m; i++) {
        const progress = i / m,
          phi = arm.arm_length * Math.PI * progress - rotA,
          r = 5 * (phi + rotA);
        const dist = clump ? random.nextDouble() : Math.cbrt(random.nextDouble()),
          theta = random.nextDouble() * 2 * Math.PI,
          sp = Math.acos(2 * random.nextDouble() - 1),
          rr = dist * arm.arm_thickness,
          q = arm.arm_thickness / (progress * 1.5);
        newStar(
          k,
          random,
          rotate(
            (r * Math.cos(phi) + rr * Math.sin(sp) * Math.sin(theta) * q) * mult,
            rr * Math.cos(sp) * q * mult,
            (r * Math.sin(phi) + rr * Math.sin(sp) * Math.cos(theta) * q) * mult,
          ),
        );
      }
    }
  }
  const random = javaRandom(field.seed),
    own = (field.dust_cloud_info && dustTypes[field.dust_cloud_info]) || DEFAULT_DUST,
    sum = (ts) => ts.reduce((n, t) => n + t.weight, 0);
  const newDust = (types, v, k) => {
    const t = pick(types, sum(types), random, 1),
      s = size(t, random) * k,
      b = bright(t, random),
      rot = random.nextDouble() * Math.PI * 2;
    dust.push({ x: v[0], y: v[1], z: v[2], rgb: t.rgb, bright: b, size: s, rot });
  };
  for (let i = 0; i < (field.dust_clouds || 0); i++) {
    const dist = clumpDust ? random.nextDouble() : Math.cbrt(random.nextDouble()),
      theta = random.nextDouble() * 2 * Math.PI,
      phi = Math.acos(2 * random.nextDouble() - 1),
      r = dist * D;
    newDust(
      own,
      rotate(
        r * Math.sin(phi) * Math.sin(theta) * ds.x,
        r * Math.cos(phi) * ds.y,
        r * Math.sin(phi) * Math.cos(theta) * ds.z,
      ),
      1,
    );
  }
  for (const arm of arms) {
    const n = arm.dust_clouds || 0,
      rotA = arm.arm_rotation * D2R,
      types = (arm.dust_cloud_info && dustTypes[arm.dust_cloud_info]) || own;
    for (let i = 0; i < n; i++) {
      const progress = i / n,
        phi = arm.arm_length * Math.PI * progress - rotA,
        r = 5 * (phi + rotA);
      // 3 rolls thrown away, only to stay in step with the mod
      random.nextDouble();
      random.nextDouble();
      random.nextDouble();
      newDust(types, rotate(r * Math.cos(phi) * mult, 0, r * Math.sin(phi) * mult), 1 / (progress + 1) + 0.2);
    }
  }
  return { stars, dust };
}

// quads for the star fields. Every one is turned by its own angle, GL points cant do that
const VSQ = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos;
layout(location=1) in vec3 aDir;
layout(location=2) in vec2 aSR;
layout(location=3) in vec4 aCol;
uniform mat3 uRot; uniform vec2 uTan;
out vec4 vCol; out vec2 vUv;
void main() {
  float xz = length(aDir.xz), sT = xz > 0.0 ? aDir.x / xz : 0.0, cT = xz > 0.0 ? aDir.z / xz : 1.0;
  float sR = sin(aSR.y), cR = cos(aSR.y), h = (aPos.x * cR - aPos.y * sR) * aSR.x, w = (aPos.y * cR + aPos.x * sR)
      * aSR.x, hxz = -h * aDir.y;
  vec3 v = uRot * (aDir * 100.0 + vec3(hxz * sT - w * cT, h * xz, w * sT + hxz * cT));
  gl_Position = vec4(v.x / uTan.x, v.y / uTan.y, -0.999 * v.z, -v.z);
  vCol = aCol; vUv = aPos * 0.5 + 0.5;
}`;
const FSQ = `#version 300 es
precision mediump float;
in vec4 vCol; in vec2 vUv; uniform sampler2D uTex; uniform float uFade; out vec4 o;
void main() { vec4 t = texture(uTex, vUv); o = vec4(t.rgb * vCol.rgb * (t.a * vCol.a * uFade), 0.0); }`;

// Stellar View positions live in another frame than my ra/dec directions. This lines them up
const MOD_FRAME = (() => {
  const c = Math.cos(Math.PI / 3),
    s = Math.sin(Math.PI / 3);
  return [
    [c, -s, 0],
    [-s, -c, 0],
    [0, 0, -1],
  ];
})();
const mulFrame = (rot) => {
  const o = new Array(9);
  for (let j = 0; j < 3; j++)
    for (let i = 0; i < 3; i++)
      o[j * 3 + i] = rot[i] * MOD_FRAME[0][j] + rot[3 + i] * MOD_FRAME[1][j] + rot[6 + i] * MOD_FRAME[2][j];
  return o;
};

export function createSky(gl, program) {
  const prog = program(VS, FS),
    progQ = program(VSQ, FSQ),
    textures = new Map();
  let ready = false,
    modBatches = [],
    modSprites = [],
    modData = null,
    onReady = () => {};
  const corners = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, corners);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  // one quad per instance, 9 floats each (direction 3, size 1, rotation 1, color 4)
  function quads(list, tex) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(list), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 36, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 36, 12);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 36, 20);
    gl.vertexAttribDivisor(3, 1);
    gl.bindVertexArray(null);
    return { vao, n: list.length / 9, tex };
  }
  function buildMod(sky) {
    const stars = [],
      dust = [],
      M = sky.mod;
    for (const f of M.fields) {
      const g = skyGen(f, M.starTypes, M.dust),
        c = f.at,
        far = Math.hypot(c[0], c[1], c[2]),
        lods = far >= 10000000 ? 1 : far >= 5000000 ? 2 : 3;
      for (const s of g.stars) {
        const x = s.x + c[0],
          y = s.y + c[1],
          z = s.z + c[2],
          d = Math.hypot(x, y, z);
        // too far to be seen, or a detail group this field is too far away for
        if (!(d <= s.maxDist) || s.lod > lods) continue;
        // size and brightness drop with distance, but never all the way to nothing
        let h = s.size * 4;
        h -= (h * d) / 1000000;
        if (h < 0.08) h = 0.08;
        let a = s.bright / 255;
        const lo = a * 0.1;
        a -= d / 100000;
        if (a < lo) a = lo;
        stars.push(x / d, y / d, z / d, h, s.rot, s.rgb.red / 255, s.rgb.green / 255, s.rgb.blue / 255, a);
      }
      if (lods > 1)
        for (const s of g.dust) {
          const x = s.x + c[0],
            y = s.y + c[1],
            z = s.z + c[2],
            d = Math.hypot(x, y, z);
          if (!(d <= 10000000)) continue;
          const S = s.size * 4,
            A = s.bright / 255,
            h = Math.min(50, Math.max(S * 0.04, (100000 * S) / d)),
            a = Math.min(0.025, Math.max(A * 0.005, (100000 * A) / d));
          dust.push(x / d, y / d, z / d, h, s.rot, s.rgb.red / 255, s.rgb.green / 255, s.rgb.blue / 255, a);
        }
    }
    modBatches = [quads(dust, texture('dust_cloud', true)), quads(stars, texture('star', false))];
  }
  function texture(name, smooth) {
    let t = textures.get(name);
    if (t) return t;
    t = gl.createTexture();
    textures.set(name, t);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    const img = new Image();
    img.onload = () => {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      const f = smooth ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      onReady();
    };
    img.src = 'sky/tex/' + name + '.png';
    return t;
  }
  function batch(points, mode, tex) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.bindVertexArray(null);
    return { vao, n: points.length / 8, mode, tex };
  }
  // The sprites (nebulae, named stars, planets) from sky.json
  function build(sky) {
    // planets just sit at made up angles around the sky, no orbits here
    const planetAt = { mercury: 18, venus: 42, mars: 104, jupiter: 152, saturn: 214, uranus: 263, neptune: 308 };
    for (const s of sky.sprites) {
      let d, base;
      if (s.kind === 'planet') {
        const a = planetAt[s.name] * DEG;
        d = norm([Math.sin(a), 0.05 * Math.sin(a * 3), Math.cos(a)]);
        base = 9;
      } else {
        d = dirOf(s.ra, s.dec);
        base = s.kind === 'nebula' ? 30 : 11;
      }
      const dm = s.at ? norm(s.at) : null;
      for (const l of s.layers) {
        const halo = l.tex === 'halo_template',
          k =
            s.kind === 'planet'
              ? (halo ? 1.6 : 1) * (4 + l.min * 9)
              : halo
                ? base * 1.9
                : base * (s.kind === 'star' ? l.min : 1);
        const dir = dm || d;
        modSprites.push(
          Object.assign(
            batch(
              [
                dir[0],
                dir[1],
                dir[2],
                k,
                l.rgba[0] / 255,
                l.rgba[1] / 255,
                l.rgba[2] / 255,
                (l.rgba[3] / 255) * (halo ? 0.1 : 1),
              ],
              halo || (l.blend && s.kind !== 'planet') ? 1 : 2,
              texture(l.tex, halo),
            ),
            { bright: s.kind === 'star' || s.kind === 'planet', framed: !!dm },
          ),
        );
      }
    }
    ready = true;
  }
  fetch('sky/sky.json')
    .then((r) => r.json())
    .then((j) => {
      build(j);
      modData = j;
      onReady();
    })
    .catch((e) => console.error('Sky failed', e));
  return {
    set onReady(f) {
      onReady = f;
    },
    draw(rot, tan, px, fade, fadeB, mod) {
      if (!ready || Math.max(fade, fadeB, mod.fade) <= 0.01) return;
      // star fields are built lazily, on the first frame that really shows the sky
      if (modData) {
        buildMod(modData);
        modData = null;
      }
      const framed = mulFrame(mod.rot);
      gl.enable(gl.BLEND);
      // premultiplied colors. Alpha 0 from the shader simply adds the light on top
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0);
      if (mod.fade > 0.004) {
        gl.useProgram(progQ.p);
        gl.uniformMatrix3fv(progQ.u.uRot, false, framed);
        gl.uniform2f(progQ.u.uTan, tan[0], tan[1]);
        gl.uniform1i(progQ.u.uTex, 0);
        gl.uniform1f(progQ.u.uFade, mod.fade);
        for (const b of modBatches) {
          gl.bindTexture(gl.TEXTURE_2D, b.tex);
          gl.bindVertexArray(b.vao);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.n);
        }
      }
      gl.useProgram(prog.p);
      gl.uniform2f(prog.u.uTan, tan[0], tan[1]);
      gl.uniform1f(prog.u.uPx, px);
      gl.uniform1i(prog.u.uTex, 0);
      for (const b of modSprites) {
        gl.uniformMatrix3fv(prog.u.uRot, false, b.framed ? framed : rot);
        gl.uniform1f(prog.u.uMode, b.mode);
        gl.uniform1f(prog.u.uFade, b.bright ? fadeB : Math.min(1, mod.fade));
        if (b.tex) gl.bindTexture(gl.TEXTURE_2D, b.tex);
        gl.bindVertexArray(b.vao);
        gl.drawArrays(gl.POINTS, 0, b.n);
      }
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    },
  };
}
