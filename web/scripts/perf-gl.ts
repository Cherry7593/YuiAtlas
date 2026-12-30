/** Manual real-WebGL2 regression fixture. Bundle twice and run in the same page (docs/web-perf-notes.md). */
import { meshLod0 } from '../src/mesh/lod0';
import { meshMacroLodN } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import { emptyMesh, FLAG_WATER, VertexWriter } from '../src/mesh/vertex';
import { Camera } from '../src/render/camera';
import { initRenderer } from '../src/render/renderer';
import { crc32 } from '../src/vmap/codec';

function swatch(size: number, color: string) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, size, size);
  return c;
}

// Alternating pages exercise sorted draw offsets, the 16-bit path and the restart boundary.
function water(quads: number) {
  const w = new VertexWriter();
  const corners = [[0, 0], [0, 1], [1, 1], [1, 0]] as const;
  for (let i = 0; i < quads; i++) {
    const v = w.beginQuad(), x = i % 64, z = (i >> 6) % 64, y = 56 + Math.floor(i / 4096) * 0.65;
    corners.forEach(([dx, dz], k) => w.vertex(v + k, x + dx, y, z + dz, dx, dz, -1, 1 + i % 2, 0x99ffff, 255, 255, 0, FLAG_WATER | 1, 0));
  }
  return { quads, vertices: w.take() };
}

const page = window as Window & { reference?: { pixels: Uint32Array; pick: string }[] };
async function compare() {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
  if (!gl) throw Error('WebGL2 unavailable');
  let clock = 0;
  const r = initRenderer(canvas, gl, { now: () => clock });
  try {
    const res = meshResources(await r.loadResources({
      format: 'yuiatlas-baked-v1', blocks: {}, quads: [],
      pngs: [swatch(16, '#9bf'), swatch(32, '#ea6')].map(c => c.toDataURL().split(',')[1]!),
      textures: { a: { png: 0, w: 16, h: 16, present: true }, b: { png: 1, w: 32, h: 32, present: true } },
    }));
    const pal = mapPalette(res, ['minecraft:stone', 'minecraft:water'], ['minecraft:plains']);
    const sections = Array.from({ length: 16 }, (_, i) => ({
      localCx: i % 4, localCz: i >> 2, sectionY: 3, biomes: new Uint32Array(64),
      positions: Uint16Array.from({ length: 256 }, (_, j) => j + 256 * (7 + Math.floor(4 * Math.cos(i % 4 * .9 + j % 16 / 16) * Math.sin((j >> 4) / 8)))),
      states: new Uint32Array(256), lights: new Uint8Array(256).fill(240),
    }));
    const mesh = meshLod0(0, 0, sections, pal, res, { skyDefault: 15 });
    mesh.translucent = water(8192); mesh.maxY = 62;
    const other = emptyMesh(1, 0, 0);
    other.translucent = water(16384); other.minY = 55; other.maxY = 62;
    const grids = Array.from({ length: 64 }, () => ({
      lod: 1, width: 32, biomes: new Uint32Array(1024), states: new Uint32Array(1024),
      heights: new Int32Array(1024).fill(54), lights: new Uint8Array(1024).fill(240),
    }));
    r.put('tile', mesh); r.put('other', other);
    r.put('macro', meshMacroLodN(1, 8, 0, 0, grids, pal, res, { skyDefault: 15 }));
    r.putOverview('base', swatch(32, '#765'), -512, -512, 1024);
    const visible = new Set(['tile', 'macro', 'other']), camera = new Camera();
    camera.jumpTo([60, 55, 29], 88);
    const frames: NonNullable<typeof page.reference> = [], crcs: number[] = [];
    let changes = 0, pixelsRead = 0, hits = 0, colors = 0;
    for (const quality of ['fast', 'fancy', 'ultra'] as const) for (const terrainAlpha of [1, .5, 0]) for (let i = 0; i < 4; i++) {
      camera.yaw = i * 1.57 + .12; camera.pitch = -.4 - i * .25; camera.settle();
      const settings = { viewport: { width: 320, height: 240 }, time: 6800, dimension: 'overworld', shadows: true,
        raining: false, quality, terrainAlpha, overview: { keys: ['base'], y: 50 } };
      r.draw(camera, settings, visible); clock += 1000;
      r.draw(camera, settings, visible);
      const bytes = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      if (gl.getError() || gl.isContextLost()) throw Error(`GL error at ${frames.length}`);
      const pixels = new Uint32Array(bytes.buffer), hit = r.pick(160, 120), pick = JSON.stringify(hit);
      if (hit) hits++;
      pixelsRead += pixels.length;
      colors = Math.max(colors, new Set(pixels).size);
      crcs.push(crc32(bytes));
      const ref = page.reference?.[frames.length];
      if (ref) {
        if (pick !== ref.pick || pixels.length !== ref.pixels.length) throw Error(`pick or size mismatch at ${frames.length}`);
        for (let j = 0; j < pixels.length; j++) if (ref.pixels[j] !== pixels[j]) changes++;
      }
      frames.push({ pixels, pick });
    }
    if (!hits || colors < 20 || !r.stats.shadowPasses || changes) throw Error(`invalid scene or ${changes} changed pixels`);
    const compared = !!page.reference;
    page.reference ??= frames;
    return { renderer: r.gpuRenderer, compared, frames: frames.length, pixelsRead, changes, hits, colors, shadows: r.stats.shadowPasses, crcs };
  } finally {
    r.dispose(); gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
Object.assign(window, { compare });
