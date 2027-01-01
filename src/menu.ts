/** A ⋯ button that opens the less used actions of a row. */
export function rowMenu(label: string) {
  const menu = document.createElement('details');
  menu.className = 'action-menu device-menu';
  const summary = document.createElement('summary');
  summary.textContent = '⋯';
  summary.setAttribute('aria-label', label);
  const items = document.createElement('div');
  items.className = 'menu-items';
  menu.append(summary, items);
  menu.ontoggle = () => {
    if (!menu.open) return;
    menu.classList.remove('above');
    const scroll = menu.closest('.tab-scroll')!;
    menu.classList.toggle('above', items.getBoundingClientRect().bottom > scroll.getBoundingClientRect().bottom);
  };
  return { menu, items };
}
