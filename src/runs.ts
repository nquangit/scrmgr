import { runCommand } from './adb.ts';
import { deviceSerials, type MergedDevice } from './devices.ts';
import { syncList } from './list.ts';
import { outputText, outputView } from './output.ts';
import { config, save } from './store.ts';

interface Run {
  key: string;
  label: string;
  /** Serials of the device it runs on. None for a script that only uses the computer. */
  serials: string[];
  output: ReturnType<typeof outputText>;
  command?: ReturnType<typeof runCommand>;
  ended?: Promise<void>;
  stopping: boolean;
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const isOn = (run: Run, device: MergedDevice) => deviceSerials(device).some((serial) => run.serials.includes(serial));

/** The project scripts that run inside the app, one per device or computer script. */
export function setupRuns(changed: () => void) {
  const panel = $('#project-output-panel');
  const choices = $('#project-runs');
  const stop = $<HTMLButtonElement>('#project-stop');
  const close = $<HTMLButtonElement>('#project-close');
  const form = $<HTMLFormElement>('#project-input');
  const input = form.querySelector('input')!;
  const view = outputView($('#project-output'), outputText());
  const page = $('#frida-project');
  const area = $('#project-view');
  const split = $('#project-split');
  const minimize = $<HTMLButtonElement>('#project-output-min');
  const maximize = $<HTMLButtonElement>('#project-output-max');
  const beside = $<HTMLButtonElement>('#project-output-side');
  let size: 'min' | 'max' | undefined;
  let runs: Run[] = [];
  let current: Run | undefined;
  // Covers a change of size as well as coming back to this page.
  new ResizeObserver(view.restoreScroll).observe($('#project-output'));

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
  minimize.onclick = () => setSize(size === 'min' ? undefined : 'min');
  maximize.onclick = () => setSize(size === 'max' ? undefined : 'max');
  setSize(undefined);

  // A narrow window has no room for both, so the output goes below.
  const wide = matchMedia('(min-width: 1000px)');
  const isBeside = () => config.outputBeside && wide.matches;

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
    beside.setAttribute('aria-pressed', String(config.outputBeside));
    beside.title = config.outputBeside ? 'Đặt đầu ra bên dưới màn hình' : 'Đặt đầu ra bên cạnh màn hình';
    beside.setAttribute('aria-label', beside.title);
    resize(currentSize());
  }
  place();
  wide.onchange = place;
  beside.onclick = () => {
    config.outputBeside = !config.outputBeside;
    save();
    place();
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

  async function watch(run: Run, command: NonNullable<Run['command']>) {
    try {
      const code = await command.done;
      view.appendLine(run.output, code === null ? '(đã dừng)' : `(đã kết thúc, mã thoát ${code})`);
    } catch (error) {
      view.appendLine(run.output, String(error));
    } finally {
      run.command = undefined;
      run.stopping = false;
      changed();
    }
  }

  stop.onclick = () => {
    const run = current;
    if (run?.command && !run.stopping) stopRun(run).catch((error) => view.appendLine(run.output, String(error)));
  };
  close.onclick = () => {
    if (!current || current.command) return;
    runs = runs.filter((run) => run !== current);
    changed();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const run = current;
    if (!run?.command) return;
    run.command.send(`${input.value}\n`).catch((error) => view.appendLine(run.output, String(error)));
    input.value = '';
  };

  return {
    /** Brings back what a maximized output covers. */
    restoreSize: () => { if (size === 'max') setSize(undefined); },
    isRunning: (device: MergedDevice) => runs.some((run) => run.command && isOn(run, device)),
    /** Resolves once the script runs. What already runs on the same device is stopped first. */
    async start(device: MergedDevice | undefined, project: string, script: string, args: Record<string, unknown>) {
      let run = runs.find((run) => device ? isOn(run, device) : run.key === `${project}\n${script}`);
      if (!run) {
        run = { key: device?.serial ?? `${project}\n${script}`, label: '', serials: [], output: outputText(), stopping: false };
        runs.push(run);
      }
      if (run.command) {
        await stopRun(run);
        await run.ended;
      }
      run.label = device?.model ?? script;
      run.serials = device ? deviceSerials(device) : [];
      const { output } = run;
      view.appendLine(output, `$ npm run ${script}`);
      const command = run.command = runCommand('frida_run_project', args, (text) => view.append(output, text));
      run.ended = watch(run, command);
      current = run;
      changed();
      await Promise.race([command.started, command.done]);
    },
    /** `only` is the device whose page this is on, or null if it is gone. */
    render(only?: MergedDevice | null) {
      const shown = only === undefined ? runs : runs.filter((run) => !run.serials.length || (only && isOn(run, only)));
      if (!current || !shown.includes(current)) current = shown.at(-1);
      panel.hidden = split.hidden = !current;
      if (!current) {
        setSize(undefined);
        return;
      }
      const names = shown.map(({ label }) => label);
      syncList(choices, shown, ({ key }) => key, () => document.createElement('button'), (button, run) => {
        const name = names.indexOf(run.label) === names.lastIndexOf(run.label) || !run.serials.length
          ? run.label : `${run.label} (${run.serials[0]})`;
        button.textContent = `${name} · ${run.stopping ? 'đang dừng' : run.command ? 'đang chạy' : 'đã kết thúc'}`;
        button.title = run.serials[0] ?? run.key.split('\n')[0];
        button.setAttribute('aria-pressed', String(run === current));
        button.onclick = () => {
          current = run;
          changed();
        };
      });
      view.show(current.output);
      stop.disabled = !current.command || current.stopping;
      close.disabled = Boolean(current.command);
      form.hidden = !current.command;
    },
  };
}
