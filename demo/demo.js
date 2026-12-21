// This copy of the map has no server behind it. Everything the server would answer lies here as files
(() => {
  'use strict';
  // first view: day, night and the lights of the towns in one picture. The whole planet fits on a phone too
  if (self.document && !location.hash) {
    let cube = false;
    try {
      cube = localStorage.getItem('shape') === 'cube';
    } catch (e) {}
    const fit = (31291 / Math.sin(Math.atan((0.335 * innerWidth) / innerHeight)) - 31291) * (cube ? 1.35 : 1);
    history.replaceState(null, '', '#20900,-6000,' + Math.max(cube ? 143600 : 64000, fit).toFixed(0) + ',0,0,930');
  }
  const real = self.fetch.bind(self),
    root = new URL('.', self.document ? self.document.baseURI : self.location.href).href,
    facts = real(root + 'demo.json').then((r) => r.json());
  const unpack = async (b) =>
    b[0] === 31 && b[1] === 139
      ? new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
      : b;
  const file = async (p) => {
    const r = await real(root + p + '.gz');
    if (!r.ok) throw new Error(r.status);
    return unpack(new Uint8Array(await r.arrayBuffer()));
  };
  const say = (b, h) => new Response(b, { headers: h || {} }),
    none = () => new Response('', { status: 404 });
  // the textures come in one file. The page asks for a few of them at a time, so they are cut out of it
  let pack = null,
    lamps = null;
  const textures = async (ids) => {
    pack ||= Promise.all([facts, file('tx'), file('texsizes')]).then(([f, all, sizes]) => {
      const at = new Map();
      let o = 0;
      for (const id of f.tx) {
        const n = [16, 64, 128][sizes[id] || 0] ** 2 * 4;
        at.set(id, all.subarray(o, (o += n)));
      }
      return { at, sizes };
    });
    const { at, sizes } = await pack,
      parts = ids.map((id) => at.get(id) || new Uint8Array([16, 64, 128][sizes[id] || 0] ** 2 * 4));
    return new Blob(parts);
  };
  self.fetch = async (u, o) => {
    const full = new URL(typeof u === 'string' ? u : u.url || u, root).href;
    if (!full.startsWith(root)) return real(u, o);
    const p = full.slice(root.length).replace(/[?#].*$/, '');
    if (p === 'api/live') return say('{"players":[],"age":1}');
    if (p === 'texsizes') return say(await file(p), { 'X-Assets': '1' });
    if (p.startsWith('tx/')) return say(await textures(p.slice(3).split(',').map(Number)));
    const m = /^(?:d\/([a-z]+)\/)?(t|v|api\/pv|api)\/(.+)$/.exec(p);
    if (!m) return real(u, o);
    const f = await facts;
    if (f.meta[p]) return say(JSON.stringify(f.meta[p]), { 'Content-Type': 'application/json' });
    if (m[3] === 'lights') {
      // the lights of one whole planet. They go around with the camera, so its other side is never dark
      const b = (await (lamps ||= file('lights'))).slice(),
        v = new DataView(b.buffer),
        q = new URL(full).searchParams;
      ['x', 'z'].forEach((k, j) => {
        const c = +q.get(k) || 0;
        for (let i = 8 + j * 4; i + 4 <= b.length; i += 12) v.setInt32(i, v.getInt32(i, true) + 98304 * Math.round((c - v.getInt32(i, true)) / 98304), true);
      });
      return say(b);
    }
    const h = f.have[m[1] || 'overworld'],
      [L, x, z] = m[3].split('/').map(Number),
      r = h && h[m[2] === 'api/pv' ? 'pv' : m[2]] && h[m[2] === 'api/pv' ? 'pv' : m[2]][L];
    if (!r || x < r[0] || x > r[1] || z < r[2] || z > r[3] || h.no.includes(m[2] + '/' + m[3])) return none();
    try {
      return say(await file(p));
    } catch (e) {
      return new Response('', { status: +e.message || 503 });
    }
  };
})();
