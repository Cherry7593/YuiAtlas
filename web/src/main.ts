import { Api, HttpError, type ShardMeta, type WorldMeta } from './net/api';
import { mergeUpdate, planUpdate, type PendingUpdate } from './net/pendingUpdate';
import { LiveSocket } from './net/liveSocket';
import { CancelledError, VmapClient } from './net/vmapClient';
import { TileCache, tileCacheBytesFor } from './net/tileCache';
import { currentDeviceEnv, detectInitialQuality, IdleThrottle, PerformanceGuard } from './render/adaptive';
import { Camera, START_DISTANCE } from './render/camera';
import { createRenderer, type RenderSettings } from './render/renderer';
import { streamPresetFor, WorldStream } from './stream/worldStream';
import { MeshWorkerPool } from './worker/pool';
import { buildDeepLink, pageBase, parseDeepLink } from './ui/deeplink';
import { Hud } from './ui/hud';
import { createBridge, loadExtensions } from './ext/bridge';
import { LayerStore } from './ext/layers';
import { ExtOverlay } from './ext/overlay';

const EMPTY = '该世界暂无地图数据，可在游戏内执行 /yuiatlas render all 开始生成';
const NO_PACK = '尚未加载原版资源包，当前以纯色方块预览';
const MAP_UPDATE_COOLDOWN_MS = 30_000;
const DIMENSION_ID: Record<WorldMeta['dimension'], number> = { overworld: 0, nether: 1, end: 2 };
const base = pageBase(location);

async function copyLink(url: string) {
  // Plain HTTP is common on a LAN; the secure-context clipboard API may not exist.
  if (navigator.clipboard) return navigator.clipboard.writeText(url);
  const input = document.createElement('textarea');
  input.value = url; input.style.position = 'fixed'; input.style.opacity = '0';
  const focus = document.activeElement;
  document.body.append(input); input.select();
  try { if (!document.execCommand('copy')) throw new Error('clipboard unavailable'); }
  finally { input.remove(); if (focus instanceof HTMLElement) focus.focus(); }
}

async function start() {
  const api = new Api(new URL('./', base).href, fetch.bind(window));
  const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
  const renderer = createRenderer(canvas);
  const device = currentDeviceEnv(renderer.gpuRenderer);
  const defaultQuality = detectInitialQuality(device);
  const guard = new PerformanceGuard(performance.now());
  const idle = new IdleThrottle();
  const pool = new MeshWorkerPool(() => new Worker(new URL('./worker/meshWorker.ts', import.meta.url), { type: 'module' }));
  // Shared by every world/dimension client: keys carry the world URL and the pinned ETag.
  // Low-memory devices keep a smaller in-heap tile LRU and smaller mesh caches (the disk cache is unchanged).
  const tileCache = new TileCache({ maxBytes: tileCacheBytesFor(device.memoryGb) });
  const streamPreset = (q: Parameters<typeof streamPresetFor>[0]) => streamPresetFor(q, device.memoryGb);
  const camera = new Camera();
  const link = parseDeepLink(location.search, location.hash);
  let world: WorldMeta | undefined;
  let client: VmapClient | undefined;
  let stream: WorldStream | undefined;
  let worlds: WorldMeta[] = [], havePack = false, hash: string | null = null;
  let stopped = false, frame = 0, message = '';
  let lastNotice: string | null = null;
  const notices = () => {
    const text = [message, client?.state === 'ready' && !client.superChunkCount ? EMPTY : '', !havePack && hash !== null ? NO_PACK : ''].filter(Boolean).join(' · ');
    // palette/coordinate onChange events repeat often: skip identical text to avoid HUD flicker.
    if (text === lastNotice) return;
    lastNotice = text; hud.notice('map', text);
  };
  const report = (err: unknown) => {
    if (stopped || err instanceof CancelledError) return;
    console.warn('YuiAtlas', err); message = '地图加载失败，请刷新重试'; notices();
  };
  const hud = new Hud(camera, {
    world: id => select(id, false),
    spawn: () => { if (world) camera.flyTo(world.spawn, 140); },
    copy: () => copyLink(buildDeepLink(base, world?.id ?? '', ...(camera.mode === 'fly' ? camera.flyPos : camera.focus()))),
    defaultQuality,
    quality: (q, manual) => {
      if (manual) guard.onManualQuality(performance.now());
      stream?.setOptions(streamPreset(q));
    },
  });
  let pendingUpdate: PendingUpdate | null = null;
  let firstView = true;
  // An update request in flight: its own onChange events must not extend the cooldown or start another reload.
  let applying: Promise<void> | null = null;
  let lastMapReload = 0;
  let mapReloadTimer: number | undefined;
  const clearPendingUpdate = () => {
    pendingUpdate = null;
    if (mapReloadTimer !== undefined) { clearTimeout(mapReloadTimer); mapReloadTimer = undefined; }
  };
  const flushMapUpdate = () => {
    if (mapReloadTimer !== undefined) { clearTimeout(mapReloadTimer); mapReloadTimer = undefined; }
    if (stopped || !pendingUpdate || !world || !client || pendingUpdate.worldId !== world.id) {
      pendingUpdate = null; return;
    }
    // Never abort an in-flight header/index download: on slow links that would livelock map startup.
    if (client.state === 'opening' || (client.sharded && firstView) || applying) return;
    if (client.state === 'ready' && client.etag === pendingUpdate.etag) { pendingUpdate = null; return; }
    const wait = lastMapReload + MAP_UPDATE_COOLDOWN_MS - performance.now();
    if (wait > 0 && client.state === 'ready' && !client.sharded) {
      mapReloadTimer = window.setTimeout(flushMapUpdate, wait);
      return;
    }
    const current = client;
    const plan = planUpdate(pendingUpdate, current.sharded);
    pendingUpdate = null;
    lastMapReload = performance.now();
    const run = plan.kind === 'shards' ? current.updateShards(plan.etag, plan.shards, plan.paletteEtag)
      : plan.kind === 'coords' ? current.mapUpdated(plan.etag, plan.coords, plan.tags)
      : current.sharded ? current.open('reset') : current.mapUpdated(plan.etag, [], plan.tags);
    const done = applying = run.catch(err => { if (client === current) report(err); }).then(() => {
      if (applying !== done) return;
      applying = null;
      lastMapReload = performance.now();
      // Events that arrived while this request was in flight are applied afterwards, never dropped.
      if (pendingUpdate && client === current) flushMapUpdate();
    });
    void scheduleMeta();
  };
  const queueMapUpdate = (id: string, etag: string, coords: [number, number][], shards?: ShardMeta[], paletteEtag?: string) => {
    if (world?.id !== id) return;
    pendingUpdate = mergeUpdate(pendingUpdate, id, etag, coords, shards, paletteEtag);
    flushMapUpdate();
  };
  const syncLive = () => { if (world) hud.live(live.players, live.markers.get(world.id) ?? [], world.id, overlay.listed()); };
  // Plugin marker sets (server, per world) and page-local client layers; see docs/http-api-v1.md §9.
  const layers = new LayerStore(api.base);
  const overlay = new ExtOverlay(layers, syncLive);
  // One request in flight per world; notifications during it cause exactly one follow-up fetch, so a
  // slow link under a steady stream of updates still applies results. A world switch supersedes it.
  // Transient failures (network, 5xx) retry with back-off until the world changes; 404 means no support.
  let setsSeq = 0, setsBusy: string | null = null, setsAgain = false, setsRetry = 0;
  let setsTimer: number | undefined;
  const loadMarkerSets = async (id: string) => {
    if (setsBusy === id) { setsAgain = true; return; }
    clearTimeout(setsTimer);
    const seq = ++setsSeq;
    setsBusy = id; setsAgain = false;
    let retry = false;
    try {
      const json = await api.markerSets(id);
      if (seq === setsSeq && !stopped) { layers.setServer(id, json); setsRetry = 0; }
    } catch (err) {
      // Older servers and static hosting have no such route: no extension layers.
      if (!(err instanceof HttpError && err.status === 404)) { console.warn('YuiAtlas', err); retry = true; }
    } finally {
      if (seq === setsSeq) {
        setsBusy = null;
        if (!stopped && world?.id === id) {
          if (setsAgain) void loadMarkerSets(id);
          else if (retry) setsTimer = window.setTimeout(() => { if (world?.id === id) void loadMarkerSets(id); }, Math.min(30_000, 2000 * 2 ** setsRetry++));
        }
      }
    }
  };
  const ext = createBridge({
    camera, layers,
    world: () => world?.id ?? null,
    worlds: () => worlds,
    select: id => select(id, false),
    project: p => renderer.project(p),
    overlayRoot: () => overlay.root,
  });
  const live = new LiveSocket(api.liveUrl(), {
    status: s => hud.status(s), players: syncLive, markers: syncLive,
    markerSets: id => { if (world?.id === id) void loadMarkerSets(id); },
    snapshot: missed => {
      syncLive();
      // The first page load fetched before the socket existed: every snapshot re-validates (cheap 304).
      if (world) void loadMarkerSets(world.id);
      if (missed) client?.open('reset').catch(report);
      void scheduleMeta();
    },
    mapUpdated: (id, etag, _generation, coords, shards, paletteEtag) => queueMapUpdate(id, etag, coords, shards, paletteEtag),
  });

  function select(id: string, initial: boolean) {
    const before = world?.id ?? null;
    switchWorld(id, initial);
    // Notify only once the camera and streams belong to the new world (listeners may flyTo or select again).
    if ((world?.id ?? null) !== before) ext.emit('worldChanged', world?.id ?? null);
  }

  function switchWorld(id: string, initial: boolean) {
    clearPendingUpdate(); applying = null; firstView = true;
    guard.resetWindow(performance.now());
    stream?.dispose(); client?.dispose(); stream = undefined; client = undefined;
    world = worlds.find(w => w.id === id) ?? worlds[0];
    hud.worlds(worlds, world?.id ?? '');
    if (layers.setWorld(world?.id ?? null)) setsRetry = 0;
    if (world) void loadMarkerSets(world.id);
    if (!world) { message = EMPTY; notices(); return; }
    message = ''; syncLive(); notices();
    const useLink = initial && (!link.world || link.world === world.id);
    const [x, y, z] = world.spawn;
    const linked = useLink && (link.x !== null || link.z !== null);
    // Open high above the spawn (a dozen macro tiles fill the view at once); deep links open closer.
    const linkedY = link.y !== null ? Math.max(-128, Math.min(link.y, 700)) : y;
    camera.jumpTo(useLink ? [link.x ?? x, linkedY, link.z ?? z] : world.spawn, linked ? 160 : START_DISTANCE);
    const current = client = new VmapClient(api.mapUrl(world.id), api.fetchFn, { dimension: DIMENSION_ID[world.dimension] ?? 0, tileCache });
    stream = new WorldStream(current, pool, renderer, (err, retryingChunk) => {
      if (!retryingChunk) return report(err);
      console.warn('YuiAtlas', err); hud.toast('部分区块加载失败，正在重试');
    }, streamPreset(hud.quality));
    current.onChange(change => {
      message = ''; notices();
      // Changes caused by our own update (palette/coords) must not push the next cooldown back.
      if (!applying && change.kind !== 'partial') lastMapReload = performance.now();
      if (pendingUpdate && !applying) flushMapUpdate();
    });
    current.open().catch(err => { if (client === current) report(err); });
  }

  // Serialize model-table swaps: every uploaded mesh and texture array must share layer numbering.
  let refreshing = false, requested = false;
  async function refresh(initial = false) {
    const observed = client, reconcile = observed?.metaReconciler();
    const meta = await api.meta();
    if (stopped) return;
    // Start the snapshot handshake now. The animation loop (and thus meshing) starts after setResources.
    if (initial) { worlds = meta.worlds; select(link.world ?? '', true); }
    for (let attempt = 0; meta.resourcesHash !== hash; attempt++) {
      const baked = await api.baked(attempt ? '' : meta.resourcesHash);
      if (stopped) return;
      const json = baked.json;
      const pack = json?.format === 'yuiatlas-baked-v1' && Object.values(json.textures).some(t => t.present) ? json : null;
      try {
        const tables = await renderer.loadResources(pack);
        if (stopped) return;
        pool.setResources(tables); hash = baked.hash; havePack = tables.hasResources;
        stream?.resourcesChanged(); notices();
        break;
      } catch (e) {
        if (stopped) return;
        // The pack changed between its manifest and PNG. Retry only resources, not the map handshake.
        if (!(e instanceof HttpError && e.status === 412) || attempt >= 2) throw e;
      }
    }
    if (initial) return;
    if (client !== observed) { requested = true; return; }
    worlds = meta.worlds;
    if (!world || !worlds.some(w => w.id === world!.id)) select('', false);
    else {
      world = worlds.find(w => w.id === world!.id)!;
      hud.worlds(worlds, world.id);
      // A snapshot may have been published between initial HTTP startup and the WS handshake.
      await reconcile?.(world.etag);
    }
  }
  async function scheduleMeta() {
    requested = true;
    if (refreshing) return;
    refreshing = true;
    try { while (requested && !stopped) { requested = false; await refresh(); } }
    catch (e) { report(e); }
    finally { refreshing = false; }
  }

  let timer: number | undefined;
  const onVisibility = () => { if (!document.hidden) guard.resetWindow(performance.now()); };
  const stop = () => {
    if (stopped) return;
    stopped = true; clearPendingUpdate(); clearTimeout(setsTimer); cancelAnimationFrame(frame); clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    live.stop(); stream?.dispose(); client?.dispose(); pool.dispose(); renderer.dispose();
  };
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); stop(); hud.notice('error', '图形设备连接中断，正在恢复'); });
  canvas.addEventListener('webglcontextrestored', () => location.reload(), { once: true });
  window.addEventListener('pagehide', e => { if (!e.persisted) stop(); });
  document.addEventListener('visibilitychange', onVisibility);

  try { await refresh(true); } catch (err) { stop(); throw err; }
  if (stopped) return;
  live.start();
  window.yuiAtlas = ext.bridge;
  ext.emit('ready');
  void loadExtensions(api.fetchFn, api.base, document);
  // Resource-pack replacements don't necessarily publish a new map frame.
  timer = window.setInterval(scheduleMeta, 30_000);
  let last = performance.now(), fps = 60, lastLink = 0, lastStats = 0, lastPose = '';
  const empty = new Set<string>();
  // What the last drawn frame looked like, field by field: comparing numbers every frame allocates nothing
  // (a joined signature string was ~200 bytes of garbage per frame).
  const drawn = {
    x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, fov: NaN, w: -1, h: -1, time: NaN, dimension: '',
    shadows: false, raining: false, quality: '', scale: NaN, visible: -1,
  };
  const eye: [number, number, number] = [0, 0, 0];
  const settings: RenderSettings = { time: 6000, dimension: 'overworld', shadows: true, raining: false, quality: 'fancy', renderScale: 1 };
  const hudStats = () => stream?.hudStats ?? { macro: 0, detail: 0 };
  const tick = (now: number) => {
    if (stopped) return;
    const dtMs = Math.max(1, now - last);
    const dt = dtMs / 1000;
    last = now;
    if (document.hidden) {
      frame = requestAnimationFrame(tick);
      return;
    }
    camera.update(now); stream?.update(camera, now);
    // Do not cancel the initial visible requests to chase publications on a busy server. An empty
    // view also settles: a queued delta may be the one that adds the very first shard here.
    if (firstView && client?.state === 'ready' && stream &&
        (stream.visible.size || (!client.loadingShardCoords && !stream.inFlight && !stream.macroInFlight))) {
      firstView = false;
      if (pendingUpdate) flushMapUpdate();
    }
    const env = world && live.worlds.get(world.id);
    const drawTime = hud.time ?? env?.time ?? 6000;
    const drawDim = world?.dimension ?? 'overworld';
    const drawRain = env?.raining ?? false;
    camera.eye(eye);
    const cw = canvas.clientWidth, ch = canvas.clientHeight, shown = stream?.visible.size ?? 0;
    const d = drawn;
    const changed = eye[0] !== d.x || eye[1] !== d.y || eye[2] !== d.z || camera.yaw !== d.yaw || camera.pitch !== d.pitch ||
      camera.fov !== d.fov || cw !== d.w || ch !== d.h || drawTime !== d.time || drawDim !== d.dimension ||
      hud.shadows !== d.shadows || drawRain !== d.raining || hud.quality !== d.quality || guard.renderScale !== d.scale ||
      shown !== d.visible;
    const active = changed || renderer.needsDraw || Boolean(stream && (stream.inFlight || stream.macroInFlight));
    if (idle.shouldDraw(now, active)) {
      d.x = eye[0]; d.y = eye[1]; d.z = eye[2]; d.yaw = camera.yaw; d.pitch = camera.pitch; d.fov = camera.fov;
      d.w = cw; d.h = ch; d.time = drawTime; d.dimension = drawDim; d.shadows = hud.shadows; d.raining = drawRain;
      d.quality = hud.quality; d.scale = guard.renderScale; d.visible = shown;
      if (!idle.idle) {
        fps += (1 / dt - fps) * 0.06;
        const action = guard.sample(now, dtMs, hud.quality);
        if (action?.quality) {
          hud.setQuality(action.quality, false, false);
          stream?.setOptions(streamPreset(action.quality));
          if (action.toast) hud.toast(action.toast);
        }
      }
      settings.time = drawTime; settings.dimension = drawDim; settings.shadows = hud.shadows; settings.raining = drawRain;
      settings.quality = hud.quality; settings.renderScale = guard.renderScale;
      renderer.draw(camera, settings, stream?.visible ?? empty);
    }
    if (now - lastStats > 500) {
      // Diagnostics for headless checks and bug reports (draw calls, triangles, shadow cache misses).
      lastStats = now;
      const s = renderer.stats;
      canvas.dataset.drawCalls = String(s.drawCalls); canvas.dataset.triangles = String(s.triangles);
      canvas.dataset.shadowPasses = String(s.shadowPasses); canvas.dataset.chunks = String(s.chunks);
      canvas.dataset.macroChunks = String(s.macroChunks);
    }
    overlay.update(camera, renderer.clip, renderer.project);
    hud.update(dt, fps, hudStats, renderer.project);
    if (ext.listening('cameraMove')) {
      const pose = `${camera.mode},${eye.join()},${camera.yaw},${camera.pitch}`;
      if (pose !== lastPose) { lastPose = pose; ext.emit('cameraMove', ext.bridge.getCamera()); }
    }
    if (world && now - lastLink > 750) {
      lastLink = now;
      const url = buildDeepLink(base, world.id, ...(camera.mode === 'fly' ? camera.flyPos : camera.focus()));
      if (url !== location.href) history.replaceState(null, '', url);
    }
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);

}

start().catch(err => {
  console.error('YuiAtlas', err);
  const notice = document.querySelector<HTMLElement>('#notice')!;
  notice.hidden = false; notice.textContent = `无法打开地图：${err instanceof Error ? err.message : String(err)}`;
});
