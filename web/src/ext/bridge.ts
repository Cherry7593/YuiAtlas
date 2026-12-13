/**
 * `window.yuiAtlas` (docs/http-api-v1.md §9.4): a small, frozen, versioned surface for third-party
 * scripts, plus the loader for server-registered extensions (`/api/v1/ext/manifest.json`).
 */
import { apiUrl, type FetchFn, type WorldMeta } from '../net/api';
import { MIN_DISTANCE, type Camera, type ViewMode } from '../render/camera';
import type { Vec3 } from '../render/math';
import type { LayerStore } from './layers';
import { EXT_PATH, type MarkerSetSpec } from './markerSets';

interface Events {
  ready: YuiAtlasBridge;
  worldChanged: string | null;
  cameraMove: CameraState;
}
type BridgeEvent = keyof Events;
type Listener<K extends BridgeEvent> = (value: Events[K]) => void;

/** Camera pose for extensions: position is the orbit focus (or the eye while flying); angles in degrees. */
export interface CameraState { mode: ViewMode; x: number; y: number; z: number; yaw: number; pitch: number; distance: number }

export interface YuiAtlasBridge {
  readonly version: 1;
  getWorld(): string | null;
  getWorlds(): ReadonlyArray<WorldMeta>;
  getCamera(): CameraState;
  flyTo(x: number, y: number, z: number, distance?: number): void;
  selectWorld(worldId: string): void;
  project(x: number, y: number, z: number): [number, number] | null;
  addClientLayer(id: string, spec: MarkerSetSpec): void;
  removeClientLayer(id: string): void;
  on<K extends BridgeEvent>(event: K, listener: Listener<K>): () => void;
  getOverlayRoot(): HTMLElement;
}

declare global {
  interface Window { yuiAtlas?: YuiAtlasBridge }
}

interface BridgeHost {
  camera: Camera;
  layers: LayerStore;
  world(): string | null;
  worlds(): readonly WorldMeta[];
  select(worldId: string): void;
  project(p: Vec3): [number, number] | null;
  overlayRoot(): HTMLElement;
}

const DEG = 180 / Math.PI;
const EVENTS: readonly BridgeEvent[] = ['ready', 'worldChanged', 'cameraMove'];

function cameraState(camera: Camera): CameraState {
  const [x, y, z] = camera.mode === 'fly' ? camera.flyPos : camera.target;
  return { mode: camera.mode, x, y, z, yaw: camera.yaw * DEG, pitch: camera.pitch * DEG, distance: camera.distance };
}

/** The bridge object and its private emitter. A throwing listener is logged and never breaks the map loop. */
export function createBridge(host: BridgeHost) {
  // Heterogeneous subscriptions are erased only here; both public boundaries enforce the payload.
  const listeners = new Map<BridgeEvent, Set<Listener<BridgeEvent>>>(EVENTS.map(e => [e, new Set()]));
  let ready = false;
  // Events emitted from inside a listener (e.g. selectWorld in worldChanged) are queued, so every
  // listener sees every event in the same order.
  const queue: [BridgeEvent, Events[BridgeEvent]][] = [];
  let dispatching = false;
  const call = (fn: Listener<BridgeEvent>, value: Events[BridgeEvent]) => {
    try { fn(value); } catch (err) { console.error('YuiAtlas extension listener failed', err); }
  };
  const finite = (...v: unknown[]) => v.every(n => typeof n === 'number' && Number.isFinite(n));
  const bridge: YuiAtlasBridge = Object.freeze({
    version: 1 as const,
    getWorld: () => host.world(),
    getWorlds: () => Object.freeze([...host.worlds()]),
    getCamera: () => cameraState(host.camera),
    flyTo(x: number, y: number, z: number, distance?: number) {
      if (!finite(x, y, z) || (distance !== undefined && !finite(distance))) throw new TypeError('yuiAtlas.flyTo: coordinates must be finite numbers');
      const d = distance === undefined ? undefined : Math.max(MIN_DISTANCE, Math.min(host.camera.maxDistance, distance));
      host.camera.flyTo([x, y, z], d);
    },
    selectWorld(worldId: string) {
      if (worldId !== host.world() && host.worlds().some(w => w.id === worldId)) host.select(worldId);
    },
    project: (x: number, y: number, z: number) => finite(x, y, z) ? host.project([x, y, z]) : null,
    addClientLayer: (id: string, spec: MarkerSetSpec) => host.layers.addClient(id, spec),
    removeClientLayer: (id: string) => host.layers.removeClient(id),
    on<K extends BridgeEvent>(event: K, callback: Listener<K>) {
      const listener = callback as Listener<BridgeEvent>;
      const set = listeners.get(event);
      if (!set || typeof listener !== 'function') throw new TypeError(`yuiAtlas.on: unknown event ${String(event)}`);
      set.add(listener);
      // Late subscribers (extensions load after start-up) still get 'ready', asynchronously like everyone else.
      if (event === 'ready' && ready) queueMicrotask(() => { if (set.has(listener)) call(listener, bridge); });
      return () => { set.delete(listener); };
    },
    getOverlayRoot: () => host.overlayRoot(),
  });
  return {
    bridge,
    emit(...args: ['ready'] | ['worldChanged', Events['worldChanged']] | ['cameraMove', CameraState]) {
      if (args[0] === 'ready') {
        if (ready) return;
        ready = true;
        queue.push(['ready', bridge]);
      } else queue.push(args);
      if (dispatching) return;
      dispatching = true;
      try {
        for (let next = queue.shift(); next; next = queue.shift()) {
          for (const fn of [...listeners.get(next[0])!]) call(fn, next[1]);
        }
      } finally { dispatching = false; }
    },
    listening: (event: BridgeEvent) => listeners.get(event)!.size > 0,
    dispose() {
      for (const set of listeners.values()) set.clear();
      queue.length = 0;
    },
  };
}

/** Minimal document surface used by [loadExtensions] (a fake in tests). */
export interface ExtensionDocument {
  createElement(tag: 'script' | 'link'): HTMLScriptElement | HTMLLinkElement;
  head: { append(node: Node): void };
}

const loadedOnPage = new Set<string>();

/**
 * Loads registered extension styles and scripts once each. Only same-origin `/api/v1/ext/…` paths
 * (resolved against the page base, so sub-path proxies work) are accepted; a missing manifest
 * (static hosting, older server) or any malformed entry is skipped silently. Returns how many tags were added.
 */
export async function loadExtensions(fetchFn: FetchFn, base: string, doc: ExtensionDocument, loaded = loadedOnPage, signal?: AbortSignal): Promise<number> {
  let manifest: unknown;
  try {
    const r = await fetchFn(apiUrl(base, 'api/v1/ext/manifest.json'), { cache: 'no-cache', signal });
    if (!r.ok) return 0;
    manifest = await r.json();
  } catch {
    return 0;
  }
  if (signal?.aborted || manifest === null || typeof manifest !== 'object') return 0;
  const origin = new URL(base).origin;
  const urls = (list: unknown) => [...new Set((Array.isArray(list) ? list : [])
    .filter((p): p is string => typeof p === 'string' && EXT_PATH.test(p))
    .map(p => apiUrl(base, p)))]
    .filter(u => new URL(u).origin === origin && !loaded.has(u));
  const { scripts, styles } = manifest as { scripts?: unknown; styles?: unknown };
  let added = 0;
  for (const href of urls(styles)) {
    loaded.add(href);
    const link = doc.createElement('link') as HTMLLinkElement;
    link.rel = 'stylesheet'; link.href = href; link.dataset.yuiatlasExt = '';
    doc.head.append(link); added++;
  }
  for (const src of urls(scripts)) {
    loaded.add(src);
    const script = doc.createElement('script') as HTMLScriptElement;
    script.src = src; script.async = false; script.dataset.yuiatlasExt = '';
    doc.head.append(script); added++;
  }
  return added;
}
