import { invoke } from '@tauri-apps/api/core';
import { withNotice } from './notice.ts';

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

export interface ToolDevice {
  serial: string;
  model: string;
}

type ToolTab = 'apps' | 'frida';
type RowAction = [label: string, run: () => void, worksWhileBusy?: boolean];

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const targets = [$<HTMLSelectElement>('#apps-target'), $<HTMLSelectElement>('#frida-target')];
const filter = $<HTMLInputElement>('#app-filter');
const onlyRunning = $<HTMLInputElement>('#app-running');
const withSystem = $<HTMLInputElement>('#app-system');
const installForm = $<HTMLFormElement>('#frida-install');
const versionInput = installForm.querySelector('input')!;
const host = $('#frida-host');

let devices: ToolDevice[] = [];
let target: ToolDevice | undefined;
let activeTab: ToolTab | undefined;
let apps: App[] | undefined;
let loadId = 0;
let renderedOptions = '';
const busy = new Set<string>();
export const toolBusyChanges = new EventTarget();
export const isToolBusy = (serial: string) => busy.has(serial);

export const readApps = (serial: string) => invoke<App[]>('list_apps', { serial });
export const readFrida = (serial: string) => Promise.all([
  invoke<FridaStatus>('frida_status', { serial }),
  invoke<string | null>('frida_host_version'),
]);
export const fridaMatches = (name: string, version: string) => name.startsWith(`frida-server-${version}-`);

const connectedTarget = () => devices.find((device) => device.serial === target?.serial);

function syncTargets() {
  const options = devices.map(({ serial, model }) => [serial, `${model} · ${serial}`]);
  if (target && !connectedTarget()) options.unshift([target.serial, `${target.model} · ${target.serial} (đã ngắt)`]);
  if (!options.length) options.push(['', 'Chọn thiết bị']);

  const state = JSON.stringify(options);
  for (const select of targets) {
    if (state !== renderedOptions) {
      select.replaceChildren(...options.map(([serial, label]) => {
        const option = document.createElement('option');
        option.value = serial;
        option.textContent = label;
        return option;
      }));
    }
    const selected = target?.serial ?? '';
    if (select.value !== selected) select.value = selected;
    select.disabled = devices.length === 0;
  }
  renderedOptions = state;
}

export function setToolDevices(ready: ToolDevice[]) {
  const previous = target?.serial;
  const wasConnected = Boolean(connectedTarget());
  const hadDevices = devices.length > 0;
  devices = ready;
  target = connectedTarget() ?? target ?? devices[0];
  syncTargets();
  const connected = Boolean(connectedTarget());
  if (previous !== target?.serial || wasConnected !== connected || (!connected && hadDevices !== (ready.length > 0))) {
    void loadActive();
  }
}

export function setToolTarget(serial: string) {
  if (target?.serial === serial) return;
  const device = devices.find((d) => d.serial === serial);
  if (!device) return;
  target = device;
  syncTargets();
  void loadActive();
}

export function showToolTab(tab: ToolTab | undefined) {
  if (activeTab === tab) return;
  activeTab = tab;
  syncTargets();
  void loadActive();
}

function updateControls(tab: ToolTab) {
  const device = connectedTarget();
  const locked = !device || busy.has(device.serial);
  for (const button of document.querySelectorAll<HTMLButtonElement>(`#tab-${tab} [data-device-action]`)) {
    button.disabled = locked;
  }
  if (tab === 'frida') versionInput.disabled = !device;
}

function showState(tab: ToolTab, message = '', action?: 'devices' | 'retry' | 'clear') {
  const state = $(`#${tab}-state`);
  const text = state.querySelector('p')!;
  text.textContent = message;
  text.classList.toggle('error', action === 'retry');
  state.querySelector<HTMLElement>('[data-go-devices]')!.hidden = action !== 'devices';
  $(`#${tab}-retry`).hidden = action !== 'retry';
  if (tab === 'apps') $('#clear-app-filter').hidden = action !== 'clear';
}

async function loadActive() {
  // A serial can be selected again while an earlier request is still in flight.
  const id = ++loadId;
  const tab = activeTab;
  if (!tab) return;
  const device = connectedTarget();
  apps = undefined;
  $(`#${tab}`).replaceChildren();
  if (tab === 'frida') host.hidden = true;
  updateControls(tab);
  if (!device) {
    const messages = [];
    if (target) messages.push(`${target.model} đã ngắt kết nối`);
    if (devices.length === 0) messages.push('Chưa có thiết bị sẵn sàng');
    showState(tab, messages.join('\n'), 'devices');
    return;
  }

  showState(tab, 'Đang đọc…');
  try {
    const { serial } = device;
    if (tab === 'apps') {
      const result = await readApps(serial);
      if (id !== loadId) return;
      apps = result;
      renderApps();
    } else {
      const [status, version] = await readFrida(serial);
      if (id !== loadId) return;
      renderFrida(status, version);
    }
    updateControls(tab);
  } catch (error) {
    if (id === loadId) showState(tab, String(error) || 'Không đọc được dữ liệu.', 'retry');
  }
}

type ToolAction = (serial: string) => Promise<string | void>;

function act(tab: ToolTab, progress: string, action: ToolAction) {
  const device = connectedTarget();
  if (activeTab === tab && device) void actOnToolDevice(device, progress, action);
}

export async function actOnToolDevice({ serial, model }: ToolDevice, progress: string, action: ToolAction) {
  if (busy.has(serial)) return;
  busy.add(serial);
  if (activeTab) updateControls(activeTab);
  toolBusyChanges.dispatchEvent(new CustomEvent('change', { detail: serial }));
  try {
    await withNotice(progress, () => action(serial), model);
  } finally {
    busy.delete(serial);
    if (activeTab && target?.serial === serial) void loadActive();
    toolBusyChanges.dispatchEvent(new CustomEvent('change', { detail: serial }));
  }
}

function row(title: string, detail: string, actions: RowAction[]) {
  const item = document.createElement('li');
  const info = document.createElement('div');
  info.className = 'row-info';
  const name = document.createElement('strong');
  name.textContent = title;
  const description = document.createElement('small');
  description.textContent = detail;
  info.append(name, description);
  const buttons = document.createElement('div');
  buttons.className = 'actions';
  for (const [label, run, worksWhileBusy] of actions) {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = run;
    if (!worksWhileBusy) button.dataset.deviceAction = '';
    buttons.append(button);
  }
  item.append(info, buttons);
  return item;
}

function renderFrida({ installed, running }: FridaStatus, version: string | null) {
  const mismatch = version && running.find(({ name }) => !fridaMatches(name, version));
  host.classList.toggle('warn', Boolean(mismatch));
  host.classList.toggle('accent', Boolean(version && running.length && !mismatch));
  if (mismatch) host.textContent = `Không khớp: máy tính ${version}, thiết bị đang chạy ${mismatch.name}`;
  else if (version && running.length) host.textContent = `Khớp phiên bản ${version}`;
  else if (version) host.textContent = `Frida trên máy tính: ${version}. Nên dùng server cùng phiên bản.`;
  else host.textContent = 'Không tìm thấy lệnh frida trên máy tính.';
  host.hidden = false;
  versionInput.defaultValue = version ?? '';

  const items = running.map(({ pid, name }) => row(name, `đang chạy · PID ${pid}`, [
    ['Dừng', () => act('frida', 'Đang dừng frida-server…', async (serial) => {
      await invoke('frida_kill', { serial, pid });
      return 'Đã dừng frida-server.';
    })],
  ]));
  for (const file of installed) {
    if (running.some(({ name }) => name === file)) continue;
    items.push(row(file, 'đã cài', running.length ? [] : [
      ['Chạy', () => act('frida', 'Đang chạy frida-server…', async (serial) => {
        await invoke('frida_start', { serial, file });
        return 'frida-server đang chạy.';
      })],
    ]));
  }
  $('#frida').replaceChildren(...items);
  showState('frida', items.length ? '' : 'Chưa có frida-server trong /data/local/tmp.');
}

function renderApps() {
  const device = connectedTarget();
  if (activeTab !== 'apps' || !apps || !device) return;
  const text = filter.value.trim().toLowerCase();
  const shown = apps.filter((app) =>
    (app.user || withSystem.checked) && (app.pids.length > 0 || !onlyRunning.checked) && app.package.toLowerCase().includes(text));
  $('#apps').replaceChildren(...shown.map((app) => {
    const state = app.pids.length > 0 ? `PID ${app.pids.join(', ')}` : 'không chạy';
    const on = (progress: string, done: string, command: string) => () => act('apps', progress, async (serial) => {
      await invoke(command, { serial, package: app.package });
      return done;
    });
    const actions: RowAction[] = [
      ['Chép tên', () => void withNotice('', async () => {
        await navigator.clipboard.writeText(app.package);
        return `Đã chép ${app.package}`;
      }, device.model), true],
      ['Mở', on('Đang mở app…', 'Đã mở app.', 'launch_app')],
    ];
    if (app.pids.length > 0) actions.push(['Dừng', on('Đang dừng app…', 'Đã dừng app.', 'stop_app')]);
    const item = row(app.package, app.foreground ? `${state} · đang hiển thị` : state, actions);
    item.classList.toggle('foreground', app.foreground);
    return item;
  }));
  showState('apps', shown.length ? '' : 'Không có app khớp', !shown.length && filter.value ? 'clear' : undefined);
  updateControls('apps');
}

for (const select of targets) select.onchange = () => setToolTarget(select.value);
filter.oninput = onlyRunning.onchange = $('#app-installed').onchange = withSystem.onchange = renderApps;
$('#clear-app-filter').onclick = () => {
  filter.value = '';
  filter.focus();
  renderApps();
};
for (const tab of ['apps', 'frida']) {
  $(`#${tab}-refresh`).onclick = $(`#${tab}-retry`).onclick = () => void loadActive();
}
installForm.onsubmit = (event) => {
  event.preventDefault();
  const version = versionInput.value;
  void act('frida', 'Đang tải và cài frida-server, có thể mất vài phút…',
    (serial) => invoke<string>('frida_install', { serial, version }));
};
