// Side panel with the apps and the frida-server of one device.
import { invoke } from '@tauri-apps/api/core';

interface App {
  package: string;
  user: boolean;
  foreground: boolean;
  pids: number[];
}

interface FridaStatus {
  installed: string[];
  running: { pid: number; name: string }[];
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const panel = $('#tools');
const status = $('#status');
const filter = $<HTMLInputElement>('#app-filter');
const onlyRunning = $<HTMLInputElement>('#app-running');
const withSystem = $<HTMLInputElement>('#app-system');
const installForm = $<HTMLFormElement>('#frida-install');

let serial: string | undefined;
let apps: App[] = [];

export async function openTools(device: { serial: string; model: string }) {
  serial = device.serial;
  panel.hidden = false;
  panel.querySelector('h1')!.textContent = device.model;
  apps = [];
  renderApps();
  $('#frida').replaceChildren();
  await Promise.all([loadApps(), loadFrida(), loadHostVersion()]);
}

/** Closes the panel if `isGone` says so for the device it shows. */
export function closeTools(isGone: (serial: string) => boolean = () => true) {
  if (serial === undefined || !isGone(serial)) return;
  serial = undefined;
  panel.hidden = true;
}

function show(message: string, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

/** Runs an action with the panel's buttons disabled. Returns undefined if it failed. */
async function attempt<T>(progress: string, done: string, action: () => Promise<T>): Promise<T | undefined> {
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>('section button')];
  for (const b of buttons) b.disabled = true;
  show(progress);
  try {
    const result = await action();
    show(done);
    return result;
  } catch (error) {
    show(String(error), true);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

/** Loads something for the current device and drops the answer if the user switched meanwhile. */
async function load<T>(command: string, apply: (result: T) => void) {
  const target = serial;
  try {
    const result = await invoke<T>(command, { serial: target });
    if (serial === target) apply(result);
  } catch (error) {
    show(String(error), true);
  }
}

const loadApps = () => load<App[]>('list_apps', (result) => {
  apps = result;
  renderApps();
});

async function loadHostVersion() {
  const version = await invoke<string | null>('frida_host_version');
  $('#frida-host').textContent = version
    ? `Frida trên máy tính: ${version}. Nên dùng server cùng phiên bản.`
    : 'Không tìm thấy lệnh frida trên máy tính.';
  installForm.querySelector('input')!.defaultValue = version ?? '';
}

function row(title: string, detail: string, actions: [label: string, run: () => void][]) {
  const item = document.createElement('li');
  const name = document.createElement('strong');
  name.textContent = title;
  const info = document.createElement('small');
  info.textContent = detail;
  const buttons = document.createElement('div');
  buttons.className = 'actions';
  for (const [label, run] of actions) {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = run;
    buttons.append(button);
  }
  item.append(name, info, buttons);
  return item;
}

const loadFrida = () => load<FridaStatus>('frida_status', ({ installed, running }) => {
  const act = async (progress: string, done: string, command: string, args: object) => {
    await attempt(progress, done, () => invoke(command, { serial, ...args }));
    await loadFrida();
  };
  const items = running.map(({ pid, name }) => row(name, `đang chạy · PID ${pid}`, [
    ['Dừng', () => act('Đang dừng frida-server…', 'Đã dừng frida-server.', 'frida_kill', { pid })],
  ]));
  for (const file of installed) {
    if (running.some(({ name }) => name === file)) continue;
    items.push(row(file, 'đã cài', running.length > 0 ? [] : [
      ['Chạy', () => act('Đang chạy frida-server…', 'frida-server đang chạy.', 'frida_start', { file })],
    ]));
  }
  if (items.length === 0) items.push(row('Chưa có frida-server', 'trong /data/local/tmp', []));
  $('#frida').replaceChildren(...items);
});

function renderApps() {
  const text = filter.value.trim().toLowerCase();
  const shown = apps.filter((app) =>
    (app.user || withSystem.checked) && (app.pids.length > 0 || !onlyRunning.checked) && app.package.toLowerCase().includes(text));
  $('#apps').replaceChildren(...shown.map((app) => {
    const state = app.pids.length > 0 ? `PID ${app.pids.join(', ')}` : 'không chạy';
    const on = (progress: string, done: string, command: string) => async () => {
      if (await attempt(progress, done, async () => {
        await invoke(command, { serial, package: app.package });
        return true;
      })) await loadApps();
    };
    const item = row(app.package, app.foreground ? `${state} · đang hiển thị` : state, [
      ['Chép tên', () => void attempt('', `Đã chép ${app.package}`, () => navigator.clipboard.writeText(app.package))],
      ['Mở', on('Đang mở app…', 'Đã mở app.', 'launch_app')],
      ...(app.pids.length > 0 ? [['Dừng', on('Đang dừng app…', 'Đã dừng app.', 'stop_app')] as [string, () => void]] : []),
    ]);
    item.classList.toggle('foreground', app.foreground);
    return item;
  }));
}

filter.oninput = onlyRunning.onchange = withSystem.onchange = renderApps;
$('#tools-close').onclick = () => closeTools();
$('#tools-refresh').onclick = () => void Promise.all([loadApps(), loadFrida()]);
installForm.onsubmit = async (event) => {
  event.preventDefault();
  const version = new FormData(installForm).get('version');
  const file = await attempt('Đang tải và cài frida-server, có thể mất vài phút…', '',
    () => invoke<string>('frida_install', { serial, version }));
  if (file) show(`Đã cài ${file}.`);
  await loadFrida();
};
