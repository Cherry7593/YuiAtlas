/**
 * Deep links (docs/http-api-v1.md §7): `?world=<form-encoded id>&x=&y=&z=` with floored integers.
 * The legacy hash form `#world=…&x=…` is still accepted when the query carries no world.
 */

interface DeepLink {
  world: string | null;
  x: number | null;
  y: number | null;
  z: number | null;
}

// VMAP v1: horizontal superchunk indices are i32 (64 blocks); vertical sections are i16 (16 blocks).
const XZ_LIMIT = 2 ** 31 * 64, Y_LIMIT = 2 ** 15 * 16;

function coord(v: string | null, limit: number): number | null {
  if (v === null || v.trim() === '') return null;
  const n = Number(v);
  return n >= -limit && n < limit ? Math.floor(n) : null;
}

function fromParams(p: URLSearchParams): DeepLink {
  const world = p.get('world');
  return { world: world && world.length > 0 ? world : null, x: coord(p.get('x'), XZ_LIMIT), y: coord(p.get('y'), Y_LIMIT), z: coord(p.get('z'), XZ_LIMIT) };
}

export function parseDeepLink(search: string, hash = ''): DeepLink {
  const q = fromParams(new URLSearchParams(search.startsWith('?') ? search.slice(1) : search));
  if (q.world !== null || q.x !== null || q.z !== null) return q;
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!h) return q;
  return fromParams(new URLSearchParams(h));
}

/** Builds `{base}?world=…&x=…&y=…&z=…` (base = origin + path, no query/hash). */
export function buildDeepLink(base: string, world: string, x: number, y: number, z: number): string {
  const p = new URLSearchParams();
  p.set('world', world);
  p.set('x', String(Math.floor(x)));
  p.set('y', String(Math.floor(y)));
  p.set('z', String(Math.floor(z)));
  return `${base}?${p.toString()}`;
}

/** Adds viewer overrides (`lang`, `theme`) that came with the page URL, so rewriting the address bar keeps them. */
export function withOverrides(url: string, overrides: readonly { param: string; override: string | null }[]): string {
  return url + overrides.map(o => o.override === null ? '' : `&${o.param}=${encodeURIComponent(o.override)}`).join('');
}

/** Page base for links: current URL without query or hash. */
export function pageBase(loc: { origin: string; pathname: string }): string {
  return `${loc.origin}${loc.pathname}`;
}
