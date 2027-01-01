/** Makes `parent` list `entries`, keeping the elements, and so the focus, of those already there. */
export function syncList<T, E extends HTMLElement>(
  parent: HTMLElement, entries: T[], key: (entry: T) => string, create: () => E, update: (node: E, entry: T) => void,
) {
  const focused = document.activeElement;
  const existing = new Map(Array.from(parent.children, (node) => [(node as E).dataset.key, node as E]));
  for (const [index, entry] of entries.entries()) {
    const id = key(entry);
    const node = existing.get(id) ?? create();
    existing.delete(id);
    node.dataset.key = id;
    update(node, entry);
    if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] ?? null);
  }
  for (const node of existing.values()) node.remove();
  if (focused instanceof HTMLElement && focused !== document.activeElement && parent.contains(focused) && !focused.hidden) {
    focused.focus({ preventScroll: true });
  }
}
