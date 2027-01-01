import { swapMark } from './devices.ts';
import { config, save } from './store.ts';

const COLORS = 5;

function fill(badge: HTMLElement) {
  const mark = config.devices[badge.dataset.serial!]?.mark;
  badge.textContent = mark === undefined ? '' : String(mark);
  badge.title = mark !== undefined && mark < 10 ? `Alt+${mark}` : '';
  badge.style.background = mark === undefined ? '' : `var(--mark-${(mark - 1) % COLORS + 1})`;
}

/** The number and colour that stand for a phone wherever it is shown. */
export function markBadge(serial: string) {
  const badge = document.createElement('span');
  badge.className = 'mark';
  badge.dataset.serial = serial;
  fill(badge);
  return badge;
}

function fillSelect(select: HTMLSelectElement) {
  const mark = config.devices[select.dataset.serial!]?.mark ?? 0;
  select.replaceChildren(...Array.from({ length: Math.max(9, mark) }, (_, i) => new Option(String(i + 1))));
  select.value = String(mark);
}

/** Chooses the number of a phone. */
function markSelect(serial: string) {
  const select = document.createElement('select');
  select.className = 'mark-select';
  select.dataset.serial = serial;
  select.onchange = () => {
    swapMark(config.devices, serial, Number(select.value));
    save();
    updateMarks();
  };
  fillSelect(select);
  return select;
}

export function markLabel(serial: string) {
  const label = document.createElement('label');
  label.append('Số của máy', markSelect(serial));
  return label;
}

export function updateMarks() {
  document.querySelectorAll<HTMLElement>('.mark').forEach(fill);
  document.querySelectorAll<HTMLSelectElement>('.mark-select').forEach(fillSelect);
}
