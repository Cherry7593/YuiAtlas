import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoadingSplash } from '../src/ui/splash';

function fakeDom() {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const attrs = new Map<string, string>();
  const root = {
    hidden: false,
    dataset: { state: 'loading' } as Record<string, string>,
    setAttribute(name: string, value: string) { attrs.set(name, value); },
    getAttribute(name: string) { return attrs.get(name) ?? null; },
    addEventListener(type: string, fn: (e: Event) => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, set = new Set());
      set.add(fn);
    },
    removeEventListener(type: string, fn: (e: Event) => void) {
      listeners.get(type)?.delete(fn);
    },
    fire(type: string, target?: unknown) {
      const fns = [...(listeners.get(type) ?? [])];
      for (const fn of fns) fn({ target: target ?? root } as unknown as Event);
    },
  };
  const stage = { textContent: '正在连接世界…' };
  return {
    root,
    stage,
    splash: new LoadingSplash({
      root: root as unknown as HTMLElement,
      stage: stage as unknown as HTMLElement,
    }),
  };
}

describe('LoadingSplash', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('tracks startup stages and custom retry messages while active', () => {
    const { stage, splash } = fakeDom();
    expect(splash.active).toBe(true);
    splash.setStage('resources');
    expect(stage.textContent).toBe('正在载入方块纹理…');
    splash.setMessage(() => '网络不稳，正在重试');
    expect(stage.textContent).toBe('网络不稳，正在重试');
    splash.setStage('terrain');
    expect(stage.textContent).toBe('正在铺开地形…');
  });

  it('fades out on reveal and hides after transitionend without regressing text', () => {
    const { root, stage, splash } = fakeDom();
    splash.reveal();
    expect(splash.active).toBe(false);
    expect(root.dataset.state).toBe('ready');
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(root.hidden).toBe(false);

    splash.setStage('connect');
    expect(stage.textContent).toBe('正在连接世界…');

    // Child transitionend must not hide the backdrop before its own fade completes.
    root.fire('transitionend', stage);
    expect(root.hidden).toBe(false);

    root.fire('transitionend', root);
    expect(root.hidden).toBe(true);
  });

  it('falls back to hiding after timeout when transitionend never fires', () => {
    vi.useFakeTimers();
    const { root, splash } = fakeDom();
    splash.reveal();
    expect(root.hidden).toBe(false);
    vi.advanceTimersByTime(500);
    expect(root.hidden).toBe(true);
  });

  it('dismisses immediately on error so notices are never blocked', () => {
    const { root, splash } = fakeDom();
    splash.dismiss();
    expect(splash.active).toBe(false);
    expect(root.dataset.state).toBe('ready');
    expect(root.hidden).toBe(true);
  });

  it('degrades gracefully when splash markup is absent', () => {
    const splash = new LoadingSplash(null);
    expect(splash.active).toBe(false);
    expect(() => {
      splash.setStage('terrain');
      splash.reveal();
      splash.dismiss();
    }).not.toThrow();
  });
});
