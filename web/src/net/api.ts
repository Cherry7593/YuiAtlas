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

export interface Meta {
  version: string;
  serverName: string;
  /** Configured page title (`web.title`); empty or missing means the default `YuiAtlas 3D 地图`. */
  title?: string;
  avatarUrl?: string;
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
  | { type: 'snapshot'; version: string; players: Player[]; worlds: Record<string, WorldState>; markers: Record<string, Marker[]> }
  | { type: 'players'; players: Player[] }
  | ({ type: 'world_state'; world: string } & WorldState)
  | { type: 'map_updated'; world: string; etag: string; generation: number; superChunks: [number, number][]; shards?: ShardMeta[]; paletteEtag?: string }
  | { type: 'markers_updated'; world: string; markers: Marker[] }
  | { type: 'marker_sets_updated'; world: string };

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
export function worldPath(world: string): string {
  return encodeURIComponent(world);
}

export async function getJson<T>(fetchFn: FetchFn, url: string, init?: RequestInit): Promise<T> {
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
