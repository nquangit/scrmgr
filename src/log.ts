import { runAdb } from './adb.ts';
import { LogParser, matches, type Level, type LogLine } from './logcat.ts';
import { reportError } from './notice.ts';
import { connectedTarget, readApps, type ToolDevice } from './tools.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const output = $('#log-output');
const status = $('#log-status');
const toggle = $<HTMLButtonElement>('#log-toggle');
const packageInput = $<HTMLInputElement>('#log-package');
const packages = $('#log-packages');
const level = $<HTMLSelectElement>('#log-level');
const text = $<HTMLInputElement>('#log-filter');
/** Rendering every kept line would make each filter change slow. */
const SHOWN = 2000;

let log = new LogParser();
let device: ToolDevice | undefined;
let running: { stop(): Promise<void>; done: Promise<void> } | undefined;
let waiting: LogLine[] = [];
let frame = 0;
let follow = true;

const filter = () => ({ level: level.value as Level, package: packageInput.value.trim(), text: text.value.trim() });

function elements(lines: LogLine[]) {
  return lines.map((line) => {
    const row = document.createElement('div');
    row.textContent = line.text;
    if (line.level) row.dataset.level = line.level;
    return row;
  });
}

function updateStatus(shown = output.childElementCount) {
  status.textContent = device
    ? `${running ? 'Đang ghi log' : 'Log'} của ${device.model} · ${shown} dòng khớp trong ${log.lines.length} dòng đã giữ`
    : 'Chọn thiết bị rồi bấm Bắt đầu.';
}

function render() {
  waiting = [];
  const current = filter();
  const shown = log.lines.filter((line) => matches(line, current));
  output.replaceChildren(...elements(shown.slice(-SHOWN)));
  follow = true;
  restoreLogScroll();
  updateStatus();
}

/** A hidden tab loses its scroll position. */
export function restoreLogScroll() {
  if (follow) output.scrollTop = output.scrollHeight;
}
output.onscroll = () => {
  if (output.clientHeight) follow = output.scrollHeight - output.scrollTop - output.clientHeight < 30;
};

function append() {
  frame = 0;
  const current = filter();
  output.append(...elements(waiting.filter((line) => matches(line, current)).slice(-SHOWN)));
  waiting = [];
  while (output.childElementCount > SHOWN) output.firstElementChild!.remove();
  restoreLogScroll();
  updateStatus();
}

function setRunning(run?: typeof running) {
  running = run;
  toggle.textContent = run ? 'Dừng' : 'Bắt đầu';
  toggle.classList.toggle('primary', !run);
  updateStatus();
}

async function stop() {
  const run = running;
  if (!run) return;
  await run.stop();
  await run.done;
}

async function start(target: ToolDevice) {
  await stop();
  device = target;
  const current = (log = new LogParser());
  render();
  const { serial, model } = target;
  const command = runAdb(serial, 'logcat -v threadtime -T 500', (chunk) => {
    const lines = current.push(chunk);
    if (log !== current) return;
    waiting.push(...lines);
    frame ||= requestAnimationFrame(append);
  });
  // Processes that were already running are not named in the log.
  readApps(serial).then((apps) => {
    current.setProcesses(apps);
    if (log !== current) return;
    packages.replaceChildren(...apps.map((app) => new Option('', app.package)));
    render();
  }, (error) => reportError(`Không đọc được tên app cho log: ${error}`, model));
  const run = {
    stop: command.stop,
    done: command.done.then(
      (code) => { if (code !== null) reportError(`logcat đã dừng với mã thoát ${code}`, model); },
      (error) => reportError(String(error), model),
    ).then(() => { if (running === run) setRunning(); }),
  };
  setRunning(run);
}

/** Opens the log of one app, keeping what was already recorded for the same device. */
export function followApp(target: ToolDevice, name: string) {
  packageInput.value = name;
  if (running && device?.serial === target.serial) render();
  else void start(target);
}

toggle.onclick = () => {
  if (running) return void stop().catch((error) => reportError(String(error)));
  const target = connectedTarget();
  if (target) void start(target);
  else reportError('Chưa có thiết bị sẵn sàng');
};
packageInput.oninput = level.onchange = text.oninput = render;
$('#log-clear').onclick = () => {
  log.lines = [];
  render();
};
$('#log-save').onclick = () => {
  const current = filter();
  const lines = log.lines.filter((line) => matches(line, current)).map((line) => line.text);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain' }));
  link.download = `log-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
};
updateStatus();
