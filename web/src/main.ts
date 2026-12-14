import { Api, HttpError, type Marker, type WorldMeta } from './net/api';
import { MapUpdates } from './net/mapUpdates';
import { markerSync } from './ext/markerSync';
import { LiveSocket } from './net/liveSocket';
import { browserOnline, isAbort, retryTransient } from './net/retry';
import { CancelledError, VmapClient } from './net/vmapClient';
import { TileCache, tileCacheBytesFor, tileCachePendingBytesFor } from './net/tileCache';
import { currentDeviceEnv, detectInitialQuality, FramePacer, PerformanceGuard } from './render/adaptive';
import { Camera, START_DISTANCE } from './render/camera';
import { createRenderer, type Quality, type RenderSettings } from './render/renderer';
import { streamPresetFor, WorldStream } from './stream/worldStream';
import { WorldView } from './stream/worldView';
import { OVERVIEW_PLANE_Y, OverviewLayer } from './stream/overviewLayer';
import { MeshWorkerPool } from './worker/pool';
import { clearContextFallback, contextFallback, noteContextLoss, sessionStore, takeSavedPose } from './ui/contextRecovery';
import { buildDeepLink, pageBase, parseDeepLink } from './ui/deeplink';
import { Hud, savedQuality } from './ui/hud';
import { observeViewport } from './ui/input';
import { coalesced } from './ui/placeIndex';
import { LoadingSplash } from './ui/splash';
import { createBridge, loadExtensions } from './ext/bridge';
import { LayerStore } from './ext/layers';
import { ExtOverlay } from './ext/overlay';

const EMPTY = '该世界暂无地图数据，可在游戏内执行 /yuiatlas render all 开始生成';
const NO_PACK = '尚未加载原版资源包，当前以纯色方块预览';
const RETRYING = '网络不稳，正在重试';
const OFFLINE = '网络已断开，恢复后自动继续';
const CONTEXT_LOST = '图形设备连接中断，正在恢复';
const CONTEXT_STUCK = '图形设备没有恢复，请刷新页面';
const CONTEXT_HALT = '图形设备不稳定，已改用流畅画质，请刷新页面';
/** How long a lost WebGL context may take to come back before the notice asks for a manual refresh. */
const CONTEXT_RESTORE_WAIT_MS = 10_000;
/** Shared "no markers": the 查找 index keeps its marker half while it is handed the same array. */
const NO_MARKERS: Marker[] = [];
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
  const splash = LoadingSplash.attach();
  const api = new Api(new URL('./', base).href, fetch.bind(window));
  const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
  const session = new AbortController();
  // /meta supplies both worlds and the immutable resource key. Overlap it with GL and worker startup.
  let firstMeta: ReturnType<Api['meta']> | undefined = api.meta(session.signal);
  firstMeta.catch(() => {}); // consumed by patient() below, unless synchronous GL setup fails
  let renderer: ReturnType<typeof createRenderer>;
  try { renderer = createRenderer(canvas); }
  catch (error) { session.abort(); throw error; }
  const viewport = observeViewport(canvas, session.signal);
  const device = currentDeviceEnv(renderer.gpuRenderer);
  const saved = savedQuality();
  const defaultQuality = saved ?? detectInitialQuality(device);
  const guard = new PerformanceGuard(performance.now());
  if (saved) guard.onManualQuality(performance.now());
  const pacer = new FramePacer();
  const { idle, resolution } = pacer;
  const frameInput = {
    drawable: false, motion: false, resized: false, alpha: 1, loading: false, animated: false, focused: false, powerSave: false,
  };
  const pool = new MeshWorkerPool(() => new Worker(new URL('./worker/meshWorker.ts', import.meta.url), { type: 'module' }));
  // Shared by every world/dimension client: keys carry the world URL and the pinned ETag.
  // Low-memory devices keep a smaller in-heap tile LRU and smaller mesh caches (the disk cache is unchanged).
  const tileCache = new TileCache({
    maxBytes: tileCacheBytesFor(device.memoryGb), maxPendingBytes: tileCachePendingBytesFor(device.memoryGb),
  });
  const streamPreset = (q: Quality) => streamPresetFor(q, device.memoryGb);
  const camera = new Camera();
  const empty = new Set<string>();
  const settings: RenderSettings = { viewport, time: 6000, dimension: 'overworld', shadows: defaultQuality !== 'fast', raining: false, quality: defaultQuality, renderScale: 1 };
  // Paint the sky dome immediately so the WebGL canvas never sits on its default black framebuffer during startup.
  renderer.draw(camera, settings, empty);
  const link = parseDeepLink(location.search, location.hash);
  // After a lost WebGL context the page reloads: the exact view it had is waiting in sessionStorage.
  const contextStore = sessionStore();
  let restored = takeSavedPose(contextStore, Date.now());
  /** Aborted on every world switch: requests that only make sense for the world they were started for. */
  let worldAbort = new AbortController();
  let world: WorldMeta | undefined;
  let view: WorldView | undefined;
  let loadMarkerSets: (() => Promise<void>) | undefined;
  let resourcesHash = '';
  let worlds: WorldMeta[] = [], havePack = false, hash: string | null = null;
  let stopped = false, frame = 0, message = '';
  let lastNotice: string | null = null;
  const notices = () => {
    const client = view?.client;
    const text = [message, client?.state === 'ready' && !client.superChunkCount ? EMPTY : '', !havePack && hash !== null ? NO_PACK : ''].filter(Boolean).join(' · ');
    // palette/coordinate onChange events repeat often: skip identical text to avoid HUD flicker.
    if (text === lastNotice) return;
    lastNotice = text; hud.notice('map', text);
  };
  const report = (err: unknown) => {
    if (stopped || err instanceof CancelledError || isAbort(err)) return;
    console.warn('YuiAtlas', err); message = '地图加载失败，请刷新重试'; splash.dismiss(); notices();
  };
  const hud = new Hud(camera, {
    world: id => select(id, false),
    spawn: () => { if (world) camera.flyTo(world.spawn, 140); },
    copy: () => copyLink(buildDeepLink(base, world?.id ?? '', ...(camera.mode === 'fly' ? camera.flyPos : camera.focus()))),
    defaultQuality,
    quality: q => {
      guard.onManualQuality(performance.now());
      clearContextFallback(contextStore);
      applyQuality(q);
    },
  }, viewport);
  /** Stream LOD/budget preset and the 2D texture budget of a quality chip (manual or automatic switch). */
  function applyQuality(q: Quality) {
    const preset = streamPreset(q);
    view?.stream.setOptions(preset);
    view?.overview.setBudget(preset.overviewBudgetBytes ?? 0);
  }
  // The graphics device gave up twice in a row in this tab: stay on the light preset until the player picks one.
  if (contextFallback(contextStore) && hud.quality !== 'fast') hud.setQuality('fast');
  // A socket snapshot notifies players and then the markers of every world: one HUD update per burst is enough.
  const syncLive = coalesced(() => { if (world && !stopped) hud.live(live.players, live.markers.get(world.id) ?? NO_MARKERS, world.id, overlay.listed()); });
  // Plugin marker sets (server, per world) and page-local client layers; see docs/http-api-v1.md §9.
  const layers = new LayerStore(api.base);
  const overlay = new ExtOverlay(layers, syncLive);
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
    markerSets: id => { if (world?.id === id) void loadMarkerSets?.(); },
    snapshot: missed => {
      syncLive();
      // The first page load fetched before the socket existed: every snapshot re-validates (cheap 304).
      void loadMarkerSets?.();
      if (missed) view?.client.open('reset').catch(report);
      void scheduleMeta();
    },
    mapUpdated: (id, etag, _generation, coords, shards, paletteEtag) => {
      if (world?.id === id) view?.updates.queue(etag, coords, shards, paletteEtag);
    },
  });

  function select(id: string, initial: boolean) {
    if (stopped) return;
    const before = world?.id ?? null;
    switchWorld(id, initial);
    // Notify only once the camera and streams belong to the new world (listeners may flyTo or select again).
    if ((world?.id ?? null) !== before) ext.emit('worldChanged', world?.id ?? null);
  }

  function switchWorld(id: string, initial: boolean) {
    worldAbort.abort(); worldAbort = new AbortController();
    guard.resetWindow(performance.now());
    view?.dispose();
    view = undefined;
    camera.setOverview(true);
    world = worlds.find(w => w.id === id) ?? worlds[0];
    hud.worlds(worlds, world?.id ?? '');
    layers.setWorld(world?.id ?? null);
    loadMarkerSets = world ? markerSync(api, layers, world.id, worldAbort.signal) : undefined;
    void loadMarkerSets?.();
    if (!world) { message = EMPTY; notices(); return; }
    message = ''; syncLive(); notices();
    const useLink = initial && (!link.world || link.world === world.id);
    const [x, y, z] = world.spawn;
    const linked = useLink && (link.x !== null || link.z !== null);
    // Open high above the spawn (a dozen macro tiles fill the view at once); deep links open closer.
    const linkedY = link.y !== null ? Math.max(-128, Math.min(link.y, 700)) : y;
    camera.jumpTo(useLink ? [link.x ?? x, linkedY, link.z ?? z] : world.spawn, linked ? 160 : START_DISTANCE);
    // Reloaded after a lost graphics context: back to the exact view (mode, angles, distance), once.
    if (initial && restored?.world === world.id) camera.restore(restored);
    if (initial) restored = null;
    const client = new VmapClient(api.mapUrl(world.id), api.fetchFn, { dimension: DIMENSION_ID[world.dimension] ?? 0, tileCache });
    const preset = streamPreset(hud.quality);
    const stream = new WorldStream(client, pool, renderer, (err, retryingChunk) => {
      if (!retryingChunk) return report(err);
      console.warn('YuiAtlas', err); hud.toast('部分区块加载失败，正在重试');
    }, preset);
    const overview = new OverviewLayer(client, renderer, resourcesHash, { budgetBytes: preset.overviewBudgetBytes, uploads: stream.uploads });
    const updates = new MapUpdates(world.id, client, scheduleMeta, report);
    view = new WorldView(client, stream, overview, updates, camera, () => streamPreset(hud.quality));
    client.onChange(change => {
      message = ''; notices();
      updates.changed(change.kind === 'partial');
    });
    client.open().catch(err => { if (view?.client === client) report(err); });
  }

  // Serialize model-table swaps: every uploaded mesh and texture array must share layer numbering.
  let refreshing = false, requested = false;
  // First load only: a network blip or a 5xx/429 on /meta, baked.json or an atlas page is retried (capped back-off
  // with jitter, at once when the browser comes back online) instead of ending in a dead page — the socket and
  // the 30 s refresh that could recover it are not running yet. One awaited loop: nothing is ever started twice.
  // Later refreshes keep failing fast: the timer is their retry.
  let waiting = false;
  const online = browserOnline();
  const patient = async <T>(run: () => Promise<T>): Promise<T> => {
    const value = await retryTransient(run, {
      signal: session.signal, online,
      onWait: w => {
        console.warn('YuiAtlas', w.error); waiting = true;
        message = w.offline ? OFFLINE : RETRYING;
        splash.setMessage(message);
        notices();
      },
    });
    if (waiting) {
      waiting = false;
      if (message === RETRYING || message === OFFLINE) { message = ''; notices(); }
    }
    return value;
  };
  async function refresh(initial = false) {
    const observed = view?.client, reconcile = observed?.metaReconciler();
    const load = <T>(run: () => Promise<T>) => initial ? patient(run) : run();
    if (initial) splash.setStage('connect');
    const meta = await load(() => {
      const pending = firstMeta;
      firstMeta = undefined;
      return pending ?? api.meta(session.signal);
    });
    if (stopped) return;
    resourcesHash = meta.resourcesHash;
    view?.overview.setResources(resourcesHash);
    // The snapshot and 2D tiles can already stream. Only meshing depends on setResources.
    // Every meta refresh re-applies web.title, so a config reload (or clearing it) reaches open pages.
    hud.setTitle(meta.title ?? '');
    if (initial) {
      hud.setAvatarUrl(meta.avatarUrl ?? '');
      worlds = meta.worlds;
      const savedWorld = restored?.world;
      select(savedWorld && worlds.some(w => w.id === savedWorld) ? savedWorld : link.world ?? '', true);
      splash.setStage('resources');
    }
    for (let attempt = 0; meta.resourcesHash !== hash; attempt++) {
      const baked = await load(() => api.baked(attempt ? '' : meta.resourcesHash, session.signal));
      if (stopped) return;
      const json = baked.json;
      const pack = json?.format === 'yuiatlas-baked-v1' && Object.values(json.textures).some(t => t.present) ? json : null;
      try {
        // A resource reload rebuilds every mesh: whatever was fetched ahead for the first view goes with it.
        if (!initial) view?.cancelPrefetch();
        const tables = await load(() => renderer.loadResources(pack, session.signal));
        if (stopped) return;
        pool.setResources(tables); hash = baked.hash; havePack = tables.hasResources;
        view?.stream.resourcesChanged(); notices();
        break;
      } catch (e) {
        if (stopped) return;
        // The pack changed between its manifest and PNG. Retry only resources, not the map handshake.
        if (!(e instanceof HttpError && e.status === 412) || attempt >= 2) throw e;
      }
    }
    if (initial) return;
    if (view?.client !== observed) { requested = true; return; }
    worlds = meta.worlds;
    const current = worlds.find(w => w.id === world?.id);
    if (!current) select('', false);
    else {
      world = current;
      hud.worlds(worlds, current.id);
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
  let displayedFps = -1;
  let focused = document.hasFocus();
  const onFocus = () => { focused = true; guard.resetWindow(performance.now()); };
  const onBlur = () => { focused = false; };
  const onVisibility = () => {
    if (document.hidden) { canvas.dataset.drawFps = '0'; displayedFps = 0; }
    else { focused = document.hasFocus(); guard.resetWindow(performance.now()); }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true; cancelAnimationFrame(frame); clearInterval(timer);
    // Every request still in flight (first-load retries, marker sets, atlas pages) ends here.
    worldAbort.abort(); session.abort();
    splash.dismiss();
    hud.dispose(); overlay.dispose(); live.stop(); view?.dispose(); pool.dispose(); renderer.dispose();
  };
  // A lost GL session may leave the page waiting for a manual reload. Keep third-party UI mounted until navigation.
  const page = new AbortController();
  const disposePage = () => {
    stop();
    page.abort();
    if (window.yuiAtlas === ext.bridge) delete window.yuiAtlas;
    ext.dispose();
    overlay.root.remove();
  };
  // A lost context takes all GPU state with it: keep the exact view for the reload that follows its restoration.
  // A second loss within a minute means the device is not coping: no more automatic reloads (see contextRecovery).
  const events = { signal: session.signal };
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    const next = noteContextLoss(contextStore, Date.now(), world ? { world: world.id, ...camera.capture() } : null);
    stop();
    hud.notice('error', next === 'reload' ? CONTEXT_LOST : CONTEXT_HALT);
    if (next !== 'reload') return;
    const timeout = window.setTimeout(() => hud.notice('error', CONTEXT_STUCK), CONTEXT_RESTORE_WAIT_MS);
    page.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    canvas.addEventListener('webglcontextrestored', () => {
      clearTimeout(timeout);
      location.reload();
    }, { once: true, signal: page.signal });
  }, events);
  window.addEventListener('pagehide', e => { if (!e.persisted) disposePage(); }, { signal: page.signal });
  document.addEventListener('visibilitychange', onVisibility, events);
  window.addEventListener('focus', onFocus, events);
  window.addEventListener('blur', onBlur, events);

  let last = performance.now(), lastLink = 0, lastStats = 0, lastMode = '';
  const pose = new Float64Array(5);
  const ground: NonNullable<RenderSettings['overview']> = { keys: [], y: 64 };
  let lastMotionDraw = -Infinity;
  // What the last drawn frame looked like, field by field: comparing numbers every frame allocates nothing
  // (a joined signature string was ~200 bytes of garbage per frame).
  const drawn = {
    x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, fov: NaN, w: -1, h: -1, dpr: -1, time: NaN, dimension: '',
    shadows: false, raining: false, quality: '', scale: NaN, visible: -1, overview: -1, alpha: NaN,
  };
  const eye: [number, number, number] = [0, 0, 0];
  const hudStats = () => ({
    ...(view && view.alpha > 0 ? view.stream.hudStats : { macro: 0, detail: 0 }),
    overview: view?.overview.active ? view.overview.shown.length : 0,
  });
  const tick = (now: number) => {
    if (stopped) return;
    const dtMs = Math.max(1, now - last);
    const dt = dtMs / 1000;
    last = now;
    if (document.hidden || (!world && hash === null)) {
      frame = requestAnimationFrame(tick);
      return;
    }
    hud.updateInput(dt);
    camera.update(now);
    const stream = view?.stream;
    const drawDim = world?.dimension ?? 'overworld';
    const { width, height } = renderer.overviewViewport;
    const ov = view?.update(now, width, height, drawDim, hash !== null);
    const alpha = view?.alpha ?? 1;
    const env = world && live.worlds.get(world.id);
    const drawTime = hud.time ?? env?.time ?? 6000;
    const drawRain = env?.raining ?? false;
    camera.eye(eye);
    const cw = viewport.width, ch = viewport.height, shown = stream?.visible.size ?? 0, tiles = ov?.version ?? -1;
    const d = drawn;
    const motion = d.w >= 0 && (eye[0] !== d.x || eye[1] !== d.y || eye[2] !== d.z || camera.yaw !== d.yaw ||
      camera.pitch !== d.pitch || camera.fov !== d.fov);
    const resized = cw !== d.w || ch !== d.h || window.devicePixelRatio !== d.dpr;
    const changed = drawTime !== d.time || drawDim !== d.dimension ||
      hud.shadows !== d.shadows || drawRain !== d.raining || hud.quality !== d.quality || guard.renderScale !== d.scale ||
      shown !== d.visible || tiles !== d.overview || alpha !== d.alpha;
    frameInput.drawable = cw > 0 && ch > 0;
    frameInput.motion = motion;
    frameInput.resized = resized;
    frameInput.alpha = alpha;
    // HTTP and worker jobs do not change pixels until installation. Do not redraw a stalled request at 30 Hz.
    frameInput.loading = changed || renderer.needsDraw || (splash.active && !!view && !view.firstView);
    frameInput.animated = renderer.animated;
    frameInput.focused = focused;
    frameInput.powerSave = hud.powerSave;
    const drew = pacer.shouldDraw(now, frameInput);
    if (drew) {
      d.x = eye[0]; d.y = eye[1]; d.z = eye[2]; d.yaw = camera.yaw; d.pitch = camera.pitch; d.fov = camera.fov;
      d.w = cw; d.h = ch; d.dpr = window.devicePixelRatio; d.time = drawTime; d.dimension = drawDim; d.shadows = hud.shadows; d.raining = drawRain;
      d.visible = shown; d.overview = tiles; d.alpha = alpha;
      // Only continuous camera draws measure performance, not deliberate loading/idle gaps.
      if (motion && focused) {
        const elapsed = now - lastMotionDraw;
        lastMotionDraw = now;
        if (elapsed > 250 || settings.moving !== resolution.moving) guard.resetWindow(now);
        const action = settings.moving === resolution.moving ? guard.sample(now, elapsed, hud.quality) : null;
        if (action?.quality) {
          hud.setQuality(action.quality);
          applyQuality(action.quality);
          if (action.toast) hud.toast(action.toast);
        }
      } else lastMotionDraw = -Infinity;
      settings.time = drawTime; settings.dimension = drawDim; settings.shadows = hud.shadows; settings.raining = drawRain;
      d.quality = settings.quality = hud.quality;
      d.scale = guard.renderScale;
      settings.moving = resolution.moving;
      settings.overviewScale = guard.renderScale;
      settings.renderScale = resolution.scale(guard.renderScale);
      if (ov) { ground.keys = ov.shown; ground.y = OVERVIEW_PLANE_Y[drawDim] ?? 64; }
      settings.overview = ov ? ground : undefined;
      settings.terrainAlpha = alpha;
      renderer.draw(camera, settings, stream?.visible ?? empty);
      if (splash.active && (shown > 0 || (ov?.shown.length ?? 0) > 0 || !view?.firstView)) splash.reveal();
    }
    const fps = idle.drawFps(now, drew);
    if (fps !== displayedFps) {
      displayedFps = fps;
      canvas.dataset.drawFps = String(fps);
    }
    if (now - lastStats > 500) {
      // Diagnostics for headless checks and bug reports (draw calls, triangles, shadow cache misses).
      lastStats = now;
      const s = renderer.stats;
      canvas.dataset.drawCalls = String(s.drawCalls); canvas.dataset.triangles = String(s.triangles);
      canvas.dataset.shadowPasses = String(s.shadowPasses); canvas.dataset.chunks = String(s.chunks);
      canvas.dataset.macroChunks = String(s.macroChunks);
      canvas.dataset.overviewTiles = String(s.overviewTiles);
      if (view) canvas.dataset.overviewRequests = String(view.client.stats.overview);
    }
    const { projectionChanged } = pacer;
    if (projectionChanged || overlay.needsUpdate) overlay.update(camera, renderer.clip, renderer.project, cw, ch);
    if (idle.shouldUpdateHud(now, drew, hud.needsUpdate)) hud.update(fps, hudStats, renderer.project, projectionChanged);
    if (drew && ext.listening('cameraMove') && (lastMode !== camera.mode || pose[0] !== eye[0] || pose[1] !== eye[1] ||
        pose[2] !== eye[2] || pose[3] !== camera.yaw || pose[4] !== camera.pitch)) {
      lastMode = camera.mode;
      pose.set(eye); pose[3] = camera.yaw; pose[4] = camera.pitch;
      ext.emit('cameraMove', ext.bridge.getCamera());
    }
    if (world && now - lastLink > 750) {
      lastLink = now;
      const url = buildDeepLink(base, world.id, ...(camera.mode === 'fly' ? camera.flyPos : camera.focus()));
      if (url !== location.href) history.replaceState(null, '', url);
    }
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  try { await refresh(true); } catch (err) { splash.dismiss(); if (stopped) return; disposePage(); throw err; }
  if (stopped) return;
  if (!world) splash.dismiss(); else splash.setStage('terrain');
  live.start();
  window.yuiAtlas = ext.bridge;
  ext.emit('ready');
  void loadExtensions(api.fetchFn, api.base, document, undefined, session.signal);
  // Resource-pack replacements don't necessarily publish a new map frame.
  timer = window.setInterval(scheduleMeta, 30_000);
}

start().catch(err => {
  console.error('YuiAtlas', err);
  const splash = document.querySelector<HTMLElement>('#splash');
  if (splash) splash.hidden = true;
  const notice = document.querySelector<HTMLElement>('#notice')!;
  notice.hidden = false; notice.textContent = `无法打开地图：${err instanceof Error ? err.message : String(err)}`;
});
