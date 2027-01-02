import { runCommand } from './adb.ts';
import { ansiReader } from './ansi.ts';
import { deviceSerials, type MergedDevice } from './devices.ts';
import { inputHistory, recallLine, rememberLine } from './history.ts';
import { markBadge } from './marks.ts';
import { linesView } from './output.ts';
import { config, save } from './store.ts';

export interface Run {
  label: string;
  /** What runs, such as the script and the app. */
  title: string;
  /** Serials of the device it runs on, or a key of its own for a script that only uses the computer. */
  ids: string[];
  device: boolean;
  read: ReturnType<typeof ansiReader>;
  /** Why it failed. */
  error?: string;
  command?: ReturnType<typeof runCommand>;
  ended?: Promise<void>;
  stopping: boolean;
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const isOn = (run: Run, ids: string[]) => ids.some((id) => run.ids.includes(id));
export const computerRun = (project: string, script: string) => `${project}\n${script}`;
/** With less height than this, a screen above the output would be too small to use. */
const ROOM = 560;

/** The project scripts that run inside the app, one per device or computer script. */
export function setupRuns(changed: () => void) {
  const panel = $('#project-output-panel');
  const title = $('#project-output-title');
  const filter = $<HTMLInputElement>('#project-output-filter');
  const autoClear = $<HTMLInputElement>('#project-auto-clear input');
  const clear = $<HTMLButtonElement>('#project-clear');
  const stop = $<HTMLButtonElement>('#project-stop');
  const close = $<HTMLButtonElement>('#project-close');
  const form = $<HTMLFormElement>('#project-input');
  const input = form.querySelector('input')!;
  const send = form.querySelector('button')!;
  const typed = inputHistory();
  const output = $('#project-output');
  const page = $('#frida-project');
  const area = $('#project-area');
  const slot = $('#project-screen-slot');
  const split = $('#project-split');
  const minimize = $<HTMLButtonElement>('#project-output-min');
  const maximize = $<HTMLButtonElement>('#project-output-max');
  const beside = $<HTMLButtonElement>('#project-output-side');
  let size: 'min' | 'max' | undefined;
  let runs: Run[] = [];
  /** The runs whose output is shown. */
  let current: Run[] = [];
  let currentKey = '';
  /** There is room for either the screens or the output. */
  let tight = false;
  let screensFirst = false;
  const view = linesView<Run>(output, ({ source, text }) =>
    current.includes(source) && text.toLowerCase().includes(filter.value.trim().toLowerCase()), ({ ids }) => markBadge(ids[0]));
  // Covers a change of size as well as coming back to this page.
  new ResizeObserver(view.restoreScroll).observe(output);
  filter.oninput = view.filter;

  function setSize(value: typeof size) {
    size = value;
    for (const [button, name, label] of [[minimize, 'min', 'Thu gọn đầu ra'], [maximize, 'max', 'Phóng to đầu ra']] as const) {
      const active = size === name;
      page.classList.toggle(`output-${name}`, active);
      button.setAttribute('aria-pressed', String(active));
      button.title = active ? 'Về cỡ thường' : label;
      button.setAttribute('aria-label', button.title);
    }
  }
  const toggleSize = (value: typeof size) => {
    setSize(size === value ? undefined : value);
    changed();
  };
  minimize.onclick = () => toggleSize('min');
  maximize.onclick = () => toggleSize('max');
  setSize(undefined);

  // A narrow window has no room for both, so the output goes below.
  const wide = matchMedia('(min-width: 1000px)');
  const isBeside = () => !config.outputBelow && wide.matches;

  function resize(percent: number) {
    const value = Math.round(Math.min(85, Math.max(15, percent)));
    config[isBeside() ? 'outputWidth' : 'outputSize'] = value;
    area.style.setProperty('--output-size', `${value}%`);
    split.setAttribute('aria-valuenow', String(value));
  }
  const currentSize = () => isBeside() ? config.outputWidth : config.outputSize;
  function place() {
    page.classList.toggle('output-beside', isBeside());
    split.setAttribute('aria-orientation', isBeside() ? 'vertical' : 'horizontal');
    beside.setAttribute('aria-pressed', String(!config.outputBelow));
    beside.title = config.outputBelow ? 'Đặt đầu ra bên cạnh màn hình' : 'Đặt đầu ra bên dưới màn hình';
    beside.setAttribute('aria-label', beside.title);
    resize(currentSize());
  }
  /** Returns whether it changed what has room. */
  function fit() {
    if (!area.clientHeight) return false;
    const before = tight;
    tight = !size && !isBeside() && !slot.hidden && !panel.hidden && area.clientHeight < ROOM;
    page.classList.toggle('output-tight', tight);
    page.classList.toggle('screens-first', screensFirst);
    return tight !== before;
  }
  place();
  wide.onchange = place;
  new ResizeObserver(() => { if (fit()) changed(); }).observe(area);
  beside.onclick = () => {
    config.outputBelow = !config.outputBelow;
    save();
    place();
    changed();
  };
  split.onpointerdown = (event) => {
    if (event.button === 0) split.setPointerCapture(event.pointerId);
  };
  split.onpointermove = (event) => {
    if (!split.hasPointerCapture(event.pointerId)) return;
    const { bottom, height, right, width } = area.getBoundingClientRect();
    resize(100 * (isBeside() ? (right - event.clientX) / width : (bottom - event.clientY) / height));
  };
  split.onlostpointercapture = save;
  split.ondblclick = () => {
    resize(isBeside() ? 50 : 45);
    save();
  };
  split.onkeydown = (event) => {
    const step = { ArrowUp: 5, ArrowLeft: 5, ArrowDown: -5, ArrowRight: -5 }[event.key];
    if (!step) return;
    event.preventDefault();
    resize(currentSize() + step);
    save();
  };

  async function stopRun(run: Run) {
    run.stopping = true;
    changed();
    try {
      await run.command?.stop();
    } catch (error) {
      run.stopping = false;
      changed();
      throw error;
    }
  }

  /** A line from the app itself, so it does not take over the colour of the output before it. */
  const note = (run: Run, line: string) => view.write(run, run.read(`\x1b[0m${view.isOpen(run) ? '\n' : ''}${line}\n`));
  const fail = (run: Run) => (error: unknown) => note(run, String(error));

  async function watch(run: Run, command: NonNullable<Run['command']>) {
    try {
      const code = await command.done;
      note(run, code === null ? '(đã dừng)' : `(đã kết thúc, mã thoát ${code})`);
      if (code) run.error = `lỗi, mã thoát ${code}`;
    } catch (error) {
      note(run, String(error));
      run.error = 'lỗi';
    } finally {
      run.command = undefined;
      run.stopping = false;
      changed();
    }
  }

  autoClear.checked = config.clearOutput;
  autoClear.onchange = () => {
    config.clearOutput = autoClear.checked;
    save();
  };
  function clearOutput(cleared: Run[]) {
    cleared.forEach(view.remove);
    // Follows the end again, even if the user had scrolled up.
    view.filter();
  }
  clear.onclick = () => clearOutput(current);
  stop.onclick = () => {
    for (const run of current) if (run.command && !run.stopping) stopRun(run).catch(fail(run));
  };
  close.onclick = () => {
    const ended = current.filter((run) => !run.command);
    runs = runs.filter((run) => !ended.includes(run));
    ended.forEach(view.remove);
    changed();
  };
  input.onkeydown = (event) => recallLine(typed, input, event);
  form.onsubmit = (event) => {
    event.preventDefault();
    for (const run of current) run.command?.send(`${input.value}\n`).catch(fail(run));
    rememberLine(typed, input.value);
    input.value = '';
  };

  return {
    /** Brings back what a maximized output covers. */
    restoreSize: () => { if (size === 'max') setSize(undefined); },
    /** When only one of the screens and the output is shown, which one. */
    get alone() { return size === 'max' || (tight && !screensFirst) ? 'output' : tight ? 'screens' : undefined; },
    /** Which of them is shown when there is no room for both. */
    showScreens(value: boolean) {
      screensFirst = value;
      if (value && size === 'max') setSize(undefined);
      fit();
    },
    /** The runs on `only`, the device whose page this is on or null if it is gone, and those on the computer. */
    list: (only?: MergedDevice | null) => only === undefined ? runs
      : runs.filter((run) => !run.device || (only && isOn(run, deviceSerials(only)))),
    /** Resolves once the script runs. What already runs on the same device is stopped first. */
    async start(device: MergedDevice | undefined, project: string, script: string, title: string, args: Record<string, unknown>) {
      const ids = device ? deviceSerials(device) : [computerRun(project, script)];
      let run = runs.find((run) => isOn(run, ids));
      if (!run) {
        run = { label: '', title, ids, device: Boolean(device), read: ansiReader(), stopping: false };
        runs.push(run);
      }
      if (run.command) {
        await stopRun(run);
        await run.ended;
      }
      const started = run;
      Object.assign(started, { label: device?.model ?? script, title, ids, error: undefined });
      if (config.clearOutput) clearOutput([started]);
      note(started, `$ npm run ${script}`);
      const command = started.command = runCommand('frida_run_project', args, (text) => view.write(started, started.read(text)));
      started.ended = watch(started, command);
      screensFirst = false;
      changed();
      await Promise.race([command.started, command.done]);
    },
    /** Shows the output of `shown`, or only of the one that `focus` names. */
    render(shown: Run[], focus?: string[]) {
      panel.hidden = split.hidden = !shown.length;
      if (!shown.length) setSize(undefined);
      current = focus ? shown.filter((run) => isOn(run, focus)) : shown;
      const key = JSON.stringify(current.map(({ ids }) => ids));
      if (key !== currentKey) {
        currentKey = key;
        view.filter();
      }
      output.classList.toggle('merged', current.length > 1);
      const titles = new Set(current.map((run) => run.title));
      title.textContent = title.title = !current.length ? 'Chưa chạy trên máy này'
        : titles.size > 1 ? `Đầu ra của ${current.length} lượt chạy` : current[0].title;
      const running = current.filter((run) => run.command);
      const refocus = document.activeElement === stop && !running.length;
      stop.hidden = !running.length;
      stop.textContent = running.length > 1 ? 'Dừng tất cả' : 'Dừng';
      stop.disabled = running.every((run) => run.stopping);
      clear.hidden = !current.length;
      close.hidden = running.length > 0 || !current.length;
      if (refocus) close.focus({ preventScroll: true });
      form.hidden = !running.length;
      input.placeholder = running.length > 1 ? 'Lệnh Frida cho mọi máy đang chạy, ví dụ %reload' : 'Lệnh Frida, ví dụ %reload';
      send.textContent = running.length > 1 ? 'Gửi tất cả' : 'Gửi';
      fit();
    },
  };
}
