// Worker. Fetches and unpacks tiles and voxel patches, so the main thread
// never stalls on a big patch

'use strict';
importScripts('demo.js', 'tilecode.js', 'voxcode.js');
onmessage = async (e) => {
  const { id, url } = e.data;
  // downloads of a worker dont show up in the resource list of the page, so it asks here
  if (e.data.net)
    return postMessage({
      id,
      ok: true,
      net: performance.getEntriesByType('resource').map((r) => [r.name, r.transferSize, Math.round(r.responseEnd)]),
    });
  if (e.data.vox) {
    let status = 0;
    try {
      const r = await fetch(e.data.vox);
      status = r.status;
      if (!r.ok) throw new Error(r.status);
      const p = self.VoxCode.unpack(new Uint8Array(await r.arrayBuffer()), e.data.max);
      return postMessage({ id, ok: true, ...p }, [p.body.buffer, p.ids.buffer]);
    } catch (err) {
      return postMessage({ id, ok: false, status });
    }
  }
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    const t = self.TileCode.forPage(new Uint8Array(await r.arrayBuffer()));
    // buffers are handed over, not copied
    postMessage({ id, ok: true, names: t.names, A: t.A, B: t.B, biome: t.biome, hgt: t.hgt, S: t.S }, [
      t.A.buffer,
      t.B.buffer,
      t.biome.buffer,
      t.hgt.buffer,
      t.S.buffer,
    ]);
  } catch (err) {
    // the http status rides along in the error message
    postMessage({ id, ok: false, status: +err.message || 0 });
  }
};
