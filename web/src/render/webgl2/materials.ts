import { COLORMAP_IDS, compileResources, type BakedJson, type CompiledResources } from '../../resources/baked';

interface Page {
  texture: WebGLTexture;
  width: number;
  height: number;
  layers: number[];
}
interface Animation {
  page: number;
  slice: number;
  frames: Uint8Array[];
  ends: number[];
  order: number[];
  blend: Uint8Array | null;
  displayed: number;
}
export interface Materials {
  resources: CompiledResources;
  pages: Page[];
  pageOf: Uint16Array;
  sliceOf: Uint16Array;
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

function upload(gl: WebGL2RenderingContext, p: Page, z: number, rgba: Uint8Array): void {
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
  gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, z, p.width, p.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
}

/** Keep full native frame resolution. Different sizes, animations, and hardware layer limits start new pages. */
export function allocateMaterials(gl: WebGL2RenderingContext, json: BakedJson | null): Materials {
  const resources = compileResources(json);
  const ids = resources.layerIds;
  if (ids.length > 65536) throw new Error('材质数量超出顶点格式上限');
  const limit = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
  const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const pageOf = new Uint16Array(ids.length), sliceOf = new Uint16Array(ids.length);
  const pages: Page[] = [];
  const open = new Map<string, number>();
  const dispose = () => { for (const p of pages) gl.deleteTexture(p.texture); };
  try {
    for (let i = 0; i < ids.length; i++) {
      const t = i ? json?.textures[ids[i]!] : undefined;
      // White shares the most common (vanilla 16x16) page when possible.
      const width = t?.w ?? (json ? 16 : 1), height = t?.h ?? (json ? 16 : 1);
      if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < 1 || Math.max(width, height) > maxSize) throw new Error(`不支持的纹理尺寸：${width}×${height}`);
      const k = `${width}/${height}/${Boolean(t?.anim && t.anim.order.length > 1)}`;
      let page = open.get(k);
      if (page === undefined || pages[page]!.layers.length === limit) {
        const texture = gl.createTexture();
        if (!texture) throw new Error('无法分配纹理页');
        page = pages.push({ texture, width, height, layers: [] }) - 1;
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
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1 + Math.floor(Math.log2(Math.max(p.width, p.height))), gl.RGBA8, p.width, p.height, p.layers.length);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    }
    const white = pages[0]!;
    upload(gl, white, 0, new Uint8Array(white.width * white.height * 4).fill(255));
    if (!json) gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  } catch (err) { dispose(); throw err; }
  return { resources, pageOf, sliceOf, pages, dispose, animate: () => {} };
}

/** Decode each unique source sheet once, then release it before the next decode. */
export async function decodeMaterials(gl: WebGL2RenderingContext, json: BakedJson, m: Materials, active: () => boolean): Promise<void> {
  const groups = new Map<number, string[]>();
  const layers = new Map(m.resources.layerIds.map((id, i) => [id, i] as const));
  for (const [id, tex] of Object.entries(json.textures)) {
    const group = groups.get(tex.png);
    if (group) group.push(id); else groups.set(tex.png, [id]);
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法读取材质颜色');
  const animations: Animation[] = [];
  const check = () => { if (!active()) throw new DOMException('资源加载已取消', 'AbortError'); };
  for (const [png, ids] of groups) {
    check();
    const bytes = Uint8Array.from(atob(json.pngs[png]!), c => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    try {
      check();
      canvas.width = image.width;
      canvas.height = image.height;
      ctx.drawImage(image, 0, 0);
    } finally { image.close(); }
    for (const id of ids) {
      const t = json.textures[id]!;
      const cols = canvas.width / t.w, rows = canvas.height / t.h;
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new Error(`纹理帧尺寸无效：${id}`);
      const frames: Uint8Array[] = [];
      const frame = (i: number): Uint8Array => {
        if (!Number.isInteger(i) || i < 0 || i >= cols * rows) throw new Error(`纹理帧编号无效：${id}`);
        return frames[i] ??= new Uint8Array(ctx.getImageData((i % cols) * t.w, Math.floor(i / cols) * t.h, t.w, t.h).data.buffer);
      };
      const first = t.anim?.order[0] ?? 0;
      const px = frame(first);
      const map = COLORMAP_IDS.indexOf(id);
      if (map >= 0) {
        if (t.present) m.resources.colormaps[(['grass', 'foliage', 'dryFoliage'] as const)[map]!] = { width: t.w, height: t.h, rgba: px };
        continue;
      }
      const layer = layers.get(id)!;
      const page = m.pageOf[layer]!, slice = m.sliceOf[layer]!;
      upload(gl, m.pages[page]!, slice, px);
      m.resources.layerAvg[layer] = averageRGB(px);
      if (t.anim && t.anim.order.length > 1) {
        const ends: number[] = [];
        let end = 0;
        t.anim.order.forEach((f, i) => { frame(f); ends.push(end += Math.max(1, t.anim!.times[i] ?? 1)); });
        animations.push({ page, slice, frames, ends, order: t.anim.order, blend: t.anim.interp ? new Uint8Array(px.length) : null, displayed: -1 });
      }
    }
  }
  for (const p of m.pages) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, p.texture);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  }
  let lastTick = -1;
  m.animate = (tick) => {
    if (!animations.length || tick === lastTick) return;
    lastTick = tick;
    const dirty = new Set<number>();
    for (const a of animations) {
      const t = tick % a.ends[a.ends.length - 1]!;
      const i = a.ends.findIndex((end) => t < end);
      const idx = a.order[i]!;
      const stamp = a.blend ? t : idx;
      if (stamp === a.displayed) continue;
      a.displayed = stamp;
      let px = a.frames[idx]!;
      const start = i ? a.ends[i - 1]! : 0;
      if (a.blend && t !== start) {
        const next = a.frames[a.order[(i + 1) % a.order.length]!]!;
        const f = (t - start) / (a.ends[i]! - start);
        for (let j = 0; j < px.length; j++) a.blend[j] = Math.round(px[j]! * (1 - f) + next[j]! * f);
        px = a.blend;
      }
      upload(gl, m.pages[a.page]!, a.slice, px);
      dirty.add(a.page);
    }
    for (const page of dirty) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, m.pages[page]!.texture);
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    }
  };
}
