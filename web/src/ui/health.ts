/** Server health report (docs/http-api-v1.md §4.6): validation, load levels and the region map layer. No DOM here. */
import type { MarkerSetSpec } from '../ext/markerSets';
import { t } from './i18n';

export interface RegionHealth {
  world: string; worldName: string;
  centerX: number; centerZ: number; minX: number; maxX: number; minZ: number; maxZ: number;
  tps: number; mspt: number; utilisation: number; chunks: number; players: number; entities: number;
}
export interface ServerHealth {
  folia: boolean; regionCount: number; overallPercent: number;
  globalTps: number; globalMspt: number;
  minTps: number; medianTps: number; medianMspt: number; maxMspt: number;
  /** 0 until the server has taken its first sample: every other figure is a placeholder then. */
  sampledAtMs: number;
  regions: RegionHealth[];
}

export type HealthLevel = 'ok' | 'warn' | 'err';
export const LEVEL_COLOR: Readonly<Record<HealthLevel, string>> = { ok: '#10b981', warn: '#f59e0b', err: '#ef4444' };
/** Client layer id of the region outlines. */
export const HEALTH_LAYER = 'yuiatlas-health';
export const MAX_REGION_ROWS = 24;
/** Height the camera flies to when a region is picked. */
export const REGION_Y = 96;

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const count = (v: unknown) => finite(v) && v > 0 ? v : 0;

function parseRegion(v: unknown): RegionHealth | null {
  if (!record(v) || typeof v.world !== 'string' || !v.world) return null;
  const { centerX, centerZ, minX, maxX, minZ, maxZ } = v;
  if (!finite(centerX) || !finite(centerZ) || !finite(minX) || !finite(maxX) || !finite(minZ) || !finite(maxZ) || maxX < minX || maxZ < minZ) return null;
  return {
    world: v.world, worldName: typeof v.worldName === 'string' && v.worldName ? v.worldName : v.world,
    centerX, centerZ, minX, maxX, minZ, maxZ,
    tps: count(v.tps), mspt: count(v.mspt), utilisation: count(v.utilisation),
    chunks: count(v.chunks), players: count(v.players), entities: count(v.entities),
  };
}

/** A validated report, or null when it is not one; single malformed regions are dropped. */
export function parseHealth(v: unknown): ServerHealth | null {
  if (!record(v) || typeof v.folia !== 'boolean' || !finite(v.sampledAtMs) || !finite(v.globalTps) || !finite(v.globalMspt)) return null;
  return {
    folia: v.folia, regionCount: count(v.regionCount), overallPercent: count(v.overallPercent),
    globalTps: count(v.globalTps), globalMspt: count(v.globalMspt),
    minTps: count(v.minTps), medianTps: count(v.medianTps), medianMspt: count(v.medianMspt), maxMspt: count(v.maxMspt),
    sampledAtMs: count(v.sampledAtMs),
    regions: v.folia && Array.isArray(v.regions) ? v.regions.map(parseRegion).filter(r => r !== null) : [],
  };
}

export const tpsLevel = (tps: number): HealthLevel => tps >= 19 ? 'ok' : tps >= 15 ? 'warn' : 'err';
export const msptLevel = (mspt: number): HealthLevel => mspt <= 25 ? 'ok' : mspt <= 50 ? 'warn' : 'err';

/** Combined level: `ok` needs both figures, `err` means neither is acceptable any more. */
export function healthLevel(tps: number, mspt: number): HealthLevel {
  const a = tpsLevel(tps), b = msptLevel(mspt);
  return a === 'ok' && b === 'ok' ? 'ok' : a !== 'err' || b !== 'err' ? 'warn' : 'err';
}

/** Headline figures: slowest region and median tick time on Folia, the global tick elsewhere. Null while waiting. */
export function headline(h: ServerHealth | null): { tps: number; mspt: number; level: HealthLevel } | null {
  if (!h || !h.sampledAtMs) return null;
  const tps = h.folia ? h.minTps : h.globalTps, mspt = h.folia ? h.medianMspt : h.globalMspt;
  return { tps, mspt, level: healthLevel(tps, mspt) };
}

/** Regions for the list: the current world first, then by thread load. */
export function regionRows(h: ServerHealth, world: string | null): RegionHealth[] {
  return [...h.regions].sort((a, b) => Number(b.world === world) - Number(a.world === world) || b.utilisation - a.utilisation).slice(0, MAX_REGION_ROWS);
}

export const percent = (v: number) => `${v.toFixed(1)}%`;

/** Outlines of the regions of `world` as a client layer. Not listed as places and without its own layer toggle. */
export function regionLayer(h: ServerHealth, world: string, showPlayers: boolean): MarkerSetSpec {
  // Bounds may overlap: the smallest is drawn last, so a click finds it first.
  const area = (r: RegionHealth) => (r.maxX - r.minX + 1) * (r.maxZ - r.minZ + 1);
  const markers = h.regions.filter(r => r.world === world).sort((a, b) => area(b) - area(a)).map(r => {
    const color = LEVEL_COLOR[healthLevel(r.tps, r.mspt)];
    const counts = [showPlayers ? `${t('healthPlayers')} ${r.players}` : '', `${t('healthChunks')} ${r.chunks}`, `${t('healthEntities')} ${r.entities}`];
    return {
      type: 'shape', id: `r:${r.centerX}:${r.centerZ}`, label: t('healthRegionsLayer'), listed: false,
      detail: [
        `TPS ${r.tps.toFixed(1)} · MSPT ${r.mspt.toFixed(1)}`,
        `${t('healthThreads')} ${percent(r.utilisation * 100)}`,
        counts.filter(Boolean).join(' · '),
        `X ${r.minX} ~ ${r.maxX} · Z ${r.minZ} ~ ${r.maxZ}`,
      ].join('\n'),
      // Bounds are inclusive block coordinates: the outline runs along the outer block faces.
      polygon: [[r.minX, r.minZ], [r.maxX + 1, r.minZ], [r.maxX + 1, r.maxZ + 1], [r.minX, r.maxZ + 1]],
      minY: REGION_Y, lineColor: color, fillColor: color, fillAlpha: 0.2, lineWidth: 2,
    };
  });
  return { label: t('healthRegionsLayer'), toggleable: false, sorting: -100, world, markers };
}
