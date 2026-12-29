/** Panel categories, in tab order. */
export const PANES = ['find', 'layers', 'health', 'display'] as const;
export type Pane = typeof PANES[number];

/** Minimal tab surface (a `<button role="tab" data-pane>`), so tests run without a browser. */
export interface TabNode {
  dataset: { pane?: string };
  tabIndex: number;
  /** A switched-off module: neither shown nor reachable with the arrow keys. */
  hidden?: boolean | string;
  setAttribute(name: string, value: string): void;
  focus(options?: { preventScroll?: boolean }): void;
  onclick: ((this: never, ev: never) => unknown) | null;
  onkeydown: ((this: never, ev: never) => unknown) | null;
}
/** Minimal tab panel surface (a `<section role="tabpanel">`). */
export interface PaneNode { hidden: boolean | string }

interface Key { key: string; preventDefault(): void }

function isPane(v: string | undefined): v is Pane { return (PANES as readonly string[]).includes(v ?? ''); }

/**
 * WAI-ARIA tabs for the side panel (查找 / 图层 / 监控 / 显示): exactly one pane is visible, its tab carries
 * `aria-selected=true` and is the only one in the tab order; ←/→/Home/End move between tabs.
 */
export class PanelTabs {
  private tabs: { pane: Pane; node: TabNode }[];
  private active: Pane;

  constructor(tabs: readonly TabNode[], private panes: Readonly<Record<Pane, PaneNode>>, private onChange?: (pane: Pane) => void, initial: Pane = 'find') {
    this.tabs = tabs.flatMap(node => isPane(node.dataset.pane) ? [{ pane: node.dataset.pane, node }] : []);
    this.active = initial;
    for (const { pane, node } of this.tabs) {
      node.onclick = () => this.select(pane);
      node.onkeydown = (e: Key) => this.key(e);
    }
    this.apply();
  }

  dispose(): void {
    for (const { node } of this.tabs) node.onclick = node.onkeydown = null;
  }

  get current(): Pane { return this.active; }

  /** Shows `pane`; `focus` moves keyboard focus to its tab (arrow-key navigation). */
  select(pane: Pane, focus = false): void {
    const changed = pane !== this.active;
    this.active = pane;
    this.apply();
    if (focus) this.tabs.find(t => t.pane === pane)?.node.focus({ preventScroll: true });
    if (changed) this.onChange?.(pane);
  }

  /** Shows or hides one tab; hiding the current one moves on to the first tab left. */
  setHidden(pane: Pane, hidden: boolean): void {
    const tab = this.tabs.find(t => t.pane === pane);
    if (!tab || !!tab.node.hidden === hidden) return;
    tab.node.hidden = hidden;
    const next = hidden && pane === this.active ? this.tabs.find(t => !t.node.hidden) : undefined;
    if (next) this.select(next.pane);
  }

  private apply(): void {
    for (const { pane, node } of this.tabs) {
      const on = pane === this.active;
      node.setAttribute('aria-selected', String(on));
      node.tabIndex = on ? 0 : -1;
    }
    for (const pane of PANES) this.panes[pane].hidden = pane !== this.active;
  }

  private key(e: Key): void {
    const order = this.tabs.filter(t => !t.node.hidden).map(t => t.pane);
    const at = order.indexOf(this.active);
    if (at < 0 || !order.length) return;
    const next = e.key === 'ArrowRight' ? order[(at + 1) % order.length]
      : e.key === 'ArrowLeft' ? order[(at - 1 + order.length) % order.length]
        : e.key === 'Home' ? order[0]
          : e.key === 'End' ? order[order.length - 1] : undefined;
    if (!next) return;
    e.preventDefault();
    this.select(next, true);
  }
}
