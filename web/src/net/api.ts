/** Wire types of docs/http-api-v1.md and small JSON helpers. */

import type { BakedJson } from '../resources/baked';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface WorldMeta {
  id: string;
  displayName: string;
  dimension: 'overworld' | 'nether' | 'end';
  spawn: [number, number, number];
  etag: string;
  generation: number;
  superChunkCount: number;
  fileSize: number;
  updatedAt: number;
}

/** Optional page modules, always complete after `resolveFeatures` (docs §4.1). */
export interface WebFeatures {
  globalSearch: boolean;
  themeToggle: boolean;
  localeToggle: boolean;
  altitude: boolean;
  stats: boolean;
  coordsCopy: boolean;
  players: boolean;
  markers: boolean;
  healthMonitor: boolean;
  healthShowRegions: boolean;
  /** Structure and biome search; the server sends this only while it is switched on. */
  explorer: boolean;
}

export interface Meta {
  version: string;
  serverName: string;
  /** Configured page title (`web.title`); empty or missing means the localized default. */
  title?: string;
  avatarUrl?: string;
  /** `auto` | `zh-CN` | `en`. This and the fields below are missing on older servers. */
  locale?: string;
  /** `light` | `dark` | `system`. */
  theme?: string;
  logoUrl?: string;
  accentColor?: string;
  healthEnabled?: boolean;
  features?: Partial<WebFeatures>;
  resourcesHash: string;
  onlinePlayers: number;
  timeMs: number;
  worlds: WorldMeta[];
}

export interface Player {
  uuid: string;
  name: string;
  world: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export interface Marker {
  id: string;
  label: string;
  x: number;
  y: number;
  z: number;
}

export interface WorldState {
  time: number;
  raining: boolean;
  thundering: boolean;
}

/** One shard of a sharded map: shard coordinates, its own ETag and superchunk count. */
export interface ShardMeta {
  x: number;
  z: number;
  etag: string;
  count: number;
}

export type LiveMessage =
  | { type: 'snapshot'; version: string; players: Player[]; worlds: Record<string, WorldState>; markers: Record<string, Marker[]>; health?: unknown }
  | { type: 'players'; players: Player[] }
  | ({ type: 'world_state'; world: string } & WorldState)
  | { type: 'map_updated'; world: string; etag: string; generation: number; superChunks: [number, number][]; shards?: ShardMeta[]; paletteEtag?: string }
  | { type: 'markers_updated'; world: string; markers: Marker[] }
  | { type: 'marker_sets_updated'; world: string }
  | { type: 'server_health'; health: unknown };

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Resolves an API path against the page base (works behind sub-path reverse proxies). */
export function apiUrl(base: string, path: string): string {
  return new URL(path.replace(/^\//, ''), base).toString();
}

/** Path-segment encoding for world ids (docs §1). */
function worldPath(world: string): string {
  return encodeURIComponent(world);
}

async function getJson<T>(fetchFn: FetchFn, url: string, init?: RequestInit): Promise<T> {
  const r = await fetchFn(url, { cache: 'no-cache', ...init });
  if (!r.ok) throw new HttpError(r.status, `${r.status} ${url}`);
  return (await r.json()) as T;
}

export class Api {
  constructor(readonly base: string, readonly fetchFn: FetchFn) {}

  /** Every request takes an optional `signal` (page session or current world): aborting rejects with `AbortError`. */
  meta(signal?: AbortSignal): Promise<Meta> {
    return getJson<Meta>(this.fetchFn, apiUrl(this.base, 'api/v1/meta'), { cache: 'default', signal });
  }

  markers(world: string): Promise<Marker[]> {
    return getJson<Marker[]>(this.fetchFn, apiUrl(this.base, `api/v1/worlds/${worldPath(world)}/markers`));
  }

  /** Extension marker sets (raw JSON; validated by `ext/markerSets`). 404 for unknown worlds and older servers. */
  markerSets(world: string, signal?: AbortSignal): Promise<unknown> {
    return getJson<unknown>(this.fetchFn, apiUrl(this.base, `api/v1/worlds/${worldPath(world)}/marker-sets`), { signal });
  }

  players(): Promise<Player[]> {
    return getJson<Player[]>(this.fetchFn, apiUrl(this.base, 'api/v1/players'));
  }

  /** Raw server health report (validated by `ui/health`). 404 while monitoring is off. */
  health(signal?: AbortSignal): Promise<unknown> {
    return getJson<unknown>(this.fetchFn, apiUrl(this.base, 'api/v1/health'), { cache: 'no-store', signal });
  }

  /** Structures and biomes found in a world (raw; validated by `explorer/data`). 404 while the search is off or has no index. */
  explorerCatalog(world: string, signal?: AbortSignal): Promise<unknown> {
    return getJson<unknown>(this.fetchFn, apiUrl(this.base, `api/v1/worlds/${worldPath(world)}/explorer`), { signal });
  }

  /** The `limit` positions of one structure or biome nearest to the block (x, z). */
  explorerPositions(world: string, kind: 'structures' | 'biomes', id: string, at: { x: number; z: number; limit: number }, signal?: AbortSignal): Promise<unknown> {
    const query = `id=${encodeURIComponent(id)}&x=${at.x}&z=${at.z}&limit=${at.limit}`;
    return getJson<unknown>(this.fetchFn, apiUrl(this.base, `api/v1/worlds/${worldPath(world)}/explorer/${kind}?${query}`), { signal });
  }

  /** The query is a cache hint; only the response ETag identifies the returned body. */
  async baked(hash: string, signal?: AbortSignal): Promise<{ hash: string; json: BakedJson }> {
    const url = apiUrl(this.base, `api/v1/resources/baked.json${hash ? `?v=${encodeURIComponent(hash)}` : ''}`);
    const r = await this.fetchFn(url, { cache: hash ? 'default' : 'no-cache', signal });
    if (!r.ok) throw new HttpError(r.status, `${r.status} baked.json`);
    const tag = r.headers.get('ETag');
    if (!tag || !/^"[^"\r\n]+"$/.test(tag)) throw new HttpError(r.status, 'missing baked resource ETag');
    const served = tag.slice(1, -1), json = await r.json() as BakedJson;
    json.atlases?.forEach((page, i) => { page.url = apiUrl(this.base, `api/v1/resources/atlas/${i}.png?v=${encodeURIComponent(served)}`); });
    return { hash: served, json };
  }

  mapUrl(world: string): string {
    return apiUrl(this.base, `api/v1/worlds/${worldPath(world)}/map.vmap`);
  }

  liveUrl(): string {
    const u = new URL('ws/v1/live', this.base);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return u.toString();
  }
}
