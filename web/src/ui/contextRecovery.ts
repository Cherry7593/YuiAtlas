/**
 * Coming back from a lost WebGL context without losing the view and without a reload loop.
 *
 * A lost context takes every GPU resource with it, so the page reloads once the browser restores it. Two things
 * went wrong with doing only that: the reload reopened at the coarse deep-link position (no yaw, pitch, distance
 * or view mode), and a device that keeps losing the context (out of GPU memory, a crashing driver) reloaded
 * forever.
 *
 * - At the loss the complete camera pose and the world go to `sessionStorage`; the reloaded page takes them back
 *   (once) and opens exactly there.
 * - The time of the loss is kept too. A second loss within `CONTEXT_LOSS_WINDOW_MS` of the previous one is treated
 *   as the device not coping: the page asks for the `fast` preset from then on (this tab only, until the player
 *   picks a preset by hand) and does not reload by itself again — it shows a plain notice and waits for the
 *   player to refresh.
 *
 * Everything degrades to the old behaviour when `sessionStorage` is unavailable (private mode, blocked storage).
 */
import type { CameraPose } from '../render/camera';

/** A second context loss this soon after the previous one stops the automatic reloads. */
export const CONTEXT_LOSS_WINDOW_MS = 60_000;
/** A stored pose older than this is ignored (the player reloaded much later, for another reason). */
export const POSE_MAX_AGE_MS = 10 * 60_000;
export const POSE_KEY = 'yuiatlas.ctx.pose';
export const LOSS_KEY = 'yuiatlas.ctx.lost';
export const FALLBACK_KEY = 'yuiatlas.ctx.fast';

export type KeyValue = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** The camera pose plus the world it belongs to and when it was stored (epoch ms). */
export interface SavedPose extends CameraPose { world: string; at: number }

/** `sessionStorage`, or null where it is unavailable. */
export function sessionStore(): KeyValue | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage ?? null : null;
  } catch {
    return null;
  }
}

const read = (store: KeyValue | null, key: string): string | null => {
  try { return store?.getItem(key) ?? null; } catch { return null; }
};
const write = (store: KeyValue | null, key: string, value: string | null): void => {
  try {
    if (value === null) store?.removeItem(key); else store?.setItem(key, value);
  } catch { /* full or blocked storage: this visit goes without */ }
};

const vec = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parsePose(text: string | null): SavedPose | null {
  if (!text) return null;
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (v === null || typeof v !== 'object') return null;
  const p = v as Record<string, unknown>;
  if (typeof p.world !== 'string' || !p.world || (p.mode !== 'orbit' && p.mode !== 'top' && p.mode !== 'fly') || !vec(p.target) || !vec(p.flyPos) ||
      !num(p.distance) || !num(p.yaw) || !num(p.pitch) || !num(p.fov) || !num(p.at)) return null;
  return { world: p.world, mode: p.mode, target: p.target, flyPos: p.flyPos, distance: p.distance, yaw: p.yaw, pitch: p.pitch, fov: p.fov, at: p.at };
}

/**
 * Call when the context is lost (`now`: epoch ms; `pose`: the current view, null when no world is open).
 * Stores the pose and the time, and says what to do when the context comes back: `'reload'` (first loss in a
 * while), or `'halt'` (it happened again within the window: `fast` is requested for the next load and the page must
 * not reload by itself).
 */
export function noteContextLoss(store: KeyValue | null, now: number, pose: (CameraPose & { world: string }) | null): 'reload' | 'halt' {
  if (pose) write(store, POSE_KEY, JSON.stringify({ ...pose, at: now }));
  const last = Number(read(store, LOSS_KEY));
  write(store, LOSS_KEY, String(now));
  const again = Number.isFinite(last) && last > 0 && now - last >= 0 && now - last < CONTEXT_LOSS_WINDOW_MS;
  if (!again) return 'reload';
  write(store, FALLBACK_KEY, '1');
  return 'halt';
}

/** The pose stored by the last context loss, removed from the store; null when there is none, or it is stale. */
export function takeSavedPose(store: KeyValue | null, now: number): SavedPose | null {
  const pose = parsePose(read(store, POSE_KEY));
  write(store, POSE_KEY, null);
  return pose && now - pose.at >= 0 && now - pose.at <= POSE_MAX_AGE_MS ? pose : null;
}

/** True after repeated context losses in this tab: open in `fast` whatever the saved preference says. */
export function contextFallback(store: KeyValue | null): boolean {
  return read(store, FALLBACK_KEY) === '1';
}

/** The player picked a preset by hand: their choice counts again. */
export function clearContextFallback(store: KeyValue | null): void {
  write(store, FALLBACK_KEY, null);
}
