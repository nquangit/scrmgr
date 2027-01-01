const usable = (control: HTMLElement) => control.checkVisibility() && !control.matches(':disabled');
const controlsOf = (row: Element) => row instanceof HTMLButtonElement ? [row]
  : Array.from(row.querySelectorAll<HTMLElement>('.actions > button, summary'));

/** Makes a long list one stop for Tab. The arrow keys move inside it, and between its first row and `input`. */
export function arrowKeys(list: HTMLElement, input: HTMLInputElement) {
  let current: Element | undefined;

  function update() {
    if (current?.parentElement !== list) current = list.children[0];
    for (const row of list.children) {
      for (const [i, control] of controlsOf(row).entries()) control.tabIndex = row === current && i === 0 ? 0 : -1;
    }
  }
  new MutationObserver(update).observe(list, { childList: true });

  /** Goes to the first row from `index` on that has something to focus, if possible in the same column. */
  function go(index: number, step: number, column = 0) {
    for (let row = list.children[index]; row; row = list.children[index += step]) {
      const controls = controlsOf(row);
      const control = controls[column] && usable(controls[column]) ? controls[column] : controls.find(usable);
      if (control) return control.focus();
    }
    if (step < 0) input.focus();
  }

  list.addEventListener('focusin', (event) => {
    current = Array.from(list.children).find((row) => row.contains(event.target as Node));
    update();
  });
  list.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement;
    if (!current || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || target.closest('.menu-items')) return;
    const index = Array.from(list.children).indexOf(current);
    const controls = controlsOf(current);
    const column = controls.indexOf(target);
    if (event.key === 'ArrowDown') go(index + 1, 1, column);
    else if (event.key === 'ArrowUp') go(index - 1, -1, column);
    else if (event.key === 'Home') go(0, 1, column);
    else if (event.key === 'End') go(list.children.length - 1, -1, column);
    else if (event.key === 'ArrowRight') controls.slice(column + 1).find(usable)?.focus();
    else if (event.key === 'ArrowLeft') controls.slice(0, Math.max(0, column)).reverse().find(usable)?.focus();
    else return;
    event.preventDefault();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' || event.isComposing || !list.children.length) return;
    event.preventDefault();
    go(0, 1);
  });
}
