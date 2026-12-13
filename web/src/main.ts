import { Api, HttpError, type Marker, type ShardMeta, type WorldMeta } from './net/api';
import { mergeUpdate, planUpdate, type PendingUpdate } from './net/pendingUpdate';
import { LiveSocket } from './net/liveSocket';
import { browserOnline, isAbort, retryTransient } from './net/retry';
import { CancelledError, VmapClient } from './net/vmapClient';
import { TileCache, tileCacheBytesFor, tileCachePendingBytesFor } from './net/tileCache';
import { currentDeviceEnv, detectInitialQuality, IdleThrottle, MotionResolution, PerformanceGuard } from './render/adaptive';
import { Camera, START_DISTANCE } from './render/camera';
import { createRenderer, type RenderSettings } from './render/renderer';
import { firstViewMoved, firstViewPlan, MACRO_MAX_RADIUS, OVERVIEW_MACRO_RADIUS, streamPresetFor, WorldStream, type FirstViewPlan } from './stream/worldStream';
import { OVERVIEW_ONLY_HEIGHT, OVERVIEW_PLANE_Y, OverviewLayer, terrainAlpha, viewOfCamera } from './stream/overviewLayer';
import { MeshWorkerPool } from './worker/pool';
import { clearContextFallback, contextFallback, noteContextLoss, sessionStore, takeSavedPose } from './ui/contextRecovery';
import { buildDeepLink, pageBase, parseDeepLink } from './ui/deeplink';
import { Hud, savedQuality } from './ui/hud';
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
  const splash = LoadingSplash.attach();
  const api = new Api(new URL('./', base).href, fetch.bind(window));
  const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
  const renderer = createRenderer(canvas);
  const device = currentDeviceEnv(renderer.gpuRenderer);
  const saved = savedQuality();
  const defaultQuality = saved ?? detectInitialQuality(device);
  const guard = new PerformanceGuard(performance.now());
  if (saved) guard.onManualQuality(performance.now());
  const idle = new IdleThrottle();
  const resolution = new MotionResolution();
  const pool = new MeshWorkerPool(() => new Worker(new URL('./worker/meshWorker.ts', import.meta.url), { type: 'module' }));
  // Shared by every world/dimension client: keys carry the world URL and the pinned ETag.
  // Low-memory devices keep a smaller in-heap tile LRU and smaller mesh caches (the disk cache is unchanged).
  const tileCache = new TileCache({
    maxBytes: tileCacheBytesFor(device.memoryGb), maxPendingBytes: tileCachePendingBytesFor(device.memoryGb),
  });
  const streamPreset = (q: Parameters<typeof streamPresetFor>[0]) => streamPresetFor(q, device.memoryGb);
  const camera = new Camera();
  const lens: [number, number, number] = [0, 0, 0];
  /** Camera height above its ground reference (the HUD «镜头高»). */
  const heightOf = () => {
    camera.eye(lens);
    return Math.max(0, lens[1] - (camera.mode === 'fly' ? Math.min(lens[1], 64) : camera.target[1]));
  };
  const empty = new Set<string>();
  const settings: RenderSettings = { time: 6000, dimension: 'overworld', shadows: defaultQuality !== 'fast', raining: false, quality: defaultQuality, renderScale: 1 };
  // Paint the sky dome immediately so the WebGL canvas never sits on its default black framebuffer during startup.
  renderer.draw(camera, settings, empty);
  const link = parseDeepLink(location.search, location.hash);
  // After a lost WebGL context the page reloads: the exact view it had is waiting in sessionStorage.
  const contextStore = sessionStore();
  let restored = takeSavedPose(contextStore, Date.now());
  /** Aborted when the page stops: every request of the page hangs off it. */
  const session = new AbortController();
  /** Aborted on every world switch: requests that only make sense for the world they were started for. */
  let worldAbort = new AbortController();
  let world: WorldMeta | undefined;
  let client: VmapClient | undefined;
  let stream: WorldStream | undefined;
  /** 2D overview under the 3D terrain (null mode: not known yet whether the server serves `/overview`). */
  let overview: OverviewLayer | undefined;
  let overviewMode: boolean | null = null;
  let resourcesHash = '';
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
    if (stopped || err instanceof CancelledError || isAbort(err)) return;
    console.warn('YuiAtlas', err); message = '地图加载失败，请刷新重试'; splash.dismiss(); notices();
  };
  const hud = new Hud(camera, {
    world: id => select(id, false),
    spawn: () => { if (world) camera.flyTo(world.spawn, 140); },
    copy: () => copyLink(buildDeepLink(base, world?.id ?? '', ...(camera.mode === 'fly' ? camera.flyPos : camera.focus()))),
    defaultQuality,
    quality: (q, manual) => {
      if (manual) { guard.onManualQuality(performance.now()); clearContextFallback(contextStore); }
      applyQuality(q);
    },
  });
  /** Stream LOD/budget preset and the 2D texture budget of a quality chip (manual or automatic switch). */
  function applyQuality(q: Parameters<typeof streamPreset>[0]) {
    const preset = streamPreset(q);
    stream?.setOptions(preset);
    overview?.setBudget(preset.overviewBudgetBytes ?? 0);
  }
  // The graphics device gave up twice in a row in this tab: stay on the light preset until the player picks one.
  if (contextFallback(contextStore) && hud.quality !== 'fast') hud.setQuality('fast', false, false);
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
  // A socket snapshot notifies players and then the markers of every world: one HUD update per burst is enough.
  const syncLive = coalesced(() => { if (world && !stopped) hud.live(live.players, live.markers.get(world.id) ?? NO_MARKERS, world.id, overlay.listed()); });
  // Plugin marker sets (server, per world) and page-local client layers; see docs/http-api-v1.md §9.
  const layers = new LayerStore(api.base);
  const overlay = new ExtOverlay(layers, syncLive);
  // One request in flight per world; notifications during it cause exactly one follow-up fetch, so a
  // slow link under a steady stream of updates still applies results. A world switch supersedes it.
  // Transient failures (network, 5xx) retry with back-off until the world changes; 404 means no support.
  // The request carries the world's abort signal: a world switch (or the page stopping) cancels it at once.
  let setsSeq = 0, setsBusy: string | null = null, setsAgain = false, setsRetry = 0;
  let setsTimer: number | undefined;
  const loadMarkerSets = async (id: string) => {
    if (setsBusy === id) { setsAgain = true; return; }
    clearTimeout(setsTimer);
    const seq = ++setsSeq;
    setsBusy = id; setsAgain = false;
    let retry = false;
    const { signal } = worldAbort;
    try {
      const json = await api.markerSets(id, signal);
      if (seq === setsSeq && !stopped && !signal.aborted) { layers.setServer(id, json); setsRetry = 0; }
    } catch (err) {
      // Cancelled by a world switch or the page stopping: nothing to report or retry.
      // Older servers and static hosting have no such route: no extension layers.
      if (!signal.aborted && !(err instanceof HttpError && err.status === 404)) { console.warn('YuiAtlas', err); retry = true; }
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

  // What the opening view of the current client asked for ahead of its first frame (null: nothing pending).
  let prefetchPlan: FirstViewPlan | null = null;

  function switchWorld(id: string, initial: boolean) {
    clearPendingUpdate(); applying = null; firstView = true; prefetchPlan = null;
    worldAbort.abort(); worldAbort = new AbortController();
    guard.resetWindow(performance.now());
    stream?.dispose(); overview?.dispose(); client?.dispose(); stream = undefined; overview = undefined; client = undefined;
    overviewMode = null;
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
    // Reloaded after a lost graphics context: back to the exact view (mode, angles, distance), once.
    if (initial && restored?.world === world.id) camera.restore(restored);
    if (initial) restored = null;
    const current = client = new VmapClient(api.mapUrl(world.id), api.fetchFn, { dimension: DIMENSION_ID[world.dimension] ?? 0, tileCache });
    // As soon as the versions are known the centre coordinate lists and macro tiles are fetched, next to the palette
    // and the resource pack, instead of after the first frame: the first plan then finds them in the tile cache.
    // A view opening above the 2D-only height needs no 3D tiles ahead (the 2D overview draws it).
    current.setFirstView(() => client === current && heightOf() < OVERVIEW_ONLY_HEIGHT
      ? prefetchPlan = firstViewPlan(camera, streamPreset(hud.quality)) : null);
    stream = new WorldStream(current, pool, renderer, (err, retryingChunk) => {
      if (!retryingChunk) return report(err);
      console.warn('YuiAtlas', err); hud.toast('部分区块加载失败，正在重试');
    }, streamPreset(hud.quality));
    overview = new OverviewLayer(current, renderer, resourcesHash, { budgetBytes: streamPreset(hud.quality).overviewBudgetBytes });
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
    const observed = client, reconcile = observed?.metaReconciler();
    const load = <T>(run: () => Promise<T>) => initial ? patient(run) : run();
    if (initial) splash.setStage('connect');
    const meta = await load(() => api.meta(session.signal));
    if (stopped) return;
    resourcesHash = meta.resourcesHash;
    overview?.setResources(resourcesHash);
    // Start the snapshot handshake now. The animation loop (and thus meshing) starts after setResources.
    // Every meta refresh re-applies web.title, so a config reload (or clearing it) reaches open pages.
    hud.setTitle(meta.title ?? '');
    if (initial) {
      hud.setAvatarUrl(meta.avatarUrl ?? '');
      worlds = meta.worlds;
      select(restored && worlds.some(w => w.id === restored!.world) ? restored.world : link.world ?? '', true);
      splash.setStage('resources');
    }
    for (let attempt = 0; meta.resourcesHash !== hash; attempt++) {
      const baked = await load(() => api.baked(attempt ? '' : meta.resourcesHash, session.signal));
      if (stopped) return;
      const json = baked.json;
      const pack = json?.format === 'yuiatlas-baked-v1' && Object.values(json.textures).some(t => t.present) ? json : null;
      try {
        // A resource reload rebuilds every mesh: whatever was fetched ahead for the first view goes with it.
        if (!initial) { client?.cancelPrefetch(); prefetchPlan = null; }
        const tables = await load(() => renderer.loadResources(pack, session.signal));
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
  let focused = document.hasFocus();
  const onFocus = () => { focused = true; guard.resetWindow(performance.now()); };
  const onBlur = () => { focused = false; };
  const onVisibility = () => {
    if (document.hidden) canvas.dataset.drawFps = '0';
    else { focused = document.hasFocus(); guard.resetWindow(performance.now()); }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true; clearPendingUpdate(); clearTimeout(setsTimer); cancelAnimationFrame(frame); clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('blur', onBlur);
    // Every request still in flight (first-load retries, marker sets, atlas pages) ends here.
    worldAbort.abort(); session.abort();
    splash.dismiss();
    live.stop(); stream?.dispose(); overview?.dispose(); client?.dispose(); pool.dispose(); renderer.dispose();
  };
  // A lost context takes all GPU state with it: keep the exact view for the reload that follows its restoration.
  // A second loss within a minute means the device is not coping: no more automatic reloads (see contextRecovery).
  let reloadOnRestore = false;
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    const next = noteContextLoss(contextStore, Date.now(), world ? { world: world.id, ...camera.capture() } : null);
    stop();
    reloadOnRestore = next === 'reload';
    hud.notice('error', reloadOnRestore ? CONTEXT_LOST : CONTEXT_HALT);
    if (reloadOnRestore) window.setTimeout(() => { if (reloadOnRestore) hud.notice('error', CONTEXT_STUCK); }, CONTEXT_RESTORE_WAIT_MS);
  });
  canvas.addEventListener('webglcontextrestored', () => {
    if (!reloadOnRestore) return;
    reloadOnRestore = false;
    location.reload();
  });
  window.addEventListener('pagehide', e => { if (!e.persisted) stop(); });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onFocus);
  window.addEventListener('blur', onBlur);

  try { await refresh(true); } catch (err) { splash.dismiss(); if (stopped) return; stop(); throw err; }
  if (stopped) return;
  if (!world) splash.dismiss(); else splash.setStage('terrain');
  live.start();
  window.yuiAtlas = ext.bridge;
  ext.emit('ready');
  void loadExtensions(api.fetchFn, api.base, document);
  // Resource-pack replacements don't necessarily publish a new map frame.
  timer = window.setInterval(scheduleMeta, 30_000);
  let last = performance.now(), lastLink = 0, lastStats = 0, lastPose = '';
  const draws: number[] = [];
  let lastMotionDraw = -Infinity;
  // What the last drawn frame looked like, field by field: comparing numbers every frame allocates nothing
  // (a joined signature string was ~200 bytes of garbage per frame).
  const drawn = {
    x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, fov: NaN, w: -1, h: -1, dpr: -1, time: NaN, dimension: '',
    shadows: false, raining: false, quality: '', scale: NaN, visible: -1, overview: -1, alpha: NaN,
  };
  const eye: [number, number, number] = [0, 0, 0];
  /** 3D opacity of the current frame (1 without the 2D overview). */
  let alpha = 1;
  const hudStats = () => ({
    ...(alpha > 0 && stream ? stream.hudStats : { macro: 0, detail: 0 }),
    overview: overview?.active ? overview.shown.length : 0,
  });
  const tick = (now: number) => {
    if (stopped) return;
    const dtMs = Math.max(1, now - last);
    const dt = dtMs / 1000;
    last = now;
    if (document.hidden) {
      frame = requestAnimationFrame(tick);
      return;
    }
    hud.updateInput(dt);
    camera.update(now);
    // The 2D overview decides how much 3D is drawn: none above 3000 blocks (the stream pauses), a dithered blend
    // below, full 3D under 1500. Without `/overview` (404) everything stays as before: 3D only, 6000-block ceiling.
    const ov = overview && client?.sharded && overview.active ? overview : undefined;
    const mode = ov ? true : client?.state === 'ready' && overview && !overview.active ? false : overviewMode;
    if (mode !== overviewMode) {
      overviewMode = mode;
      camera.setOverview(mode !== false);
      stream?.setOptions({ macroMaxRadius: mode ? OVERVIEW_MACRO_RADIUS : MACRO_MAX_RADIUS });
    }
    alpha = ov ? terrainAlpha(heightOf()) : 1;
    // 2D only: nothing new is fetched for 3D, also not by a task finishing or by the opening-view prefetch.
    stream?.setPaused(alpha === 0);
    if (alpha === 0 && prefetchPlan) { client?.cancelPrefetch(); prefetchPlan = null; }
    if (alpha > 0) stream?.update(camera, now);
    ov?.update(viewOfCamera(camera, canvas.width, canvas.height, OVERVIEW_PLANE_Y[world?.dimension ?? 'overworld'] ?? 64), now);
    // Fetched ahead for a view the camera has left since: stop and drop it. Once the first view is on screen the
    // plan has done its job (anything still arriving just lands in the tile cache).
    if (prefetchPlan) {
      if (!firstView) prefetchPlan = null;
      else if (firstViewMoved(prefetchPlan, camera)) { client?.cancelPrefetch(); prefetchPlan = null; }
    }
    // Do not cancel the initial visible requests to chase publications on a busy server. An empty
    // view also settles: a queued delta may be the one that adds the very first shard here.
    // 2D only: settled once a tile is on screen, or a plan found nothing to show (not while tiles load or back off).
    const settled = ov && alpha === 0 ? ov.shown.length > 0 || (ov.planned && ov.wanted.length === 0)
      : stream && (stream.visible.size || ov?.shown.length || (!client?.loadingShardCoords && !stream.inFlight && !stream.macroInFlight));
    if (firstView && client?.state === 'ready' && stream && settled) {
      firstView = false;
      if (pendingUpdate) flushMapUpdate();
    }
    const env = world && live.worlds.get(world.id);
    const drawTime = hud.time ?? env?.time ?? 6000;
    const drawDim = world?.dimension ?? 'overworld';
    const drawRain = env?.raining ?? false;
    camera.eye(eye);
    const cw = canvas.clientWidth, ch = canvas.clientHeight, shown = stream?.visible.size ?? 0, tiles = ov?.version ?? -1;
    const d = drawn;
    const motion = d.w >= 0 && (eye[0] !== d.x || eye[1] !== d.y || eye[2] !== d.z || camera.yaw !== d.yaw ||
      camera.pitch !== d.pitch || camera.fov !== d.fov);
    resolution.update(now, motion && focused, alpha);
    const restoring = settings.moving === true && !resolution.moving;
    const resized = cw !== d.w || ch !== d.h || window.devicePixelRatio !== d.dpr;
    const changed = resized || drawTime !== d.time || drawDim !== d.dimension ||
      hud.shadows !== d.shadows || drawRain !== d.raining || hud.quality !== d.quality || guard.renderScale !== d.scale ||
      shown !== d.visible || tiles !== d.overview || alpha !== d.alpha;
    const loading = changed || renderer.needsDraw || (focused && Boolean((alpha > 0 && stream && (stream.inFlight || stream.macroInFlight)) || ov?.inFlight));
    // Wake exactly once at the end of the resize debounce, even on a static, untextured map.
    const drew = idle.shouldDraw(now, motion || restoring || resized, loading, renderer.animated && alpha > 0, focused, hud.powerSave);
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
          hud.setQuality(action.quality, false, false);
          applyQuality(action.quality);
          if (action.toast) hud.toast(action.toast);
        }
      } else lastMotionDraw = -Infinity;
      settings.time = drawTime; settings.dimension = drawDim; settings.shadows = hud.shadows; settings.raining = drawRain;
      d.quality = settings.quality = hud.quality;
      d.scale = guard.renderScale;
      settings.moving = resolution.moving;
      settings.renderScale = resolution.scale(guard.renderScale);
      settings.overview = ov ? { keys: ov.shown, y: OVERVIEW_PLANE_Y[drawDim] ?? 64 } : undefined;
      settings.terrainAlpha = alpha;
      renderer.draw(camera, settings, stream?.visible ?? empty);
      draws.push(now);
      if (splash.active && (shown > 0 || (ov?.shown.length ?? 0) > 0 || !firstView)) splash.reveal();
    }
    while (draws.length && draws[0]! <= now - 1000) draws.shift();
    const fps = draws.length;
    if (canvas.dataset.drawFps !== String(fps)) canvas.dataset.drawFps = String(fps);
    if (now - lastStats > 500) {
      // Diagnostics for headless checks and bug reports (draw calls, triangles, shadow cache misses).
      lastStats = now;
      const s = renderer.stats;
      canvas.dataset.drawCalls = String(s.drawCalls); canvas.dataset.triangles = String(s.triangles);
      canvas.dataset.shadowPasses = String(s.shadowPasses); canvas.dataset.chunks = String(s.chunks);
      canvas.dataset.macroChunks = String(s.macroChunks);
      canvas.dataset.overviewTiles = String(s.overviewTiles);
      if (client) canvas.dataset.overviewRequests = String(client.stats.overview);
    }
    if (drew || overlay.needsUpdate) overlay.update(camera, renderer.clip, renderer.project, drew && (motion || resized));
    if (idle.shouldUpdateHud(now, drew, hud.needsUpdate)) hud.update(fps, hudStats, renderer.project);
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
  const splash = document.querySelector<HTMLElement>('#splash');
  if (splash) splash.hidden = true;
  const notice = document.querySelector<HTMLElement>('#notice')!;
  notice.hidden = false; notice.textContent = `无法打开地图：${err instanceof Error ? err.message : String(err)}`;
});
