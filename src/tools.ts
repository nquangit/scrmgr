import { Channel, invoke } from '@tauri-apps/api/core';
import { rowMenu } from './menu.ts';
import { reportError, withNotice } from './notice.ts';
import { config, save } from './store.ts';

interface App {
  package: string;
  user: boolean;
  foreground: boolean;
  pids: number[];
}

interface Process {
  pid: number;
  user: string;
  name: string;
}

interface FridaStatus {
  installed: string[];
  running: { pid: number; name: string }[];
}

export interface ToolDevice {
  serial: string;
  model: string;
  id?: string | null;
}

type ToolTab = 'apps' | 'frida';
type RowAction = [label: string, run: () => void, worksWhileBusy?: boolean];

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const targets = [$<HTMLSelectElement>('#apps-target'), $<HTMLSelectElement>('#frida-target'),
  $<HTMLSelectElement>('#log-target'), $<HTMLSelectElement>('#adb-target')];
const filter = $<HTMLInputElement>('#app-filter');
const onlyRunning = $<HTMLInputElement>('#app-running');
const processMode = $<HTMLInputElement>('#app-processes');
const withSystem = $<HTMLInputElement>('#app-system');
const installForm = $<HTMLFormElement>('#frida-install');
const versionInput = installForm.querySelector('input')!;
const host = $('#frida-host');
const projectInput = $<HTMLInputElement>('#project-folder');

let devices: ToolDevice[] = [];
let target: ToolDevice | undefined;
let activeTab: ToolTab | undefined;
let apps: App[] | undefined;
let processes: Process[] | undefined;
let loadId = 0;
let renderedOptions = '';
const busy = new Set<string>();
export const toolBusyChanges = new EventTarget();
/** Asks for the log of an app, as `[device, package]`. */
export const logRequests = new EventTarget();
export const requestLog = (device: ToolDevice, name: string) =>
  logRequests.dispatchEvent(new CustomEvent('open', { detail: [device, name] }));
export const isToolBusy = (serial: string) => busy.has(serial);

export const readApps = (serial: string) => invoke<App[]>('list_apps', { serial });
export const pullApk = (serial: string, name: string) => invoke<string>('pull_apk', { serial, package: name });
export const readFrida = (serial: string) => Promise.all([
  invoke<FridaStatus>('frida_status', { serial }),
  invoke<string | null>('frida_host_version'),
]);
export const fridaMatches = (name: string, version: string) => name.startsWith(`frida-server-${version}-`);

export const connectedTarget = () => devices.find((device) => device.serial === target?.serial);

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
  // The same phone may stay connected over its other connection.
  const same = devices.find((d) => d.id && d.id === target?.id && d.model === target.model);
  target = connectedTarget() ?? same ?? target ?? devices[0];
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
  apps = processes = undefined;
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
    if (tab === 'apps' && processMode.checked) {
      const result = await invoke<Process[]>('list_processes', { serial });
      if (id !== loadId) return;
      processes = result;
      renderProcesses();
    } else if (tab === 'apps') {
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

type ToolAction = (serial: string, update: (message: string) => void) => Promise<string | void>;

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
    await withNotice(progress, (update) => action(serial, update), model);
  } finally {
    busy.delete(serial);
    if (activeTab && target?.serial === serial) void loadActive();
    toolBusyChanges.dispatchEvent(new CustomEvent('change', { detail: serial }));
  }
}

function row(title: string, detail: string, actions: RowAction[], more: RowAction[] = []) {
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
  const add = (parent: HTMLElement, [label, run, worksWhileBusy]: RowAction) => {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = run;
    if (!worksWhileBusy) button.dataset.deviceAction = '';
    parent.append(button);
  };
  for (const action of actions) add(buttons, action);
  if (more.length) {
    const { menu, items } = rowMenu(`Thao tác khác cho ${title}`);
    for (const [label, run, worksWhileBusy] of more) {
      add(items, [label, () => {
        menu.open = false;
        run();
      }, worksWhileBusy]);
    }
    buttons.append(menu);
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

function showProjects() {
  projectInput.value = config.projects[0] ?? '';
  $('#project-folders').replaceChildren(...config.projects.map((folder) => new Option(folder, folder)));
}

/** Runs the Frida project in a terminal window, on a running app or on a fresh start of it. */
function runProject(app: App, attach: boolean) {
  // Explorer's "Copy as path" adds quotes.
  const project = projectInput.value.trim().replace(/^"(.*)"$/, '$1');
  if (!project) {
    reportError('Chưa có project Frida. Hãy nhập thư mục project ở tab Frida.');
    return;
  }
  act('apps', 'Đang mở project Frida…', async (serial) => {
    await invoke('frida_run_project', { serial, package: app.package, attach, project });
    config.projects = [project, ...config.projects.filter((folder) => folder !== project)].slice(0, 10);
    save();
    showProjects();
    return `Đã mở terminal chạy project Frida với ${app.package}.`;
  });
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
    const actions: RowAction[] = [['Mở', on('Đang mở app…', 'Đã mở app.', 'launch_app')]];
    if (app.pids.length > 0) actions.push(['Dừng', on('Đang dừng app…', 'Đã dừng app.', 'stop_app')]);
    const bypass = (label: string, script: string): RowAction => [`${label} (mở lại app)`, () =>
      act('apps', `Đang mở ${label}…`, async (serial) => {
        await invoke('frida_run_bypass', { serial, package: app.package, script });
        return `Đã mở terminal: ${label} với ${app.package}. Đóng cửa sổ đó là hết bypass.`;
      })];
    const more: RowAction[] = [
      ['Chạy project Frida (mở lại app)', () => runProject(app, false)],
      bypass('Bypass SSL pinning', 'bypass-ssl'),
      bypass('Bypass root', 'bypass-root'),
      bypass('Bypass SSL pinning và root', 'bypass-ssl-root'),
      ['Xem log', () => requestLog(device, app.package), true],
      ['Lấy dữ liệu app (cần root)', () => act('apps', 'Đang lấy dữ liệu app…', (serial) => invoke<string>('pull_data', { serial, package: app.package }))],
      ['Lấy APK', () => act('apps', 'Đang lấy APK…', (serial) => pullApk(serial, app.package))],
      ['Chép tên', () => void withNotice('', async () => {
        await navigator.clipboard.writeText(app.package);
        return `Đã chép ${app.package}`;
      }, device.model), true],
    ];
    if (app.pids.length > 0) more.splice(1, 0, ['Gắn project Frida vào app', () => runProject(app, true)]);
    const item = row(app.package, app.foreground ? `${state} · đang hiển thị` : state, actions, more);
    item.classList.toggle('foreground', app.foreground);
    return item;
  }));
  showState('apps', shown.length ? '' : 'Không có app khớp', !shown.length && filter.value ? 'clear' : undefined);
  updateControls('apps');
}

function renderProcesses() {
  if (activeTab !== 'apps' || !processes || !connectedTarget()) return;
  const text = filter.value.trim().toLowerCase();
  const shown = processes.filter(({ pid, user, name }) => `${pid} ${user} ${name}`.toLowerCase().includes(text));
  $('#apps').replaceChildren(...shown.map(({ pid, user, name }) => row(name, `PID ${pid} · ${user}`, [
    ['Dừng', () => {
      // Android restarts when some of its own processes end. Apps run as u0_a123.
      if (!/^u\d+_/.test(user) && !confirm(`${name} là tiến trình của hệ thống. Dừng nó có thể làm điện thoại khởi động lại. Vẫn dừng?`)) return;
      act('apps', 'Đang dừng tiến trình…', async (serial) => {
        await invoke('kill_process', { serial, pid, name });
        return `Đã dừng ${name}.`;
      });
    }],
  ])));
  showState('apps', shown.length ? '' : 'Không có tiến trình khớp', !shown.length && filter.value ? 'clear' : undefined);
  updateControls('apps');
}

const renderList = () => (processMode.checked ? renderProcesses() : renderApps());
function changeMode() {
  const label = processMode.checked ? 'Lọc theo tên, PID hoặc user' : 'Lọc theo package';
  filter.placeholder = label;
  filter.setAttribute('aria-label', label);
  withSystem.closest('label')!.hidden = processMode.checked;
  if (processMode.checked ? processes : apps) renderList();
  else void loadActive();
}

showProjects();
for (const select of targets) select.onchange = () => setToolTarget(select.value);
filter.oninput = withSystem.onchange = renderList;
onlyRunning.onchange = $('#app-installed').onchange = processMode.onchange = changeMode;
$('#clear-app-filter').onclick = () => {
  filter.value = '';
  filter.focus();
  renderList();
};
for (const tab of ['apps', 'frida']) {
  $(`#${tab}-refresh`).onclick = $(`#${tab}-retry`).onclick = () => void loadActive();
}
$<HTMLFormElement>('#sms').onsubmit = (event) => {
  event.preventDefault();
  const { from, text } = Object.fromEntries(new FormData(event.target as HTMLFormElement));
  void act('frida', 'Đang gửi SMS giả…', async (serial) => {
    await invoke('send_sms', { serial, from, text });
    return `Đã chuyển SMS giả từ ${from} cho điện thoại.`;
  });
};
installForm.onsubmit = (event) => {
  event.preventDefault();
  const version = versionInput.value;
  void act('frida', 'Đang tải và cài frida-server, có thể mất vài phút…',
    (serial, update) => invoke<string>('frida_install', {
      serial, version,
      progress: new Channel<number>((percent) => update(percent < 100 ? `Đang tải frida-server… ${percent}%` : 'Đang cài frida-server…')),
    }));
};
