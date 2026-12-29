import { t, type MessageKey } from './i18n';

type SplashStage = 'connect' | 'resources' | 'terrain';

const STAGE_TEXT: Record<SplashStage, MessageKey> = {
  connect: 'splashConnecting',
  resources: 'splashResources',
  terrain: 'splashTerrain',
};

const FADE_FALLBACK_MS = 450;

interface SplashDom {
  root: HTMLElement;
  stage: HTMLElement | null;
}

/**
 * Full-viewport startup overlay that bridges initial HTML paint through WebGL sky and first-tile arrival.
 * Dismisses cleanly on first visible terrain, empty-world settle, or fatal error so it never blocks notices.
 */
export class LoadingSplash {
  private readonly root: HTMLElement | null;
  private readonly stageEl: HTMLElement | null;
  private done = false;
  private message: () => string = () => t('splashConnecting');
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private onEnd: ((e: Event) => void) | null = null;

  constructor(dom: SplashDom | null) {
    this.root = dom?.root ?? null;
    this.stageEl = dom?.stage ?? null;
    if (!this.root) this.done = true;
  }

  static attach(doc: Document = document): LoadingSplash {
    const root = doc.querySelector<HTMLElement>('#splash');
    return new LoadingSplash(root ? { root, stage: doc.querySelector<HTMLElement>('#splash-stage') } : null);
  }

  get active(): boolean { return !this.done; }

  setStage(stage: SplashStage): void {
    this.setMessage(() => t(STAGE_TEXT[stage]));
  }

  setMessage(message: () => string): void {
    this.message = message;
    this.refresh();
  }

  /** Writes the current stage again (after a language switch). */
  refresh(): void {
    if (this.done || !this.stageEl) return;
    const text = this.message();
    if (this.stageEl.textContent !== text) this.stageEl.textContent = text;
  }

  /** Softly fades the overlay away once the first terrain frame is on screen. */
  reveal(): void {
    if (this.done || !this.root) return;
    this.done = true;
    const root = this.root;
    root.dataset.state = 'ready';
    root.setAttribute('aria-hidden', 'true');
    const finish = () => {
      this.clearTimers();
      root.hidden = true;
    };
    const handleEnd = (e: Event) => {
      if (e.target && e.target !== root) return;
      finish();
    };
    this.onEnd = handleEnd;
    root.addEventListener('transitionend', handleEnd);
    this.hideTimer = globalThis.setTimeout(finish, FADE_FALLBACK_MS);
  }

  /** Immediately hides the overlay (fatal errors, context loss, teardown) so notices remain visible. */
  dismiss(): void {
    if (!this.root) { this.done = true; return; }
    this.done = true;
    this.clearTimers();
    this.root.dataset.state = 'ready';
    this.root.setAttribute('aria-hidden', 'true');
    this.root.hidden = true;
  }

  private clearTimers(): void {
    if (this.hideTimer !== undefined) {
      globalThis.clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
    }
    if (this.root && this.onEnd) {
      this.root.removeEventListener('transitionend', this.onEnd);
      this.onEnd = null;
    }
  }
}
