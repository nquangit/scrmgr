import { runAdb } from './adb.ts';
import { LogParser, fromApp, matches, textFilter, type Level, type LogLine } from './logcat.ts';
import { reportError } from './notice.ts';
import { connectedTarget, readAppNames, readApps, rememberedTarget, stateForTarget, targetChanges, type ToolDevice } from './tools.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const output = $('#log-output');
const status = $('#log-status');
const toggle = $<HTMLButtonElement>('#log-toggle');
const empty = $('#log-empty');
const startButton = $('#log-start');
const packageInput = $<HTMLInputElement>('#log-package');
const packages = $('#log-packages');
const level = $<HTMLSelectElement>('#log-level');
const text = $<HTMLInputElement>('#log-filter');
/** Rendering every kept line would make each filter change slow. */
const SHOWN = 2000;

function logState() {
  return {
    log: new LogParser(), running: undefined as { stop(): Promise<void>; done: Promise<void> } | undefined,
    package: '', options: [] as HTMLOptionElement[], follow: true, scrollTop: 0, dirty: false,
  };
}

const states = new Map<string, { device: ToolDevice; state: ReturnType<typeof logState> }>();
const noDevice = logState();
let state = noDevice;
let waiting: LogLine[] = [];
let frame = 0;

function filter() {
  const name = packageInput.value.trim();
  // A whole name must not also match the apps whose name only starts the same.
  const exact = state.options.some((option) => option.value === name);
  return { level: level.value as Level, package: name, exact, text: textFilter(text.value) };
}

function elements(lines: LogLine[]) {
  return lines.map((line) => {
    const row = document.createElement('div');
    row.textContent = line.text;
    if (line.level) row.dataset.level = line.level;
    return row;
  });
}

function updateStatus(shown = output.childElementCount) {
  const device = rememberedTarget();
  const { running, log } = state;
  status.textContent = device
    ? `${running ? 'Đang ghi log' : 'Log'} của ${device.model} · ${shown} dòng khớp trong ${log.lines.length} dòng đã giữ`
    : 'Chọn thiết bị rồi bấm Bắt đầu.';
  toggle.textContent = running ? 'Dừng' : 'Bắt đầu';
  toggle.classList.toggle('primary', !running);
  toggle.disabled = !running && !connectedTarget();
  empty.hidden = Boolean(running) || log.lines.length > 0;
  empty.querySelector('p')!.textContent = connectedTarget() ? `Chưa có log của ${device!.model}.`
    : device ? `${device.model} đã ngắt kết nối.` : 'Chưa có thiết bị sẵn sàng.';
  startButton.hidden = !connectedTarget();
  empty.querySelector<HTMLElement>('[data-go-devices]')!.hidden = !startButton.hidden;
}

function render(resetScroll = false) {
  waiting = [];
  const app = filter();
  state.log.keep = app.package ? (line) => fromApp(line, app) : undefined;
  if (resetScroll) state.follow = true;
  if (!output.clientHeight) {
    state.dirty = true;
    updateStatus();
    return;
  }
  state.dirty = false;
  const shown = state.log.lines.filter((line) => matches(line, app));
  output.replaceChildren(...elements(shown.slice(-SHOWN)));
  restoreLogScroll();
  updateStatus();
}

export function restoreLogScroll() {
  if (!output.clientHeight) return;
  if (state.dirty) render();
  else output.scrollTop = state.follow ? output.scrollHeight : state.scrollTop;
}

function saveScroll() {
  if (!output.clientHeight || state.dirty) return;
  state.scrollTop = output.scrollTop;
  state.follow = output.scrollHeight - state.scrollTop - output.clientHeight < 30;
}
output.onscroll = saveScroll;

function append() {
  frame = 0;
  if (state.dirty || !waiting.length) return;
  if (!output.clientHeight) {
    state.dirty = true;
    waiting = [];
    return;
  }
  const current = filter();
  output.append(...elements(waiting.filter((line) => matches(line, current)).slice(-SHOWN)));
  waiting = [];
  while (output.childElementCount > SHOWN) output.firstElementChild!.remove();
  if (state.follow) restoreLogScroll();
  updateStatus();
}

async function stop() {
  const run = state.running;
  if (!run) return;
  await run.stop();
  await run.done;
}

function start(target: ToolDevice) {
  const selected = state;
  const current = (selected.log = new LogParser());
  selected.options = [];
  packages.replaceChildren();
  render(true);
  const { serial, model } = target;
  const command = runAdb(serial, 'logcat -v threadtime -T 500', (chunk) => {
    const lines = current.push(chunk);
    if (selected.log !== current) return;
    if (selected !== state || !output.clientHeight) {
      selected.dirty = true;
      return;
    }
    if (selected.dirty) {
      render();
      return;
    }
    waiting.push(...lines);
    frame ||= requestAnimationFrame(append);
  });
  // Processes that were already running are not named in the log.
  readApps(serial).then((apps) => {
    if (selected.log !== current) return;
    current.setProcesses(apps);
    const options = apps.map((app) => new Option('', app.package));
    selected.options = options;
    selected.dirty = true;
    if (selected === state) {
      packages.replaceChildren(...options);
      render();
    }
    void readAppNames(target).then((names) => {
      if (selected.log !== current || !names) return;
      for (const option of options) option.label = names.get(option.value) ?? '';
    });
  }, (error) => reportError(`Không đọc được tên app cho log: ${error}`, model));
  const run = {
    stop: command.stop,
    done: command.done.then(
      (code) => { if (code !== null) reportError(`logcat đã dừng với mã thoát ${code}`, model); },
      (error) => reportError(String(error), model),
    ).then(() => {
      selected.running = undefined;
      if (selected === state) updateStatus();
    }),
  };
  selected.running = run;
  updateStatus();
}

export function followApp(name: string) {
  state.package = packageInput.value = name;
  render(true);
  const target = connectedTarget();
  if (target && !state.running) start(target);
}

toggle.onclick = () => {
  if (state.running) return void stop().catch((error) => reportError(String(error)));
  const target = connectedTarget();
  if (target) start(target);
};
startButton.onclick = () => toggle.click();
packageInput.oninput = () => {
  state.package = packageInput.value;
  render(true);
};
level.onchange = text.oninput = () => {
  for (const { state: item } of states.values()) {
    item.dirty = true;
    item.follow = true;
  }
  render(true);
};
$('#log-clear').onclick = () => {
  state.log.lines = [];
  render(true);
};
$('#log-save').onclick = () => {
  const current = filter();
  const lines = state.log.lines.filter((line) => matches(line, current)).map((line) => line.text);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain' }));
  link.download = `log-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
};
targetChanges.addEventListener('change', () => {
  const next = stateForTarget(states, logState) ?? noDevice;
  if (next === state) {
    updateStatus();
    return;
  }
  saveScroll();
  state = next;
  packageInput.value = state.package;
  packages.replaceChildren(...state.options);
  render();
});
updateStatus();
