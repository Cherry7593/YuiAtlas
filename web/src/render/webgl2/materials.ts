import { HttpError } from '../../net/api';
import { COLORMAP_IDS, compileResources, QT, type BakedJson, type BakedTextureJson, type CompiledResources } from '../../resources/baked';

interface Page {
  texture: WebGLTexture;
  width: number;
  height: number;
  levels: number;
  layers: number[];
}

/** One animated layer: every frame keeps a CPU-side mip chain, so playback never regenerates mipmaps on the GPU. */
export interface Animation {
  page: number;
  slice: number;
  /** frames[i][level]: RGBA8 pixels of frame i at mip level `level`. */
  frames: Uint8Array[][];
  ends: number[];
  order: number[];
  /** Scratch mip chain for interpolated frames, null for stepped animations. */
  blend: Uint8Array[] | null;
  displayed: number;
}

export interface Materials {
  resources: CompiledResources;
  pages: Page[];
  pageOf: Uint16Array;
  sliceOf: Uint16Array;
  /** Tile affine table (2 RGBA32F texels per id), sampled with texelFetch in the vertex shaders. */
  affines: WebGLTexture;
  animate(tick: number): void;
  dispose(): void;
}

/** Average the first displayed frame, exactly as BakedTexture.averageArgb (transparent RGB is ignored). */
export function averageRGB(px: Uint8Array): number {
  let r = 0, g = 0, b = 0, a = 0;
  for (let i = 0; i < px.length; i += 4) {
    const w = px[i + 3]!;
    a += w;
    r += w * px[i]!;
    g += w * px[i + 1]!;
    b += w * px[i + 2]!;
  }
  return a ? ((r / a) << 16) | ((g / a) << 8) | ((b / a) | 0) : 0;
}

export function mipLevels(width: number, height: number): number {
  return 1 + Math.floor(Math.log2(Math.max(width, height)));
}

/** Box-filtered mip chain (level 0 is `px` itself), the same reduction GL's generateMipmap performs. */
export function mipChain(px: Uint8Array, width: number, height: number, levels = mipLevels(width, height)): Uint8Array[] {
  const out = [px];
  let w = width, h = height, src = px;
  for (let l = 1; l < levels; l++) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
    const dst = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const y0 = Math.min(h - 1, y * 2), y1 = Math.min(h - 1, y * 2 + 1);
      for (let x = 0; x < nw; x++) {
        const x0 = Math.min(w - 1, x * 2), x1 = Math.min(w - 1, x * 2 + 1);
        const a = (y0 * w + x0) * 4, b = (y0 * w + x1) * 4, c = (y1 * w + x0) * 4, d = (y1 * w + x1) * 4;
        const o = (y * nw + x) * 4;
        for (let k = 0; k < 4; k++) dst[o + k] = (src[a + k]! + src[b + k]! + src[c + k]! + src[d + k]! + 2) >> 2;
      }
    }
    out.push(dst);
    src = dst; w = nw; h = nh;
  }
  return out;
}

function upload(gl: WebGL2RenderingContext, p: Page, z: number, rgba: Uint8Array, level = 0): void {
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
  const w = Math.max(1, p.width >> level), h = Math.max(1, p.height >> level);
  gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, level, 0, 0, z, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
}

function affineTexture(gl: WebGL2RenderingContext, flat: ArrayLike<number>): WebGLTexture {
  const texture = gl.createTexture();
  if (!texture) throw new Error('无法分配贴图仿射表');
  const count = Math.max(1, Math.floor(flat.length / QT));
  const data = new Float32Array(count * 8);
  for (let i = 0; i * QT < flat.length; i++) {
    for (let k = 0; k < 4; k++) data[i * 8 + k] = flat[i * QT + k]!;
    data[i * 8 + 4] = flat[i * QT + 4]!;
    data[i * 8 + 5] = flat[i * QT + 5]!;
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, count * 2, 1, 0, gl.RGBA, gl.FLOAT, data);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

/**
 * Keep full native frame resolution. Every texture of the same size shares one array page (animated or
 * not), so a superchunk's translucent water / ice / glass normally draws with a single page binding;
 * only a different size or the hardware layer limit opens another page.
 */
export function allocateMaterials(gl: WebGL2RenderingContext, json: BakedJson | null): Materials {
  const resources = compileResources(json);
  const ids = resources.layerIds;
  if (ids.length > 65536) throw new Error('材质数量超出顶点格式上限');
  const limit = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
  const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const pageOf = new Uint16Array(ids.length), sliceOf = new Uint16Array(ids.length);
  const pages: Page[] = [];
  const open = new Map<string, number>();
  let affines: WebGLTexture | null = null;
  const dispose = () => { for (const p of pages) gl.deleteTexture(p.texture); gl.deleteTexture(affines); };
  try {
    for (let i = 0; i < ids.length; i++) {
      const t = i ? json?.textures[ids[i]!] : undefined;
      // White shares the most common (vanilla 16x16) page when possible.
      const width = t?.w ?? (json ? 16 : 1), height = t?.h ?? (json ? 16 : 1);
      if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < 1 || Math.max(width, height) > maxSize) throw new Error(`不支持的纹理尺寸：${width}×${height}`);
      const k = `${width}/${height}`;
      let page = open.get(k);
      if (page === undefined || pages[page]!.layers.length === limit) {
        const texture = gl.createTexture();
        if (!texture) throw new Error('无法分配纹理页');
        page = pages.push({ texture, width, height, levels: mipLevels(width, height), layers: [] }) - 1;
        open.set(k, page);
      }
      pageOf[i] = page;
      sliceOf[i] = pages[page]!.layers.push(i) - 1;
    }
    const anisotropic = gl.getExtension('EXT_texture_filter_anisotropic');
    for (const p of pages) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
      if (anisotropic) gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisotropic.TEXTURE_MAX_ANISOTROPY_EXT,
        Math.min(4, gl.getParameter(anisotropic.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, p.levels, gl.RGBA8, p.width, p.height, p.layers.length);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    }
    const white = pages[0]!;
    const blank = new Uint8Array(white.width * white.height * 4).fill(255);
    mipChain(blank, white.width, white.height, white.levels).forEach((px, level) => upload(gl, white, 0, px, level));
    affines = affineTexture(gl, resources.affines);
  } catch (err) { dispose(); throw err; }
  return { resources, pageOf, sliceOf, pages, affines, dispose, animate: () => {} };
}

/**
 * Playback for animated layers. Only the changed slices are re-uploaded, each mip level with its own
 * texSubImage3D from the precomputed chain: the render loop never calls generateMipmap.
 */
export function animator(gl: WebGL2RenderingContext, pages: readonly Page[], animations: Animation[]): (tick: number) => void {
  let lastTick = -1;
  return (tick) => {
    if (!animations.length || tick === lastTick) return;
    lastTick = tick;
    for (const a of animations) {
      const t = tick % a.ends[a.ends.length - 1]!;
      let i = 0;
      while (t >= a.ends[i]!) i++;
      const idx = a.order[i]!;
      const start = i ? a.ends[i - 1]! : 0;
      const stamp = a.blend ? t : idx;
      if (stamp === a.displayed) continue;
      a.displayed = stamp;
      let chain = a.frames[idx]!;
      if (a.blend && t !== start) {
        const next = a.frames[a.order[(i + 1) % a.order.length]!]!;
        const f = (t - start) / (a.ends[i]! - start);
        for (let l = 0; l < chain.length; l++) {
          const src = chain[l]!, dst = a.blend[l]!, nx = next[l]!;
          for (let j = 0; j < src.length; j++) dst[j] = Math.round(src[j]! * (1 - f) + nx[j]! * f);
        }
        chain = a.blend;
      }
      const page = pages[a.page]!;
      for (let l = 0; l < chain.length; l++) upload(gl, page, a.slice, chain[l]!, l);
    }
  };
}

const base64Bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const int = (v: unknown, min = 0): v is number => Number.isInteger(v) && (v as number) >= min;

/**
 * Index pages are all fetched + decoded in parallel (raw pixels), then read back one at a time with a single
 * full-page getImageData each. Legacy base64 sheets are decoded one by one exactly as before.
 */
export async function decodeMaterials(gl: WebGL2RenderingContext, json: BakedJson, m: Materials, active: () => boolean): Promise<void> {
  const atlasGroups = new Map<number, string[]>();
  const pngGroups = new Map<number, string[]>();
  const layers = new Map(m.resources.layerIds.map((id, i) => [id, i] as const));
  for (const [id, tex] of Object.entries(json.textures)) {
    const [groups, key] = tex.atlas ? [atlasGroups, tex.atlas[0]] : [pngGroups, tex.png ?? -1];
    const group = groups.get(key);
    if (group) group.push(id); else groups.set(key, [id]);
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法读取材质颜色');
  const animations: Animation[] = [];
  const check = () => { if (!active()) throw new DOMException('资源加载已取消', 'AbortError'); };
  const draw = (image: ImageBitmap) => {
    try {
      check();
      canvas.width = image.width;
      canvas.height = image.height;
      ctx.drawImage(image, 0, 0);
    } finally { image.close(); }
  };

  /** Uploads frame 0 (or fills a colormap) and records the animation; `read(i)` yields frame i as RGBA8. */
  const place = (id: string, t: BakedTextureJson, count: number, read: (i: number) => Uint8Array) => {
    const frames: Uint8Array[] = [];
    const frame = (i: number): Uint8Array => {
      if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error(`纹理帧编号无效：${id}`);
      return frames[i] ??= read(i);
    };
    const first = t.anim?.order[0] ?? 0;
    const px = frame(first);
    const map = COLORMAP_IDS.indexOf(id);
    if (map >= 0) {
      if (t.present) m.resources.colormaps[(['grass', 'foliage', 'dryFoliage'] as const)[map]!] = { width: t.w, height: t.h, rgba: px };
      return;
    }
    const layer = layers.get(id)!;
    const page = m.pageOf[layer]!, slice = m.sliceOf[layer]!;
    upload(gl, m.pages[page]!, slice, px);
    m.resources.layerAvg[layer] = averageRGB(px);
    if (t.anim && t.anim.order.length > 1) {
      const ends: number[] = [];
      let end = 0;
      t.anim.order.forEach((f, i) => { frame(f); ends.push(end += Math.max(1, t.anim!.times[i] ?? 1)); });
      const levels = m.pages[page]!.levels;
      const chains: Uint8Array[][] = [];
      frames.forEach((f, i) => { if (f) chains[i] = mipChain(f, t.w, t.h, levels); });
      animations.push({
        page, slice, frames: chains, ends, order: t.anim.order,
        blend: t.anim.interp ? chains[first]!.map(l => new Uint8Array(l.length)) : null, displayed: -1,
      });
    }
  };

  check();
  let rgb = new Uint8Array(0), alpha = rgb;
  if (atlasGroups.size) {
    if (!json.palette) throw new Error('材质调色板缺失');
    rgb = base64Bytes(json.palette.rgb);
    alpha = base64Bytes(json.palette.a);
    if (rgb.length !== alpha.length * 3) throw new Error('材质调色板长度不一致');
  }
  const abort = new AbortController();
  const bitmaps = [...atlasGroups.keys()].map(async page => {
    const url = json.atlases?.[page]?.url;
    if (!url) throw new Error(`材质图集第 ${page} 页缺失`);
    const res = await fetch(url, { signal: abort.signal });
    if (!res.ok) throw new HttpError(res.status, `材质图集第 ${page} 页下载失败（HTTP ${res.status}）`);
    return createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  });
  bitmaps.forEach(p => p.catch(() => {})); // awaited in order below; avoid unhandled rejections meanwhile
  let next = 0;
  try {
    for (const [png, ids] of pngGroups) {
      check();
      const b64 = json.pngs[png];
      if (b64 === undefined) throw new Error(`纹理缺少像素来源：${ids[0]}`);
      draw(await createImageBitmap(new Blob([base64Bytes(b64)], { type: 'image/png' })));
      for (const id of ids) {
        const t = json.textures[id]!;
        const cols = canvas.width / t.w, rows = canvas.height / t.h;
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new Error(`纹理帧尺寸无效：${id}`);
        place(id, t, cols * rows, i => new Uint8Array(ctx.getImageData((i % cols) * t.w, Math.floor(i / cols) * t.h, t.w, t.h).data.buffer));
      }
    }
    for (const ids of atlasGroups.values()) {
      draw(await bitmaps[next++]!);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const red = new Uint8Array(data.length >> 2); // the index stream is the red channel, row-major
      for (let i = 0; i < red.length; i++) red[i] = data[i << 2]!;
      for (const id of ids) {
        const t = json.textures[id]!;
        const [, start, count] = t.atlas!;
        const [offset, colors] = t.pal ?? [0, 0];
        const n = t.w * t.h;
        if (!int(t.w, 1) || !int(t.h, 1) || !int(start) || !int(count, 1) || !int(offset) || !int(colors, t.pal ? 1 : 0) || colors > 65536 ||
          start + (!t.pal ? 4 : colors > 256 ? 2 : 1) * count * n > red.length || offset + colors > alpha.length) throw new Error(`纹理索引数据无效：${id}`);
        place(id, t, count, i => {
          const out = new Uint8Array(n * 4);
          if (!t.pal) {
            let pos = start + i * 4 * n;
            for (let c = 0; c < 4; c++) {
              let value = 0;
              for (let p = 0; p < n; p++) out[4 * p + c] = value = (value + red[pos++]!) & 255;
            }
            return out;
          }
          const lo = start + i * n;
          for (let p = 0; p < n; p++) {
            const k = red[lo + p]! | (colors > 256 ? red[lo + count * n + p]! << 8 : 0);
            if (k >= colors) throw new Error(`纹理调色板索引越界：${id}`);
            const c = offset + k;
            out[p * 4] = rgb[c * 3]!;
            out[p * 4 + 1] = rgb[c * 3 + 1]!;
            out[p * 4 + 2] = rgb[c * 3 + 2]!;
            out[p * 4 + 3] = alpha[c]!;
          }
          return out;
        });
      }
    }
  } catch (err) {
    abort.abort();
    for (const p of bitmaps.slice(next)) p.then(b => b.close(), () => {});
    throw err;
  }
  // One-time load step for the static layers; animations refresh their own mip chains afterwards.
  for (const p of m.pages) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  }
  m.animate = animator(gl, m.pages, animations);
}
