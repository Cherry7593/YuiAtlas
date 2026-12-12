/**
 * B4: a lost WebGL context reloads into the exact view it interrupted, and a device that keeps losing it falls
 * back to the light preset and stops reloading by itself.
 */
import { describe, expect, it } from 'vitest';
import { Camera, MAX_DISTANCE, PITCH_MAX, type CameraPose } from '../src/render/camera';
import {
  CONTEXT_LOSS_WINDOW_MS, FALLBACK_KEY, LOSS_KEY, POSE_KEY, POSE_MAX_AGE_MS, clearContextFallback, contextFallback, noteContextLoss,
  takeSavedPose, type KeyValue,
} from '../src/ui/contextRecovery';

/** `sessionStorage` double; survives "reloads" as long as the test keeps the object. */
function store(): KeyValue & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, String(v)); }, removeItem: k => { data.delete(k); } };
}
const T0 = 1_750_000_000_000;

function flying(): Camera {
  const c = new Camera();
  c.jumpTo([1234.5, 71, -987.25], 180);
  c.setMode('fly');
  c.update(0);
  c.rotate(140, -60);
  c.move(12, 3, 4);
  return c;
}

describe('camera pose', () => {
  it('captures and restores the complete view in every mode', () => {
    const orbit = new Camera();
    orbit.jumpTo([100.25, 64, -300.5], 333);
    orbit.yaw = 2.5; orbit.pitch = -0.4; orbit.settle();
    const top = new Camera();
    top.jumpTo([5, 70, 6], 400);
    top.setMode('top');
    for (let t = 0; t <= 2000; t += 16) top.update(t);
    for (const source of [orbit, top, flying()]) {
      const pose = source.capture();
      const back = new Camera();
      expect(back.restore(JSON.parse(JSON.stringify(pose)) as CameraPose)).toBe(true);
      expect(back.mode).toBe(source.mode);
      expect(back.eye()).toEqual(source.eye());
      expect(back.focus()).toEqual(source.focus());
      expect([back.yaw, back.pitch, back.distance, back.fov]).toEqual([source.yaw, source.pitch, source.distance, source.fov]);
      // Exactly still: no animation or inertia pulls the restored view anywhere.
      expect(back.animating).toBe(false);
      expect(back.moving).toBe(false);
      back.update(1000); back.update(1016);
      expect(back.eye()).toEqual(source.eye());
      // The pitch the player had is kept when they zoom next.
      expect(back.pitchFollowsZoom).toBe(false);
    }
  });

  it('a capture is a copy, and a broken pose changes nothing', () => {
    const c = new Camera();
    c.jumpTo([1, 2, 3], 50);
    const pose = c.capture();
    c.jumpTo([9, 9, 9], 70);
    expect(pose.target).toEqual([1, 2, 3]);
    const before = c.capture();
    for (const bad of [{ ...pose, yaw: NaN }, { ...pose, target: [1, 2] }, { ...pose, mode: 'spin' }, { ...pose, flyPos: [0, Infinity, 0] }])
      expect(c.restore(bad as unknown as CameraPose)).toBe(false);
    expect(c.capture()).toEqual(before);
    // Out-of-range values are clamped, not trusted.
    expect(c.restore({ ...pose, distance: 1e9, pitch: 5 })).toBe(true);
    expect([c.distance, c.pitch]).toEqual([MAX_DISTANCE, PITCH_MAX]);
  });
});

describe('context loss bookkeeping', () => {
  it('the first loss stores the pose and asks for a reload; the reloaded page takes the pose once', () => {
    const s = store(), cam = flying();
    expect(noteContextLoss(s, T0, { world: 'world_nether', ...cam.capture() })).toBe('reload');
    expect(contextFallback(s)).toBe(false);
    // — page reloads —
    const pose = takeSavedPose(s, T0 + 1500)!;
    expect(pose.world).toBe('world_nether');
    const back = new Camera();
    expect(back.restore(pose)).toBe(true);
    expect([back.mode, back.eye(), back.yaw, back.pitch]).toEqual(['fly', cam.eye(), cam.yaw, cam.pitch]);
    expect(takeSavedPose(s, T0 + 1600)).toBeNull(); // consumed: a later manual reload opens normally
    expect(s.data.has(POSE_KEY)).toBe(false);
  });

  it('a second loss within a minute stops the automatic reloads and asks for the fast preset', () => {
    const s = store(), pose = { world: 'world', ...new Camera().capture() };
    expect(noteContextLoss(s, T0, pose)).toBe('reload');
    expect(noteContextLoss(s, T0 + CONTEXT_LOSS_WINDOW_MS - 1, pose)).toBe('halt');
    expect(contextFallback(s)).toBe(true);
    expect(takeSavedPose(s, T0 + CONTEXT_LOSS_WINDOW_MS)).not.toBeNull(); // the view is still kept for the manual refresh
    // It keeps halting while the losses keep coming…
    expect(noteContextLoss(s, T0 + CONTEXT_LOSS_WINDOW_MS + 5000, pose)).toBe('halt');
    // …the fast preset stays for this tab until the player picks one by hand…
    expect(contextFallback(s)).toBe(true);
    clearContextFallback(s);
    expect(contextFallback(s)).toBe(false);
    // …and a loss after a quiet minute is an ordinary one again.
    expect(noteContextLoss(s, T0 + 3 * CONTEXT_LOSS_WINDOW_MS + 5000, pose)).toBe('reload');
    expect(contextFallback(s)).toBe(false);
    expect(CONTEXT_LOSS_WINDOW_MS).toBe(60_000);
  });

  it('a reload loop is impossible: at most one automatic reload per minute', () => {
    const s = store(), pose = { world: 'world', ...new Camera().capture() };
    let reloads = 0;
    // A device that loses the context two seconds after every page load, for ten minutes.
    for (let t = T0; t < T0 + 10 * 60_000; t += 2000) {
      if (noteContextLoss(s, t, pose) === 'reload') reloads++;
      else break; // halted: the page waits for the player
    }
    expect(reloads).toBe(1);
    expect(contextFallback(s)).toBe(true);
  });

  it('ignores stale, foreign or broken stored data', () => {
    const s = store(), pose = { world: 'world', ...new Camera().capture() };
    noteContextLoss(s, T0, pose);
    expect(takeSavedPose(s, T0 + POSE_MAX_AGE_MS + 1)).toBeNull(); // reloaded much later, for another reason
    noteContextLoss(s, T0, pose);
    expect(takeSavedPose(s, T0 - 5)).toBeNull(); // clock went backwards
    for (const text of ['', '{', 'null', '[]', '{"world":"w"}', JSON.stringify({ ...pose, at: T0, mode: 'spin' }), JSON.stringify({ ...pose, at: T0, world: '' }),
      JSON.stringify({ ...pose, at: T0, target: [1, 2, null] }), JSON.stringify({ ...pose, at: 'now' })]) {
      s.setItem(POSE_KEY, text);
      expect(takeSavedPose(s, T0)).toBeNull();
    }
    // A garbage loss time counts as "no earlier loss".
    for (const text of ['soon', '-5', 'NaN', String(T0 + 99_999_999)]) {
      s.setItem(LOSS_KEY, text);
      s.removeItem(FALLBACK_KEY);
      expect(noteContextLoss(s, T0, null)).toBe('reload');
    }
    expect(s.data.has(POSE_KEY)).toBe(false); // no world open: nothing to restore
  });

  it('degrades to a plain single reload without sessionStorage', () => {
    expect(noteContextLoss(null, T0, { world: 'w', ...new Camera().capture() })).toBe('reload');
    expect(noteContextLoss(null, T0 + 1000, null)).toBe('reload');
    expect(takeSavedPose(null, T0)).toBeNull();
    expect(contextFallback(null)).toBe(false);
    clearContextFallback(null);
    const blocked: KeyValue = {
      getItem() { throw new DOMException('denied', 'SecurityError'); },
      setItem() { throw new DOMException('full', 'QuotaExceededError'); },
      removeItem() { throw new DOMException('denied', 'SecurityError'); },
    };
    expect(noteContextLoss(blocked, T0, { world: 'w', ...new Camera().capture() })).toBe('reload');
    expect(takeSavedPose(blocked, T0)).toBeNull();
    expect(contextFallback(blocked)).toBe(false);
  });
});
