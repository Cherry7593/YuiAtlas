import { HttpError } from '../../net/api';
import { COLORMAP_IDS, compileBatches, compileResources, QT, type BakedJson, type BakedTextureJson, type CompiledResources } from '../../resources/baked';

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
  animated: Uint8Array;
  /** Tile affine table (2 RGBA32F texels per id), sampled with texelFetch in the vertex shaders. */
  affines: WebGLTexture;
  /** Anisotropic filtering currently set on every page (1 when the extension is missing). */
  anisotropy: number;
  /**
   * Retunes anisotropic filtering of every page in place (a `texParameterf` per page, no re-upload); clamped to
   * the hardware maximum, a no-op without the extension or when unchanged.
   */
  setAnisotropy(level: number): void;
  animate(tick: number): void;
  dispose(): void;
}

/** Anisotropic filtering taps per quality preset: grazing-angle sharpness against texture bandwidth. */
export const ANISOTROPY = { ultra: 8, fancy: 4, fast: 2 } as const;

export function anisotropyFor(quality: keyof typeof ANISOTROPY | undefined): number {
  return ANISOTROPY[quality ?? 'fancy'];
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

function mipLevels(width: number, height: number): number {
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
  const count = Math.max(1, Math.floor(flat.length / QT));
  const data = new Float32Array(count * 8);
  for (let i = 0; i * QT < flat.length; i++) {
    for (let k = 0; k < 4; k++) data[i * 8 + k] = flat[i * QT + k]!;
    data[i * 8 + 4] = flat[i * QT + 4]!;
    data[i * 8 + 5] = flat[i * QT + 5]!;
  }
  const texture = gl.createTexture();
  if (!texture) throw new Error('无法分配贴图仿射表');
  try {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, count * 2, 1, 0, gl.RGBA, gl.FLOAT, data);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  } catch (err) { gl.deleteTexture(texture); throw err; }
}

/**
 * Keep full native frame resolution. Every texture of the same size shares one array page (animated or
 * not), so a superchunk's translucent water / ice / glass normally draws with a single page binding;
 * only a different size or the hardware layer limit opens another page.
 */
export function allocateMaterials(gl: WebGL2RenderingContext, json: BakedJson | null, resources = compileResources(json)): Materials {
  const ids = resources.layerIds;
  if (ids.length > 65536) throw new Error('材质数量超出顶点格式上限');
  const limit = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
  const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const pageOf = new Uint16Array(ids.length), sliceOf = new Uint16Array(ids.length);
  const pages: Page[] = [];
  const open = new Map<string, number>();
  let affines: WebGLTexture | null = null;
  let anisotropic: EXT_texture_filter_anisotropic | null = null;
  let maxAnisotropy = 1;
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
    anisotropic = gl.getExtension('EXT_texture_filter_anisotropic');
    if (anisotropic) maxAnisotropy = Math.max(1, Number(gl.getParameter(anisotropic.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1);
    const initial = Math.min(ANISOTROPY.ultra, maxAnisotropy);
    for (const p of pages) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
      if (anisotropic) gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisotropic.TEXTURE_MAX_ANISOTROPY_EXT, initial);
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
  const materials: Materials = {
    resources, pageOf, sliceOf, animated: new Uint8Array(pageOf.length), pages, affines, dispose, animate: () => {},
    anisotropy: anisotropic ? Math.min(ANISOTROPY.ultra, maxAnisotropy) : 1,
    setAnisotropy(level) {
      if (!anisotropic) return;
      const next = Math.max(1, Math.min(level, maxAnisotropy));
      if (next === materials.anisotropy) return;
      materials.anisotropy = next;
      for (const p of pages) {
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
        gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisotropic.TEXTURE_MAX_ANISOTROPY_EXT, next);
      }
    },
  };
  return materials;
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

function base64Bytes(s: string) {
  const raw = atob(s), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
const int = (v: unknown, min = 0): v is number => Number.isInteger(v) && (v as number) >= min;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 33) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
  return true;
}

/**
 * Losslessly decodes the red channel of an 8-bit non-interlaced PNG directly from its compressed IDAT
 * stream without touching Canvas 2D / getImageData (immune to browser canvas fingerprinting noise and
 * colour-space conversion on grayscale index atlases). Returns null for unsupported PNG variants.
 */
export async function decodePngRedChannel(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (!isPng(bytes) || typeof DecompressionStream === 'undefined') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8, width = 0, height = 0, bpp = 0;
  const idats: Uint8Array[] = [];
  let idatLen = 0;
  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    const start = pos + 8;
    const end = start + len;
    if (end + 4 > bytes.length) return null;
    if (type === 0x49484452) { // IHDR
      if (len < 13) return null;
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      const bitDepth = bytes[start + 8]!, colorType = bytes[start + 9]!;
      const comp = bytes[start + 10]!, filt = bytes[start + 11]!, interlace = bytes[start + 12]!;
      if (!width || !height || bitDepth !== 8 || comp !== 0 || filt !== 0 || interlace !== 0) return null;
      bpp = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
      if (!bpp) return null;
    } else if (type === 0x49444154) { // IDAT
      const chunk = bytes.subarray(start, end);
      idats.push(chunk);
      idatLen += chunk.length;
    } else if (type === 0x49454e44) { // IEND
      break;
    }
    pos = end + 4;
  }
  if (!width || !height || !bpp || !idatLen) return null;
  const compressed = new Uint8Array(idatLen);
  let offset = 0;
  for (const chunk of idats) { compressed.set(chunk, offset); offset += chunk.length; }
  const raw = new Uint8Array(await new Response(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate')),
  ).arrayBuffer());
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) return null;
  const out = new Uint8Array(width * height);
  let prev = new Uint8Array(stride);
  let curr = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    const f = raw[rowOff]!;
    if (f > 4) return null;
    if (f === 0) curr.set(raw.subarray(rowOff + 1, rowOff + 1 + stride));
    else for (let i = 0; i < stride; i++) {
      const x = raw[rowOff + 1 + i]!;
      const a = i >= bpp ? curr[i - bpp]! : 0;
      const b = prev[i]!;
      if (f === 1) curr[i] = (x + a) & 255;
      else if (f === 2) curr[i] = (x + b) & 255;
      else if (f === 3) curr[i] = (x + ((a + b) >> 1)) & 255;
      else {
        const c = i >= bpp ? prev[i - bpp]! : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        curr[i] = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    }
    if (bpp === 1) out.set(curr, y * width);
    else for (let x = 0; x < width; x++) out[y * width + x] = curr[x * bpp]!;
    const tmp = prev; prev = curr; curr = tmp;
  }
  return out;
}

/** A task boundary without nested timer clamping. Release both ports before resuming or aborting. */
function yieldAtlasBatch(): Promise<void> {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

/**
 * Index pages are all fetched + decoded in parallel (raw pixels), then read back one at a time with a single
 * full-page getImageData each. Legacy base64 sheets are decoded one by one exactly as before.
 */
export async function decodeMaterials(gl: WebGL2RenderingContext, json: BakedJson, existing: Materials | null, active: () => boolean,
  signal?: AbortSignal): Promise<Materials> {
  const atlasGroups = new Map<number, string[]>();
  const pngGroups = new Map<number, string[]>();
  let m: Materials;
  let owned: Materials | undefined;
  const layers = new Map<string, number>();
  for (const [id, tex] of Object.entries(json.textures)) {
    const groups = tex.atlas ? atlasGroups : pngGroups;
    const key = tex.atlas ? tex.atlas[0] : tex.png ?? -1;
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
      m.animated[layer] = 1;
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
  const abort = new AbortController();
  // The owner's signal (page session) stops the page downloads at once, not only at the next `check()`.
  const cancel = () => abort.abort();
  if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
  type AtlasPage = { red: Uint8Array } | { bitmap: ImageBitmap };
  const pages = [...atlasGroups.keys()].map(async (page): Promise<AtlasPage> => {
    const url = json.atlases?.[page]?.url;
    if (!url) throw new Error(`材质图集第 ${page} 页缺失`);
    const res = await fetch(url, { signal: abort.signal });
    if (!res.ok) throw new HttpError(res.status, `材质图集第 ${page} 页下载失败（HTTP ${res.status}）`);
    const blob = await res.blob();
    if (typeof blob.arrayBuffer === 'function' && blob.size >= 33) {
      const red = await decodePngRedChannel(new Uint8Array(await blob.arrayBuffer()));
      if (red) return { red };
    }
    return { bitmap: await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }) };
  });
  pages.forEach(p => p.catch(() => {})); // awaited in order below; avoid unhandled rejections meanwhile
  let next = 0;
  try {
    // The HTTP requests above overlap model compilation and GPU storage allocation.
    if (existing) m = existing;
    else {
      const batches = compileBatches(json);
      let deadline = performance.now() + 5;
      let step = batches.next();
      while (!step.done) {
        if (!document.hidden && performance.now() >= deadline) {
          await yieldAtlasBatch();
          check();
          deadline = performance.now() + 5;
        }
        step = batches.next();
      }
      m = owned = allocateMaterials(gl, json, step.value);
    }
    m.resources.layerIds.forEach((id, i) => layers.set(id, i));
    let palette = new Uint32Array(0);
    if (atlasGroups.size) {
      if (!json.palette) throw new Error('材质调色板缺失');
      const rgb = base64Bytes(json.palette.rgb), alpha = base64Bytes(json.palette.a);
      if (rgb.length !== alpha.length * 3) throw new Error('材质调色板长度不一致');
      // Both packed views use native byte order; the output stays straight RGBA on any platform.
      palette = new Uint32Array(alpha.length);
      const rgba = new Uint8Array(palette.buffer);
      for (let i = 0; i < alpha.length; i++) {
        rgba[i * 4] = rgb[i * 3]!;
        rgba[i * 4 + 1] = rgb[i * 3 + 1]!;
        rgba[i * 4 + 2] = rgb[i * 3 + 2]!;
        rgba[i * 4 + 3] = alpha[i]!;
      }
    }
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
      const decoded = await pages[next++]!;
      let red: Uint8Array;
      if ('red' in decoded) {
        check();
        red = decoded.red;
      } else {
        draw(decoded.bitmap);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        red = new Uint8Array(data.length >> 2); // the index stream is the red channel, row-major
        for (let i = 0; i < red.length; i++) red[i] = data[i << 2]!;
      }
      let deadline = performance.now() + 5, placed = 0;
      for (const id of ids) {
        // Large packs can contain thousands of slices. Yield between batches, not within a texture.
        if (++placed % 64 === 0 && !document.hidden && performance.now() >= deadline) {
          await yieldAtlasBatch();
          check();
          deadline = performance.now() + 5;
        }
        const t = json.textures[id]!;
        const [, start, count] = t.atlas!;
        const [offset, colors] = t.pal ?? [0, 0];
        const n = t.w * t.h;
        if (!int(t.w, 1) || !int(t.h, 1) || !int(start) || !int(count, 1) || !int(offset) || !int(colors, t.pal ? 1 : 0) || colors > 65536 ||
          start + (!t.pal ? 4 : colors > 256 ? 2 : 1) * count * n > red.length || offset + colors > palette.length) throw new Error(`纹理索引数据无效：${id}`);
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
          const lo = start + i * n, packed = new Uint32Array(out.buffer);
          for (let p = 0; p < n; p++) {
            const k = red[lo + p]! | (colors > 256 ? red[lo + count * n + p]! << 8 : 0);
            if (k >= colors) throw new Error(`纹理调色板索引越界：${id}`);
            packed[p] = palette[offset + k]!;
          }
          return out;
        });
      }
    }
    // One-time load step for the static layers; animations refresh their own mip chains afterwards.
    for (const p of m.pages) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    }
    m.animate = animator(gl, m.pages, animations);
    return m;
  } catch (err) {
    owned?.dispose();
    abort.abort();
    for (const p of pages.slice(next)) p.then(d => { if ('bitmap' in d) d.bitmap.close(); }, () => {});
    throw err;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
