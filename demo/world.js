window.WORLDS = {
  overworld: { rx: 131072, rz: 131072, maxL: 8, id: 'minecraft:overworld', zeq: 0, planet: 98304, free: true, cs: 1, mid: [-128, 64], near: 600, far: 12000, grow: 1.2, look: [20900,-6000] },
  nether: { rx: 131072, rz: 131072, maxL: 8, id: 'minecraft:the_nether', zeq: 0, cut: 96, planet: 12288, free: true, cs: 8, mid: [0, 0], near: 300, far: 2000, grow: 1.3 },
  end: { rx: 131072, rz: 131072, maxL: 8, id: 'minecraft:the_end', zeq: 0, planet: 24576, free: true, cs: 1, mid: [0, 0], near: 200, far: 3000, grow: 1.2 },
};
window.WORLD = window.WORLDS.overworld;
