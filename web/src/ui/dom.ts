/** Small DOM helpers shared by the HUD modules. Text only ever goes through `textContent`. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** For ids that are part of the page's own markup. */
export const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Skips the write (and the mutation) when nothing changed. */
export function setText(node: Element, text: string): void { if (node.textContent !== text) node.textContent = text; }
