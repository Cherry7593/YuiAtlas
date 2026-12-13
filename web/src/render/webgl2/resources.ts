type GL = WebGL2RenderingContext;

export function program(gl: GL, vs: string, fs: string) {
  const p = gl.createProgram();
  if (!p) throw new Error('无法创建着色器程序');
  const shaders: WebGLShader[] = [];
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('无法创建着色器');
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? '着色器编译失败');
      gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? '着色器链接失败');
  } catch (e) { gl.deleteProgram(p); throw e; }
  finally { shaders.forEach(s => gl.deleteShader(s)); }
  const uniforms = new Map<string, WebGLUniformLocation | null>();
  return { use: () => gl.useProgram(p), dispose: () => gl.deleteProgram(p), u(name: string) {
    if (!uniforms.has(name)) uniforms.set(name, gl.getUniformLocation(p, name));
    return uniforms.get(name)!;
  } };
}

/** One cleanup path for partially constructed and fully initialized renderers. */
export function resourceScope() {
  const cleanup: { dispose(): void }[] = [];
  return {
    own<T extends { dispose(): void }>(resource: T): T {
      cleanup.push(resource);
      return resource;
    },
    dispose() {
      while (cleanup.length) cleanup.pop()!.dispose();
    },
  };
}

/** 2D overview tile textures by key. Reuse an existing tile's storage on refresh. */
export function createOverviewTextures(gl: GL) {
  const tiles = new Map<string, { tex: WebGLTexture; x0: number; z0: number; size: number }>();

  function put(key: string, image: TexImageSource, x0: number, z0: number, size: number): boolean {
    const current = tiles.get(key);
    const tex = current?.tex ?? gl.createTexture();
    if (!tex) return false;
    try {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      tiles.set(key, { tex, x0, z0, size });
      return true;
    } catch (err) {
      if (!current) gl.deleteTexture(tex);
      throw err;
    } finally { gl.activeTexture(gl.TEXTURE0); }
  }

  return {
    put,
    get(key: string) { return tiles.get(key); },
    remove(key: string) {
      const tile = tiles.get(key);
      if (!tile) return false;
      gl.deleteTexture(tile.tex);
      return tiles.delete(key);
    },
    dispose() {
      for (const t of tiles.values()) gl.deleteTexture(t.tex);
      tiles.clear();
    },
  };
}
