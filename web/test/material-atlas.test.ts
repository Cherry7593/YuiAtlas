import { afterEach, describe, expect, it, vi } from 'vitest';
import { allocateMaterials, decodeMaterials } from '../src/render/webgl2/materials';
import type { BakedJson } from '../src/resources/baked';
import { fakeGl } from './fakeGl';

const A = 'fixture:a';
const WIDE = 'fixture:wide';
const WATER = 'minecraft:block/water_still';
const GRASS = 'minecraft:colormap/grass';
const RAW = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

interface Img { width: number; height: number; rgba: Uint8Array }

/** Palette entry j: rgb (j & 255, j >> 8, 9); entry 1 is fully transparent (straight alpha keeps its rgb). */
const pal = (j: number) => [j & 255, j >> 8, 9, j === 1 ? 0 : 255];
const rgbaOf = (ks: number[]) => Uint8Array.from(ks.flatMap(pal));
const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

/** Index page: red carries the value stream; green / blue are noise that must be ignored. */
function page(width: number, values: number[]): Img {
  const height = Math.ceil(values.length / width);
  const rgba = new Uint8Array(width * height * 4);
  values.forEach((v, i) => rgba.set([v, 0xa5, 0x5a, 255], i * 4));
  return { width, height, rgba };
}

/** Position-coded legacy sheet. */
const at = (x: number, y: number) => [x * 10, y * 10, 7, 200 + x + y];
function sheet(width: number, height: number): Img {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgba.set(at(x, y), (y * width + x) * 4);
  return { width, height, rgba };
}
const crop = (x0: number, y0: number) => Uint8Array.from([[x0, y0], [x0 + 1, y0], [x0, y0 + 1], [x0 + 1, y0 + 1]].flatMap(([x, y]) => at(x!, y!)));

/**
 * Page 0 (8 wide): A [0,1,2,1] @0 · WIDE two literal RGBA texels @4 · WATER 3 frames @12.
 * Page 1: grass colormap [0,1,2,0] @0 with palette offset 3.
 */
const IMAGES: Record<string, Img> = {
  '/a0': page(8, [0, 1, 2, 1, 53, 218, 1, 255, 9, 0, 255, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2]),
  '/a1': page(4, [0, 1, 2, 0, 43, 5, 1, 0]),
  W: sheet(4, 4), G: sheet(2, 2), A: sheet(2, 2),
};

function atlasJson(): BakedJson {
  const js = Array.from({ length: 320 }, (_, j) => pal(j));
  return {
    format: 'yuiatlas-baked-v1', blocks: {}, quads: [], pngs: [],
    atlases: [{ sha256: '0', url: '/a0' }, { sha256: '1', url: '/a1' }],
    palette: { rgb: b64(js.flatMap(c => c.slice(0, 3))), a: b64(js.map(c => c[3]!)) },
    textures: {
      [A]: { atlas: [0, 0, 1], pal: [0, 3], w: 2, h: 2, present: true },
      [WIDE]: { atlas: [0, 4, 1], w: 2, h: 1, present: true },
      [WATER]: { atlas: [0, 12, 3], pal: [0, 3], w: 2, h: 2, present: true, anim: { order: [0, 1, 2], times: [1, 1, 1], interp: false } },
      'fixture:hi': { atlas: [1, 4, 1], pal: [10, 300], w: 2, h: 1, present: true },
      [GRASS]: { atlas: [1, 0, 1], pal: [3, 3], w: 2, h: 2, present: true },
    },
  };
}

function legacyJson(): BakedJson {
  return {
    format: 'yuiatlas-baked-v1', blocks: {}, quads: [], pngs: [btoa('W'), btoa('G'), btoa('A')],
    textures: {
      [WATER]: { png: 0, w: 2, h: 2, present: true, anim: { order: [3, 1], times: [1, 1], interp: false } },
      [GRASS]: { png: 1, w: 2, h: 2, present: true },
      [A]: { png: 2, w: 2, h: 2, present: true },
    },
  };
}

/** Stubs fetch / createImageBitmap / canvas, logging `fetch:`, `decode:`, `close:` and `read:<key>:<w>x<h>`. */
function env(opts: { gate?: Promise<void>; onRead?: () => void } = {}) {
  const log: string[] = [], bitmapArgs: unknown[][] = [], signals: AbortSignal[] = [];
  const blobs = new Map<Blob, string>();
  let drawn: Img & { key: string };
  const ctx = {
    drawImage: (img: typeof drawn) => { drawn = img; },
    getImageData: (x: number, y: number, w: number, h: number) => {
      log.push(`read:${drawn.key}:${w}x${h}`);
      opts.onRead?.();
      const data = new Uint8ClampedArray(w * h * 4);
      for (let r = 0; r < h; r++) {
        const s = ((y + r) * drawn.width + x) * 4;
        data.set(drawn.rgba.subarray(s, s + w * 4), r * w * 4);
      }
      return { data };
    },
  };
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    log.push(`fetch:${url}`);
    signals.push(init.signal!);
    const blob = new Blob([url]);
    blobs.set(blob, url);
    return { ok: true, status: 200, blob: async () => blob };
  }));
  vi.stubGlobal('createImageBitmap', vi.fn(async (blob: Blob, ...rest: unknown[]) => {
    const key = blobs.get(blob) ?? await blob.text();
    log.push(`decode:${key}`);
    bitmapArgs.push(rest);
    await opts.gate;
    return { key, ...IMAGES[key]!, close: () => { log.push(`close:${key}`); } };
  }));
  return { log, bitmapArgs, signals, entries: (kind: string) => log.filter(s => s.startsWith(`${kind}:`)) };
}

function load(json: BakedJson, opts: Parameters<typeof env>[0] & { active?: () => boolean } = {}) {
  const e = env(opts);
  const fake = fakeGl();
  const m = allocateMaterials(fake.gl, json);
  fake.reset();
  const done = decodeMaterials(fake.gl, json, m, opts.active ?? (() => true));
  const layer = (id: string) => m.resources.layerIds.indexOf(id);
  /** Level-0 uploads into a texture's own slice. */
  const uploads = (id: string) => {
    const t = json.textures[id]!;
    return fake.calls.filter(c => c.name === 'texSubImage3D' && c.args[1] === 0 && c.args[4] === m.sliceOf[layer(id)] &&
      c.args[5] === t.w && c.args[6] === t.h).map(c => c.args[10] as Uint8Array);
  };
  return { e, fake, m, done, layer, uploads };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('indexed atlas decode', () => {
  it('resolves palette indices and literal RGBA deltas with straight alpha', async () => {
    const { done, m, layer, uploads } = load(atlasJson());
    await done;
    expect(uploads(A)).toEqual([rgbaOf([0, 1, 2, 1])]);
    expect(m.resources.layerAvg[layer(A)]).toBe(0x010009); // transparent texels ignored
    expect(uploads(WIDE)).toEqual([rgbaOf([10 + 299, 10 + 5])]); // four channel deltas, modulo 256
    expect(uploads('fixture:hi')).toEqual([rgbaOf([309, 15])]); // 16-bit local palette index
    expect(uploads(WATER)).toEqual([rgbaOf([0, 0, 0, 0])]);
    expect(layer(GRASS)).toBe(-1);
    expect(m.resources.colormaps.grass).toEqual({ width: 2, height: 2, rgba: rgbaOf([3, 4, 5, 3]) });
  });

  it('plays frame i from start + i*w*h', async () => {
    const { done, fake, m, uploads } = load(atlasJson());
    await done;
    expect(fake.count('generateMipmap')).toBe(m.pages.length);
    for (let tick = 0; tick < 3; tick++) {
      fake.reset();
      m.animate(tick);
      expect(uploads(WATER)).toEqual([rgbaOf([tick, tick, tick, tick])]);
      expect(fake.count('generateMipmap')).toBe(0);
    }
  });

  it('fetches + decodes every page in parallel, then reads each page once', async () => {
    let open!: () => void;
    const { e, done } = load(atlasJson(), { gate: new Promise(r => { open = r; }) });
    await vi.waitFor(() => expect(e.entries('decode')).toHaveLength(2));
    expect(e.entries('fetch')).toEqual(['fetch:/a0', 'fetch:/a1']);
    expect(e.entries('read')).toEqual([]);
    open();
    await done;
    expect(e.entries('decode')).toHaveLength(2);
    expect(e.entries('read')).toEqual(['read:/a0:8x3', 'read:/a1:4x2']);
    expect(e.entries('close').sort()).toEqual(['close:/a0', 'close:/a1']);
    expect(e.bitmapArgs).toEqual([[RAW], [RAW]]);
  });

  it('rejects bad indices, runs, pages, frames and palettes', async () => {
    const cases: [(j: BakedJson) => void, RegExp][] = [
      [j => { j.textures[A]!.pal = [0, 2]; }, /调色板索引越界/],
      [j => { j.textures[WATER]!.atlas = [0, 20, 3]; }, /索引数据无效/],
      [j => { delete j.atlases![1]!.url; }, /第 1 页缺失/],
      [j => { j.textures[WATER]!.anim!.order = [0, 3]; }, /帧编号无效/],
      [j => { delete j.palette; }, /调色板缺失/],
    ];
    for (const [mutate, error] of cases) {
      const json = atlasJson();
      mutate(json);
      const { done } = load(json);
      await expect(done).rejects.toThrow(error);
      vi.unstubAllGlobals();
    }
  });
});

describe('legacy png sheets', () => {
  it('decodes one sheet at a time with default colour handling and the row-major frame grid', async () => {
    const { e, done, m, uploads } = load(legacyJson());
    await done;
    expect(e.entries('fetch')).toEqual([]);
    expect(e.log.filter(s => /^(decode|close):/.test(s))).toEqual(['decode:W', 'close:W', 'decode:G', 'close:G', 'decode:A', 'close:A']);
    expect(e.bitmapArgs).toEqual([[], [], []]);
    expect(e.entries('read')).toHaveLength(4); // per frame, as before: W frames 3 + 1, G, A
    expect(uploads(WATER)).toEqual([crop(2, 2)]);
    expect(uploads(A)).toEqual([crop(0, 0)]);
    expect(m.resources.colormaps.grass).toEqual({ width: 2, height: 2, rgba: crop(0, 0) });
    m.animate(1);
    expect(uploads(WATER).at(-1)).toEqual(crop(2, 0)); // order[1] = frame 1 of the 2×2 grid
  });
});

describe('cancellation', () => {
  it('aborts outstanding page fetches and closes every decoded page', async () => {
    const json = atlasJson();
    json.pngs = [btoa('A')];
    json.textures[A] = { png: 0, w: 2, h: 2, present: true };
    let alive = true;
    const { e, done, fake } = load(json, { active: () => alive, onRead: () => { alive = false; } });
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise(r => setTimeout(r, 0));
    expect(e.entries('read')).toEqual(['read:A:2x2']);
    expect(e.signals).toHaveLength(2);
    expect(e.signals.every(s => s.aborted)).toBe(true);
    expect(e.entries('close').sort()).toEqual(['close:/a0', 'close:/a1', 'close:A']);
    expect(fake.count('generateMipmap')).toBe(0);
  });
});
