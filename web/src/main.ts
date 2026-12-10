import { Api, HttpError, type ShardMeta, type WorldMeta } from './net/api';
import { mergeUpdate, planUpdate, type PendingUpdate } from './net/pendingUpdate';
import { LiveSocket } from './net/liveSocket';
import { CancelledError, VmapClient } from './net/vmapClient';
import { Camera, START_DISTANCE } from './render/camera';
import { createRenderer } from './render/renderer';
import { WorldStream } from './stream/worldStream';
import { MeshWorkerPool } from './worker/pool';
import { buildDeepLink, pageBase, parseDeepLink } from './ui/deeplink';
import { Hud } from './ui/hud';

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
  const pool = new MeshWorkerPool(() => new Worker(new URL('./worker/meshWorker.ts', import.meta.url), { type: 'module' }));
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
  const syncLive = () => { if (world) hud.live(live.players, live.markers.get(world.id) ?? [], world.id); };
  const live = new LiveSocket(api.liveUrl(), {
    status: s => hud.status(s), players: syncLive, markers: syncLive,
    snapshot: missed => {
      syncLive();
      if (missed) client?.open('reset').catch(report);
      void scheduleMeta();
    },
    mapUpdated: (id, etag, _generation, coords, shards, paletteEtag) => queueMapUpdate(id, etag, coords, shards, paletteEtag),
  });

  function select(id: string, initial: boolean) {
    clearPendingUpdate(); applying = null; firstView = true;
    stream?.dispose(); client?.dispose(); stream = undefined; client = undefined;
    world = worlds.find(w => w.id === id) ?? worlds[0];
    hud.worlds(worlds, world?.id ?? '');
    if (!world) { message = EMPTY; notices(); return; }
    message = ''; syncLive(); notices();
    const useLink = initial && (!link.world || link.world === world.id);
    const [x, y, z] = world.spawn;
    const linked = useLink && (link.x !== null || link.z !== null);
    // Open high above the spawn (a dozen macro tiles fill the view at once); deep links open closer.
    const linkedY = link.y !== null ? Math.max(-128, Math.min(link.y, 700)) : y;
    camera.jumpTo(useLink ? [link.x ?? x, linkedY, link.z ?? z] : world.spawn, linked ? 160 : START_DISTANCE);
    const current = client = new VmapClient(api.mapUrl(world.id), api.fetchFn, { dimension: DIMENSION_ID[world.dimension] ?? 0 });
    stream = new WorldStream(current, pool, renderer, (err, retryingChunk) => {
      if (!retryingChunk) return report(err);
      console.warn('YuiAtlas', err); hud.toast('部分区块加载失败，正在重试');
    });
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
  const stop = () => {
    if (stopped) return;
    stopped = true; clearPendingUpdate(); cancelAnimationFrame(frame); clearInterval(timer); live.stop();
    stream?.dispose(); client?.dispose(); pool.dispose(); renderer.dispose();
  };
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); stop(); hud.notice('error', '图形设备连接中断，正在恢复'); });
  canvas.addEventListener('webglcontextrestored', () => location.reload(), { once: true });
  window.addEventListener('pagehide', e => { if (!e.persisted) stop(); });

  try { await refresh(true); } catch (err) { stop(); throw err; }
  if (stopped) return;
  live.start();
  // Resource-pack replacements don't necessarily publish a new map frame.
  timer = window.setInterval(scheduleMeta, 30_000);
  let last = performance.now(), fps = 60, lastLink = 0, lastStats = 0;
  const empty = new Set<string>();
  const hudStats = () => stream?.hudStats ?? { macro: 0, detail: 0 };
  const tick = (now: number) => {
    if (stopped) return;
    const dt = Math.max(0.001, (now - last) / 1000); last = now;
    fps += (1 / dt - fps) * 0.06;
    camera.update(now); stream?.update(camera, now);
    // Do not cancel the initial visible requests to chase publications on a busy server. An empty
    // view also settles: a queued delta may be the one that adds the very first shard here.
    if (firstView && client?.state === 'ready' && stream &&
        (stream.visible.size || (!client.loadingShardCoords && !stream.inFlight && !stream.macroInFlight))) {
      firstView = false;
      if (pendingUpdate) flushMapUpdate();
    }
    const env = world && live.worlds.get(world.id);
    renderer.draw(camera, { time: hud.time ?? env?.time ?? 6000, dimension: world?.dimension ?? 'overworld', shadows: hud.shadows, raining: env?.raining ?? false, quality: hud.quality }, stream?.visible ?? empty);
    if (now - lastStats > 500) {
      // Diagnostics for headless checks and bug reports (draw calls, triangles, shadow cache misses).
      lastStats = now;
      const s = renderer.stats;
      canvas.dataset.drawCalls = String(s.drawCalls); canvas.dataset.triangles = String(s.triangles);
      canvas.dataset.shadowPasses = String(s.shadowPasses); canvas.dataset.chunks = String(s.chunks);
      canvas.dataset.macroChunks = String(s.macroChunks);
    }
    hud.update(dt, fps, hudStats, renderer.project);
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
