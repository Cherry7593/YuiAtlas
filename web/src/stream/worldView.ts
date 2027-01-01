import type { MapUpdates } from '../net/mapUpdates';
import type { VmapClient } from '../net/vmapClient';
import type { Camera } from '../render/camera';
import type { Vec3 } from '../render/math';
import { OVERVIEW_ONLY_HEIGHT, OVERVIEW_PLANE_Y, terrainAlpha, type OverviewLayer } from './overviewLayer';
import { DIORAMA_MACRO_RADIUS, MACRO_MAX_RADIUS, OVERVIEW_MACRO_RADIUS, OVERVIEW_MAX_MACRO_LOD, type WorldStreamOptions } from './streamOptions';
import { firstViewMoved, firstViewPlan, type FirstViewPlan } from './streamPlanner';
import type { WorldStream } from './worldStream';

const overviewOptions = { macroMaxRadius: OVERVIEW_MACRO_RADIUS, maxMacroLod: OVERVIEW_MAX_MACRO_LOD };
/** No horizon hides the flat 2D map in a parallel view: 3D fills its whole footprint, coarser where LOD1 ends. */
const dioramaOptions = { macroMaxRadius: DIORAMA_MACRO_RADIUS, maxMacroLod: undefined };
const legacyOptions = { macroMaxRadius: MACRO_MAX_RADIUS, maxMacroLod: undefined };

/** Coordinates the opening prefetch, 2D ground plane and 3D stream for one client lifetime. */
export class WorldView {
  private mode: boolean | null = null;
  private limits: WorldStreamOptions = legacyOptions;
  private prefetch: FirstViewPlan | null = null;
  private readonly eye: Vec3 = [0, 0, 0];
  firstView = true;
  alpha = 1;

  constructor(
    readonly client: VmapClient,
    readonly stream: WorldStream,
    readonly overview: OverviewLayer,
    readonly updates: MapUpdates,
    private readonly camera: Camera,
    preset: () => WorldStreamOptions,
  ) {
    client.setFirstView(opening => {
      // A failed/superseded handshake must also retire images installed before the palette arrived.
      opening?.addEventListener('abort', () => overview.reset(), { once: true });
      return this.height() < OVERVIEW_ONLY_HEIGHT
        ? this.prefetch = firstViewPlan(camera, { ...preset(), ...this.overviewLimits() }) : null;
    });
  }

  private overviewLimits(): WorldStreamOptions {
    return this.camera.mode === 'diorama' ? dioramaOptions : overviewOptions;
  }

  private height(): number {
    const y = this.camera.eye(this.eye)[1];
    return Math.max(0, y - this.camera.referenceY(y));
  }

  cancelPrefetch(): void {
    this.client.cancelPrefetch();
    this.prefetch = null;
  }

  update(now: number, width: number, height: number, dimension: string, resourcesReady = true): OverviewLayer | undefined {
    const { camera, client, stream, overview } = this;
    const ov = overview.active ? overview : undefined;
    // Unknown while opening; a legacy world or a 404 restores the 6000-block ceiling.
    const mode = ov ? true : client.state === 'ready' ? false : this.mode;
    if (mode !== this.mode) {
      this.mode = mode;
      camera.setOverview(mode !== false);
    }
    const limits = mode ? this.overviewLimits() : legacyOptions;
    if (limits !== this.limits) stream.setOptions(this.limits = limits);
    this.alpha = ov ? terrainAlpha(this.height()) : 1;
    stream.uploads.beginFrame(now);
    ov?.updateCamera(camera, width, height, OVERVIEW_PLANE_Y[dimension] ?? 64, now);
    if (this.prefetch && firstViewMoved(this.prefetch, camera)) this.cancelPrefetch();
    stream.setPaused(this.alpha === 0);
    if (this.alpha === 0 && this.prefetch) this.cancelPrefetch();
    // An empty mesh queue is not a settled view while the first atlas is still loading.
    if (!resourcesReady) return ov;
    if (this.alpha > 0) stream.update(camera, now, width / Math.max(1, height));

    // An empty view settles too: a queued publication may add its very first shard.
    if (this.firstView && client.state === 'ready') {
      const settled = ov && this.alpha === 0 ? ov.openingSettled
        : stream.visible.size || ov?.shown.length || (!client.loadingShardCoords && !stream.inFlight && !stream.macroInFlight);
      if (settled) {
        this.firstView = false;
        this.prefetch = null; // already in flight: let the result warm the cache
        this.updates.settle();
      }
    }
    return ov;
  }

  dispose(): void {
    this.updates.dispose();
    this.stream.dispose();
    this.overview.dispose();
    this.client.dispose();
  }
}
