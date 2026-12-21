// Unpacks voxel patches.
// The other side is VoxCode.java in the mod

(function (root) {
  'use strict';
  const HEAD = 28;
  const u16 = (b, o) => b[o] | (b[o + 1] << 8),
    u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const cellOf = (L) => (L ? 16 << L : 128);
  // maxQuads cuts the patch short if it holds more quads than the page wants to take
  function unpack(raw, maxQuads) {
    if (raw[0] !== 67 || raw[1] !== 77 || raw[2] !== 86 || raw[3] !== 52) throw new Error('Bad patch');
    const y0 = (u16(raw, 4) << 16) >> 16,
      nTex = u16(raw, 6),
      nAll = u32(raw, 8),
      w = u32(raw, 16),
      L = w >>> 28,
      C = cellOf(L),
      nShapes = u32(raw, 20),
      tb = nTex * 2;
    const nq = Math.min(nAll, maxQuads === undefined ? nAll : maxQuads),
      nSolid = Math.min(u32(raw, 12), nq),
      nBush = Math.min(w & 0x0fffffff, nSolid);
    const ids = new Uint16Array(nTex);
    for (let i = 0; i < nTex; i++) ids[i] = u16(raw, HEAD + i * 2);
    const body = new Uint8Array(nq * 64);
    let flow = false,
      o = HEAD + tb,
      end;
    // plain layout = 16 planes, each holds one byte of every vertex. Woven back together here
    if (raw[24] === 1) {
      const nvAll = nAll * 4,
        nv = nq * 4;
      end = o + 16 * nvAll;
      for (let k = 0; k < 16; k++) {
        const pl = o + k * nvAll;
        for (let j = 0, q = k; j < nv; j++, q += 16) body[q] = raw[pl + j];
      }
    } else {
      // packed layout = a quad points to a shared shape (4 corners) and only says where it sits
      const sh0 = o,
        rec = sh0 + nShapes * 33,
        cell = rec + nAll * 8,
        shade = cell + nAll * 4,
        sky = shade + nAll,
        blk = sky + nAll * 2;
      end = blk + nAll * 2;
      let cx = 0,
        cy = 0,
        cz = 0;
      for (let i = 0, q = 0; i < nq; i++) {
        const r = rec + i * 8,
          s = sh0 + u16(raw, r) * 33,
          sd = raw[shade + i],
          fl = raw[r + 7];
        // cell coords come as steps from the previous quad
        cx = (cx + raw[cell + i]) & 255;
        cz = (cz + raw[cell + nAll + i]) & 255;
        cy = (cy + (raw[cell + 2 * nAll + i] | (raw[cell + 3 * nAll + i] << 8))) & 65535;
        for (let c = 0; c < 4; c++, q += 16) {
          const p = s + 1 + c * 8,
            x = cx * C + ((u16(raw, p) << 16) >> 16),
            y = cy * C + ((u16(raw, p + 2) << 16) >> 16),
            z = cz * C + ((u16(raw, p + 4) << 16) >> 16);
          body[q] = x & 255;
          body[q + 1] = (x >> 8) & 255;
          body[q + 2] = y & 255;
          body[q + 3] = (y >> 8) & 255;
          body[q + 4] = z & 255;
          body[q + 5] = (z >> 8) & 255;
          body[q + 6] = raw[p + 6];
          body[q + 7] = raw[p + 7];
          body[q + 8] = raw[r + 2];
          body[q + 9] = raw[r + 3];
          body[q + 10] = raw[r + 4];
          body[q + 11] = raw[r + 5];
          body[q + 12] = raw[r + 6];
          body[q + 13] = fl | ((sd >> (c * 2)) & 3);
          body[q + 14] = raw[s];
          const h = i * 2 + (c >> 1),
            n = (c & 1) * 4;
          body[q + 15] = (((raw[sky + h] >> n) & 15) << 4) | ((raw[blk + h] >> n) & 15);
        }
      }
    }
    for (let q = 13; q < body.length; q += 64)
      if (body[q] & 64) {
        flow = true;
        break;
      }
    // optional DYN1 tail with names of dynamic textures, ids from 0xff00 up point into it
    const dyn = [];
    if (raw.length >= end + 6 && raw[end] === 68 && raw[end + 1] === 89 && raw[end + 2] === 78 && raw[end + 3] === 49) {
      let p = end + 6;
      for (let i = u16(raw, end + 4); i > 0 && p < raw.length; i--) {
        const n = raw[p++];
        let s = '';
        for (let k = 0; k < n && p + k < raw.length; k++) s += String.fromCharCode(raw[p + k]);
        p += n;
        dyn.push(s);
      }
    }
    return { y0, ids, nAll, nq, nSolid, nBush, L, body, flow, dyn };
  }
  const api = { unpack, cellOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoxCode = api;
})(typeof self !== 'undefined' ? self : this);
