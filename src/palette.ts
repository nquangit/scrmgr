import { markBadge } from './marks.ts';
import { fold, search } from './search.ts';

export interface Command {
  group: 'App' | 'Máy' | 'Lệnh';
  name: string;
  /** What it does with `name`, shown after it. */
  action?: string;
  detail?: string;
  device?: { serial: string; model: string };
  shortcut?: string;
  /** Only listed once it is searched for. */
  extra?: boolean;
  run(): unknown;
}

/** Reads commands that take time. It may call `show` again with a better list. */
export type Loader = (show: (commands: Command[]) => void) => Promise<void>;

/** So many apps match one letter that the other groups would be out of sight. */
const SHOWN = 20;

function prepare(command: Command) {
  const { group, name, action, detail = '', device } = command;
  const label = action ? `${name}: ${action}` : name;
  const text = fold(`${label} ${detail} ${device?.model ?? ''}`);
  return {
    // Every app has the same actions, so `log` alone must not list them all.
    command, label, text, name: group === 'App' ? fold(`${name} ${detail}`) : text,
    key: [group, device?.serial, label, detail].join('\n'),
  };
}

/** One box to find an app, a phone or a command, and run it. */
export function openPalette(commands: Command[], loaders: Loader[]) {
  const dialog = document.createElement('dialog');
  dialog.className = 'palette';
  dialog.setAttribute('aria-label', 'Tìm app, máy hoặc việc');
  dialog.setAttribute('closedby', 'any');
  dialog.innerHTML = `<input role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list"
      placeholder="Tìm app, máy hoặc việc" aria-label="Tìm app, máy hoặc việc" autocomplete="off" spellcheck="false">
    <div id="palette-list" role="listbox" aria-label="Kết quả"></div>
    <p role="status"></p>
    <small>Alt+số: tới máy có số đó. Ctrl+F: ô lọc. Ctrl+Enter: chạy project.</small>`;
  const input = dialog.querySelector('input')!;
  const list = dialog.querySelector<HTMLElement>('#palette-list')!;
  const status = dialog.querySelector('p')!;
  const fixed = commands.map(prepare);
  const loaded: (typeof fixed)[] = loaders.map(() => []);
  let pending = loaders.length;
  const errors: string[] = [];
  let shown: typeof fixed = [];
  let active: string | undefined;

  function select(key?: string) {
    active = key;
    input.removeAttribute('aria-activedescendant');
    for (const option of list.querySelectorAll<HTMLElement>('[role="option"]')) {
      const selected = option.dataset.key === key;
      option.ariaSelected = String(selected);
      if (!selected) continue;
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    }
  }

  function run({ command }: (typeof fixed)[number]) {
    // Gives the focus back first, so that the command can move it.
    dialog.close();
    command.run();
  }

  function render() {
    const query = input.value.trim();
    const found = query ? search(query, [...loaded.flat(), ...fixed]) : fixed.filter(({ command }) => !command.extra);
    // The group with the best match comes first.
    const groups = [...new Set(found.map(({ command }) => command.group))]
      .map((name) => ({ name, entries: found.filter(({ command }) => command.group === name).slice(0, SHOWN) }));
    shown = groups.flatMap(({ entries }) => entries);
    let index = 0;
    list.replaceChildren(...groups.map(({ name, entries }) => {
      const group = document.createElement('div');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', name);
      const heading = document.createElement('div');
      heading.className = 'palette-group';
      heading.textContent = name;
      heading.ariaHidden = 'true';
      group.append(heading, ...entries.map((entry) => {
        const { label, key, command: { detail, device, shortcut } } = entry;
        const option = document.createElement('div');
        option.setAttribute('role', 'option');
        option.id = `palette-${index++}`;
        option.dataset.key = key;
        const mark = device ? markBadge(device.serial) : document.createElement('span');
        const title = document.createElement('span');
        title.textContent = label;
        const note = document.createElement(shortcut ? 'kbd' : 'small');
        note.textContent = shortcut ?? detail ?? '';
        option.append(mark, title, note);
        option.title = [label, detail, device?.model].filter(Boolean).join(' · ');
        option.onclick = () => run(entry);
        return option;
      }));
      return group;
    }));
    // What is chosen stays so when more is read, or Enter could run something else.
    select(shown.some(({ key }) => key === active) ? active : shown[0]?.key);
    status.textContent = pending ? 'Đang đọc danh sách app…' : errors.join('\n') || (shown.length ? '' : 'Không tìm thấy');
    status.hidden = !status.textContent;
  }

  input.oninput = () => {
    active = undefined;
    render();
    list.scrollTop = 0;
  };
  input.onkeydown = (event) => {
    if (event.isComposing) return;
    const index = shown.findIndex(({ key }) => key === active);
    if (event.key === 'Enter') {
      if (!event.repeat && shown[index]) run(shown[index]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (shown.length) select(shown[(index + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length].key);
    } else return;
    // Also keeps Enter from pressing the button that gets the focus back.
    event.preventDefault();
  };
  // A click on a result must not take the focus from the box.
  list.onmousedown = (event) => event.preventDefault();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  render();
  dialog.showModal();
  for (const [i, load] of loaders.entries()) {
    const update = () => { if (dialog.open) render(); };
    void load((commands) => {
      loaded[i] = commands.map(prepare);
      update();
    }).catch((error) => errors.push(String(error))).finally(() => {
      pending--;
      update();
    });
  }
}
