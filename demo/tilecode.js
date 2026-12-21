// Unpacks map tiles.
// The other side is TileCode.java in the mod, the two have to change together

(function (root) {
  'use strict';
  // a tile is 512 cells wide. K packs a horizon angle of 0-90 degrees into 0-255
  const N = 512,
    NN = N * N,
    K = 255 / (Math.PI / 2),
    NONE = -32768;
  const guess = (a, b, c) =>
    c >= (a > b ? a : b) ? (a < b ? a : b) : c <= (a < b ? a : b) ? (a > b ? a : b) : a + b - c;
  // heights come as the miss of a guess from the 3 cells already known. This adds it back
  function medInv(d, out, step, off) {
    const p = new Uint8Array(NN);
    for (let z = 0, i = 0; z < N; z++)
      for (let x = 0; x < N; x++, i++) {
        p[i] = d[i] + guess(x ? p[i - 1] : 0, z ? p[i - N] : 0, x && z ? p[i - N - 1] : 0);
        out[i * step + off] = p[i];
      }
  }
  // height = 10 bits (8 in byte 0, 2 in byte 1). Flag 4 in byte 1 = the cell has data
  function topOf(B) {
    const top = new Int16Array(NN);
    for (let i = 0; i < NN; i++) {
      const hi = B[i * 4 + 1];
      top[i] = hi & 4 ? B[i * 4] | ((hi & 3) << 8) : NONE;
    }
    return top;
  }
  // Steepest sight line to the west and east of every cell
  function horizons(top, hulls, B) {
    const sx = new Int32Array(3 * N),
      sh = new Int32Array(3 * N),
      start = new Int32Array(2 * N + 1);
    for (let k = 0; k < 2 * N; k++) start[k + 1] = start[k] + hulls.cnt[k];
    for (let z = 0; z < N; z++) {
      for (let dir = 0; dir < 2; dir++) {
        // starts with what sticks out of the neighbor tile (a mountain next door still counts)
        let sp = 0;
        for (let k = start[dir * N + z], e = start[dir * N + z + 1]; k < e; k++) {
          sx[sp] = hulls.x[k];
          sh[sp++] = hulls.h[k];
        }
        for (let k = 0; k < N; k++) {
          const i = dir ? N - 1 - k : k,
            hi = top[z * N + i];
          if (hi === NONE) continue;
          while (
            sp >= 2 &&
            (sh[sp - 2] - hi) * Math.abs(i - sx[sp - 1]) >= (sh[sp - 1] - hi) * Math.abs(i - sx[sp - 2])
          )
            sp--;
          let s = 0;
          if (sp) s = (sh[sp - 1] - hi) / Math.abs(i - sx[sp - 1]);
          B[(z * N + i) * 4 + (dir ? 2 : 3)] = s > 0 ? Math.min(255, Math.round(Math.atan(s) * K)) : 0;
          sx[sp] = i;
          sh[sp++] = hi;
        }
      }
    }
  }
  function unpack(raw) {
    if (raw[0] !== 67 || raw[1] !== 77 || raw[2] !== 84 || raw[3] !== 50) throw new Error('Bad tile');
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength),
      L = raw[4],
      flags = raw[5],
      nl = dv.getUint32(8, true);
    let end = 12 + nl;
    while (end > 12 && raw[end - 1] === 0) end--;
    const names = new TextDecoder().decode(raw.subarray(12, end));
    const A = new Uint8Array(NN * 4),
      B = new Uint8Array(NN * 4);
    let o = 12 + nl;
    A.set(raw.subarray(o, o + 4 * NN));
    o += 4 * NN;
    medInv(raw.subarray(o, o + NN), B, 4, 0);
    o += NN;
    for (let i = 0; i < NN; i++) B[i * 4 + 1] = raw[o + i];
    o += NN;
    // coarse levels ship their horizons ready, in 6 bits
    if (flags & 2) for (let c = 2; c < 4; c++, o += NN) for (let i = 0; i < NN; i++) B[i * 4 + c] = raw[o + i] << 2;
    const C = raw.slice(o, o + NN);
    o += NN;
    // level 0 only ships what sticks out of its neighbors, the horizons are worked out here
    if (flags & 1) {
      const T = dv.getUint32(o, true),
        cnt = new Uint16Array(2 * N),
        x = new Int16Array(T),
        h = new Int16Array(T);
      o += 4;
      for (let k = 0; k < 2 * N; k++, o += 2) cnt[k] = dv.getUint16(o, true);
      for (let k = 0; k < T; k++, o += 2) x[k] = dv.getInt16(o, true);
      for (let k = 0; k < T; k++, o += 2) h[k] = dv.getInt16(o, true);
      horizons(topOf(B), { cnt, x, h }, B);
    }
    return { L, names, A, B, C };
  }
  function forPage(raw) {
    const t = unpack(raw),
      B = t.B,
      hgt = new Uint16Array(NN),
      S = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < NN; i++) {
      const hi = B[i * 4 + 1];
      hgt[i] = hi & 4 ? B[i * 4] | ((hi & 3) << 8) : 0xffff;
    }
    // S = small 64x64 height map, mean of 8x8 cells, in quarter blocks
    for (let j = 0; j < 64; j++)
      for (let i = 0; i < 64; i++) {
        let sum = 0,
          n = 0;
        for (let b = 0; b < 8; b++)
          for (let a = 0; a < 8; a++) {
            const h = hgt[(j * 8 + b) * N + i * 8 + a];
            if (h !== 0xffff) {
              sum += h;
              n++;
            }
          }
        const v = Math.round((n ? sum / n : 127) * 4);
        S[(j * 64 + i) * 4] = v & 255;
        S[(j * 64 + i) * 4 + 1] = v >> 8;
      }
    return { names: JSON.parse(t.names), A: t.A, B, biome: t.C, hgt, S };
  }
  const api = { N, NONE, medInv, topOf, horizons, unpack, forPage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TileCode = api;
})(typeof self !== 'undefined' ? self : this);
