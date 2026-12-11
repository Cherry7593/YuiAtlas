/** Recording WebGL2 stand-in: every unknown method is a logged no-op, every UPPER_CASE constant a unique number. */
export interface FakeGl {
  gl: WebGL2RenderingContext;
  calls: { name: string; args: unknown[] }[];
  count(name: string): number;
  reset(): void;
}

/** GL enum values of EXT_texture_filter_anisotropic (only reported with `opts.anisotropy`). */
export const ANISOTROPY_EXT = { TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff } as const;

/** `anisotropy`: hardware maximum of EXT_texture_filter_anisotropic; absent = extension unavailable (the default). */
export function fakeGl(opts: { maxLayers?: number; anisotropy?: number } = {}): FakeGl {
  const calls: { name: string; args: unknown[] }[] = [];
  const consts = new Map<string, number>();
  let ids = 0;
  const obj = (kind: string) => () => ({ kind, id: ++ids });
  const constant = (name: string) => {
    let v = consts.get(name);
    if (v === undefined) consts.set(name, v = 0x1000 + consts.size);
    return v;
  };
  const known: Record<string, unknown> = {
    createProgram: obj('program'), createShader: obj('shader'), createTexture: obj('texture'),
    createFramebuffer: obj('framebuffer'), createBuffer: obj('buffer'), createVertexArray: obj('vao'),
    getShaderParameter: () => true, getProgramParameter: () => true,
    checkFramebufferStatus: () => constant('FRAMEBUFFER_COMPLETE'),
    getParameter: (k: number) => k === constant('MAX_ARRAY_TEXTURE_LAYERS') ? opts.maxLayers ?? 2048
      : k === ANISOTROPY_EXT.MAX_TEXTURE_MAX_ANISOTROPY_EXT && opts.anisotropy !== undefined ? opts.anisotropy : 16384,
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    getExtension: (name: string) => name === 'EXT_texture_filter_anisotropic' && opts.anisotropy !== undefined ? ANISOTROPY_EXT : null,
    isContextLost: () => false,
    drawingBufferWidth: 800, drawingBufferHeight: 600,
  };
  const gl = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      if (/^[A-Z0-9_]+$/.test(prop)) return constant(prop);
      const k = known[prop];
      if (k !== undefined) {
        if (typeof k !== 'function') return k;
        return (...args: unknown[]) => { calls.push({ name: prop, args }); return (k as (...a: unknown[]) => unknown)(...args); };
      }
      return (...args: unknown[]) => { calls.push({ name: prop, args }); return undefined; };
    },
  }) as unknown as WebGL2RenderingContext;
  return {
    gl, calls,
    count: (name) => calls.filter(c => c.name === name).length,
    reset: () => { calls.length = 0; },
  };
}
