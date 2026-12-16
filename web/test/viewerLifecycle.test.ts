import { describe, expect, it, vi } from 'vitest';
import { LayerStore } from '../src/ext/layers';
import { ExtOverlay } from '../src/ext/overlay';
import { Camera } from '../src/render/camera';
import { Hud } from '../src/ui/hud';
import { markerSync } from '../src/ext/markerSync';
import { MapUpdates } from '../src/net/mapUpdates';
import { initRenderer } from '../src/render/renderer';
import { fakeGl } from './fakeGl';

function stubHudPage() {
  class Element extends EventTarget {
    dataset: Record<string, string> = {};
    hidden = true;
    textContent = '';
    focus = vi.fn();
    append() {}
    after() {}
    setAttribute() {}
    replaceChildren() {}
    remove = vi.fn();
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getContext() { return null; }
  }
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  vi.stubGlobal('document', Object.assign(new Element(), {
    documentElement: new Element(), getElementById: get, createElement: () => new Element(),
  }));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, matchMedia: () => ({ matches: false }) }));
  return get;
}

it('ignores unloaded coordinates, then copies the displayed XYZ without camera height and returns focus to the map', async () => {
  vi.useFakeTimers();
  try {
    const get = stubHudPage();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const camera = new Camera();
    const hud = new Hud(camera, { copy: vi.fn(), world: vi.fn(), spawn: vi.fn() });
    const click = () => get('copy-coords').dispatchEvent(new Event('click'));
    click();
    expect(writeText).not.toHaveBeenCalled();
    expect(get('toast').hidden).toBe(true);

    camera.target = [12790.9, 272.5, -63254.1];
    hud.update(120, () => ({ macro: 0, detail: 0 }), () => null, false);
    camera.target = [0, 64, 0]; // The next HUD refresh has not happened yet.
    get('map').focus.mockClear();
    click();
    expect(get('map').focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('12790 272 -63255');
    await vi.advanceTimersByTimeAsync(0);
    expect(get('toast').textContent).toBe('已复制坐标 12790 272 -63255');
    hud.dispose();
    click();
    expect(writeText).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('stops HUD callbacks and clears transient feedback without unmounting page extensions on GL loss', async () => {
  vi.useFakeTimers();
  try {
    const get = stubHudPage();
    const copy = vi.fn(async () => {});
    const hud = new Hud(new Camera(), { copy, world: vi.fn(), spawn: vi.fn() });
    const overlay = new ExtOverlay(new LayerStore('https://example.org/'), vi.fn());
    get('copy').dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(get('copy').dataset.done).toBe('true');
    expect(get('toast').hidden).toBe(false);
    hud.dispose();
    overlay.dispose();
    expect(get('copy').dataset.done).toBe('false');
    expect(get('toast').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(overlay.root.remove).not.toHaveBeenCalled();
    get('copy').dispatchEvent(new Event('click'));
    expect(copy).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe('per-world publications', () => {
  it('postpones single-file reloads after a full change and cancels the timer on disposal', async () => {
    vi.useFakeTimers();
    try {
      const mapUpdated = vi.fn(async () => {});
      const client = { state: 'ready' as const, sharded: false, etag: '"0"', open: vi.fn(), mapUpdated, updateShards: vi.fn() };
      const queue = new MapUpdates('world', client, vi.fn(), vi.fn());
      queue.changed(false);
      queue.queue('"1"', []);
      await vi.advanceTimersByTimeAsync(20_000);
      queue.changed(false);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(mapUpdated).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mapUpdated).toHaveBeenCalledTimes(1);
      queue.queue('"2"', []);
      queue.dispose();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mapUpdated).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('waits for the first view, then serializes bursts and discards obsolete follow-ups on disposal', async () => {
    const runs: (() => void)[] = [];
    const updateShards = vi.fn(() => new Promise<void>(resolve => runs.push(resolve)));
    const client = { state: 'ready' as const, sharded: true, etag: '"0"', open: vi.fn(), mapUpdated: vi.fn(), updateShards };
    const queue = new MapUpdates('world', client, vi.fn(), vi.fn());
    const a = { x: 1, z: 1, count: 1, etag: '"a"' };
    const b = { ...a, etag: '"b"' };
    queue.queue('"1"', [], [a]);
    queue.queue('"2"', [], [b]);
    expect(updateShards).not.toHaveBeenCalled();
    queue.settle();
    expect(updateShards).toHaveBeenCalledWith('"2"', [b], undefined);
    queue.queue('"3"', [], [a]);
    queue.changed(false);
    expect(updateShards).toHaveBeenCalledTimes(1);
    runs.shift()!();
    await Promise.resolve(); await Promise.resolve();
    expect(updateShards).toHaveBeenLastCalledWith('"3"', [a], undefined);
    queue.queue('"4"', [], [b]);
    queue.dispose();
    runs.shift()!();
    await Promise.resolve(); await Promise.resolve();
    expect(updateShards).toHaveBeenCalledTimes(2);
  });

  it('drops late marker results and cancels a queued refresh when leaving a world', async () => {
    const abort = new AbortController();
    const api = { markerSets: vi.fn(async () => ({})) };
    const layers = { setServer: vi.fn(() => true) };
    const refresh = markerSync(api, layers, 'one', abort.signal);
    const first = refresh();
    void refresh();
    abort.abort();
    await first;
    expect(layers.setServer).not.toHaveBeenCalled();
    expect(api.markerSets).toHaveBeenCalledTimes(1);
  });
});

describe('WebGL ownership', () => {
  const canvas = {} as HTMLCanvasElement;
  it('releases previously linked programs and partial shaders if a later shader fails', () => {
    const fake = fakeGl();
    let count = 0;
    const gl = new Proxy(fake.gl, { get(target, key) {
      return key === 'getShaderParameter' ? () => ++count < 4 : Reflect.get(target, key);
    } });
    expect(() => initRenderer(canvas, gl)).toThrow();
    expect(fake.count('createProgram')).toBe(2);
    expect(fake.count('deleteProgram')).toBe(2);
    expect(fake.count('deleteShader')).toBe(4);
  });

  it('releases a failed upload immediately and all remaining resources exactly once', () => {
    const fake = fakeGl();
    let fail = false;
    const gl = new Proxy(fake.gl, { get(target, key) {
      if (fail && key === 'texImage2D') return () => { throw new Error('upload'); };
      return Reflect.get(target, key);
    } });
    const renderer = initRenderer(canvas, gl);
    const before = fake.count('deleteTexture');
    fail = true;
    expect(() => renderer.putOverview('tile', {} as TexImageSource, 0, 0, 1)).toThrow('upload');
    expect(fake.count('deleteTexture')).toBe(before + 1);
    renderer.dispose();
    renderer.dispose();
    for (const kind of ['Texture', 'Framebuffer', 'Program', 'Buffer', 'VertexArray']) {
      expect(fake.count('delete' + kind), kind).toBe(fake.count('create' + kind));
    }
  });
});
