import { Channel, invoke } from '@tauri-apps/api/core';
import { arrowKeys } from './arrows.ts';
import { ask } from './ask.ts';
import { deviceStateSerial, type MergedDevice } from './devices.ts';
import { syncList } from './list.ts';
import { rowMenu } from './menu.ts';
import { flash, wait } from './motion.ts';
import { addActivity, reportError, withNotice } from './notice.ts';
import type { Command } from './palette.ts';
import { fridaMatches } from './project.ts';
import { config, save } from './store.ts';

export { fridaMatches };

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
type RowAction = [label: string, run: () => unknown, worksWhileBusy?: boolean];

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const targets = [$<HTMLSelectElement>('#device-target'), $<HTMLSelectElement>('#frida-target'),
  $<HTMLSelectElement>('#log-target'), $<HTMLSelectElement>('#adb-target')];
const filter = $<HTMLInputElement>('#app-filter');
const processMode = $<HTMLInputElement>('#app-processes');
const withSystem = $<HTMLInputElement>('#app-system');
const installForm = $<HTMLFormElement>('#frida-install');
const versionInput = installForm.querySelector('input')!;
const host = $('#frida-host');
const fridaSections = document.querySelectorAll<HTMLInputElement>('input[name="frida-section"]');
const fridaTarget = $('#frida-target').closest('label')!;
const fridaRefresh = $<HTMLButtonElement>('#frida-refresh');
const fridaOther = $('#frida-other');
const fridaOtherList = fridaOther.querySelector('ul')!;

let devices: MergedDevice[] = [];
let connectionSerials = new Set<string>();
let target: MergedDevice | undefined;
let activeTab: ToolTab | undefined;
let fridaSection = 'server';
let apps: App[] | undefined;
let appNames: Map<string, string> | undefined;
/** Keeps a row in its place when its app is opened or stopped. */
let appOrder: Map<string, number> | undefined;
const appNamesBySerial = new Map<string, Promise<Map<string, string> | undefined>>();
let processes: Process[] | undefined;
let loadId = 0;
/** What the list on screen shows. The same is read again without clearing it. */
let shownKey: string | undefined;
/** The button that lost the focus when it was disabled. */
let lockedFocus: HTMLElement | undefined;
let renderedOptions = '';
const busy = new Set<string>();
export const toolBusyChanges = new EventTarget();
export const targetChanges = new EventTarget();
/** Asks for the log of an app, as `[device, package]`. */
export const logRequests = new EventTarget();
export const projectRequests = new EventTarget();
export const fridaSectionChanges = new EventTarget();
export const isProjectSection = () => fridaSection === 'project';
export const requestLog = (device: ToolDevice, name: string) =>
  logRequests.dispatchEvent(new CustomEvent('open', { detail: [device, name] }));
export const isToolBusy = (serial: string) => busy.has(serial);

export const readApps = (serial: string) => invoke<App[]>('list_apps', { serial });
export function readAppNames({ serial, model }: ToolDevice) {
  const cached = appNamesBySerial.get(serial);
  if (cached) return cached;

  const request = invoke<Record<string, string>>('list_app_names', { serial }).then((names) => {
    if (appNamesBySerial.get(serial) === request) return new Map(Object.entries(names));
  }, (error) => {
    if (appNamesBySerial.get(serial) === request) {
      appNamesBySerial.delete(serial);
      addActivity(String(error) || 'Không đọc được tên app.', 'error', model);
    }
    return undefined;
  });
  appNamesBySerial.set(serial, request);
  return request;
}

export function invalidateAppNames(serial: string) {
  appNamesBySerial.delete(serial);
  const device = devices.find((d) => d.serial === serial || d.others?.some((other) => other.serial === serial));
  if (!device) return;
  appNamesBySerial.delete(device.serial);
  for (const other of device.others ?? []) appNamesBySerial.delete(other.serial);
}

export const pullApk = (serial: string, name: string) => invoke<string>('pull_apk', { serial, package: name });
export const readFridaStatus = (serial: string) => invoke<FridaStatus>('frida_status', { serial });
export const readFridaHostVersion = () => invoke<string | null>('frida_host_version');
export const readFrida = (serial: string) => Promise.all([readFridaStatus(serial), readFridaHostVersion()]);
export const installFrida = (serial: string, version: string, update: (message: string) => void) =>
  invoke<{ file: string; message: string }>('frida_install', {
    serial, version,
    progress: new Channel<number>((percent) => update(percent < 100 ? `Đang tải frida-server… ${percent}%` : 'Đang cài frida-server…')),
  });

export async function installMatchingFrida(serial: string, version: string, update: (message: string) => void) {
  const { running } = await readFridaStatus(serial);
  for (const { pid, name } of running) {
    if (!fridaMatches(name, version)) await invoke('frida_kill', { serial, pid });
  }
  const { file, message } = await installFrida(serial, version, update);
  if (!running.some(({ name }) => fridaMatches(name, version))) {
    await invoke('frida_start', { serial, file });
  }
  return `${message} frida-server ${version} đang chạy.`;
}

export const connectedTarget = () => devices.find((device) => device.serial === target?.serial);
export const rememberedTarget = () => target;

export function stateForTarget<T>(states: Map<string, { device: ToolDevice; state: T }>, create: () => T) {
  const device = rememberedTarget();
  if (!device) return;
  const serial = deviceStateSerial(device, Array.from(states.values(), (item) => item.device), connectionSerials);
  const previous = serial === undefined ? undefined : states.get(serial);
  const state = previous?.state ?? create();
  if (serial !== undefined && serial !== device.serial) states.delete(serial);
  const identity = !device.id && previous?.device.model === device.model ? previous.device : device;
  states.set(device.serial, { device: identity, state });
  return state;
}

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

export function setToolDevices(ready: MergedDevice[], connections: ToolDevice[]) {
  const live = new Set(connections.map(({ serial }) => serial));
  for (const serial of appNamesBySerial.keys()) {
    if (!live.has(serial)) appNamesBySerial.delete(serial);
  }
  const previous = target;
  const wasConnected = Boolean(connectedTarget());
  const hadDevices = devices.length > 0;
  const known = new Set(devices.filter(({ id }) => id).map(({ serial }) => serial));
  devices = ready;
  if (previous) {
    const aliases = [previous.serial, ...(previous.others ?? []).map(({ serial }) => serial)];
    // A new connection can be ready before its phone identity has been read.
    const same = deviceStateSerial(previous, devices, known);
    target = connectedTarget() ?? devices.find((device) => aliases.includes(device.serial)
      || device.others?.some(({ serial }) => aliases.includes(serial)))
      ?? devices.find(({ serial }) => serial === same) ?? previous;
    if (!target.id && target.serial === previous.serial && target.model === previous.model && previous.id) {
      target = { ...target, id: previous.id };
    }
  } else target = devices[0];
  connectionSerials = live;
  syncTargets();
  const connected = Boolean(connectedTarget());
  if (previous?.serial !== target?.serial || wasConnected !== connected || (!connected && hadDevices !== (ready.length > 0))) void loadActive();
  if (wasConnected !== connected || JSON.stringify(previous) !== JSON.stringify(target)) {
    targetChanges.dispatchEvent(new Event('change'));
  }
}

export function setToolTarget(serial: string) {
  if (target?.serial === serial) return;
  const device = devices.find((d) => d.serial === serial);
  if (!device) return;
  target = device;
  syncTargets();
  void loadActive();
  targetChanges.dispatchEvent(new Event('change'));
}

export function showToolTab(tab: ToolTab | undefined) {
  if (activeTab === tab) return;
  activeTab = tab;
  syncTargets();
  void loadActive();
}

export function selectFridaSection(section: string) {
  if (fridaSection === section) return;
  fridaSection = section;
  for (const radio of fridaSections) {
    radio.checked = radio.value === section;
    $(`#frida-${radio.value}`).hidden = !radio.checked;
  }
  $('#frida-tools').hidden = fridaTarget.hidden = isProjectSection();
  updateControls('frida');
  fridaSectionChanges.dispatchEvent(new Event('change'));
  if (activeTab === 'frida') void loadActive();
}

function updateControls(tab: ToolTab) {
  const device = connectedTarget();
  const locked = !device || busy.has(device.serial);
  const focused = document.activeElement;
  if (locked && focused instanceof HTMLElement && focused.closest(`#tab-${tab} [data-device-action]`)) lockedFocus = focused;
  for (const button of document.querySelectorAll<HTMLButtonElement>(`#tab-${tab} [data-device-action]`)) {
    button.disabled = locked;
  }
  if (tab === 'frida') {
    versionInput.disabled = !device;
    fridaRefresh.disabled = !isProjectSection() && locked;
  }
  if (locked || !lockedFocus) return;
  if (document.activeElement === document.body) {
    (lockedFocus.closest('details')?.querySelector('summary') ?? lockedFocus).focus({ preventScroll: true });
  }
  lockedFocus = undefined;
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
  if (!tab || (tab === 'frida' && isProjectSection())) return;
  const device = connectedTarget();
  const list = $(`#${tab}`);
  const key = device && `${device.serial} ${tab} ${processMode.checked}`;
  const clear = () => {
    shownKey = undefined;
    apps = processes = undefined;
    appNames = appOrder = undefined;
    list.replaceChildren();
    if (tab === 'frida') {
      host.hidden = true;
      fridaOther.hidden = true;
      fridaOtherList.replaceChildren();
    }
  };
  const isNew = !key || key !== shownKey;
  if (isNew) clear();
  list.ariaBusy = String(Boolean(device));
  updateControls(tab);
  if (!device) {
    const messages = [];
    if (target) messages.push(`${target.model} đã ngắt kết nối`);
    if (devices.length === 0) messages.push('Chưa có thiết bị sẵn sàng');
    showState(tab, messages.join('\n'), 'devices');
    return;
  }

  if (isNew) showState(tab, 'Đang đọc…');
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
      void readAppNames(device).then((names) => {
        if (id !== loadId || !names) return;
        appNames = names;
        renderApps();
      });
    } else {
      const [status, version] = await readFrida(serial);
      if (id !== loadId) return;
      renderFrida(status, version);
    }
    shownKey = key;
    list.ariaBusy = 'false';
    updateControls(tab);
  } catch (error) {
    if (id !== loadId) return;
    clear();
    list.ariaBusy = 'false';
    showState(tab, String(error) || 'Không đọc được dữ liệu.', 'retry');
  }
}

export type ToolAction = (serial: string, update: (message: string) => void) => Promise<string | void>;

function act(tab: ToolTab, progress: string, action: ToolAction) {
  const device = connectedTarget();
  if (activeTab === tab && device) return actOnToolDevice(device, progress, action);
}

export async function withToolDeviceLock(serials: readonly string[], action: () => Promise<void>) {
  if (serials.some(isToolBusy)) return false;
  for (const serial of serials) busy.add(serial);
  try {
    if (activeTab) updateControls(activeTab);
    for (const serial of serials) toolBusyChanges.dispatchEvent(new CustomEvent('change', { detail: serial }));
    await action();
  } finally {
    for (const serial of serials) {
      busy.delete(serial);
      toolBusyChanges.dispatchEvent(new CustomEvent('change', { detail: serial }));
    }
    if (activeTab && target && serials.includes(target.serial)) void loadActive();
  }
  return true;
}

export async function actOnToolDevice({ serial, model }: ToolDevice, progress: string, action: ToolAction) {
  await withToolDeviceLock([serial], async () => {
    await withNotice(progress, (update) => action(serial, update), model);
  });
}

function row(title: string, detail: string, actions: RowAction[], more: RowAction[] = [], menuTitle = title) {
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
    button.onclick = () => void wait(button, run());
    if (!worksWhileBusy) button.dataset.deviceAction = '';
    parent.append(button);
  };
  for (const action of actions) add(buttons, action);
  if (more.length) {
    const { menu, items } = rowMenu(`Thao tác khác cho ${menuTitle}`);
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
  const other: HTMLElement[] = [];
  for (const file of installed) {
    if (running.some(({ name }) => name === file)) continue;
    const item = row(file, 'đã cài', running.length ? [] : [
      ['Chạy', () => act('frida', 'Đang chạy frida-server…', async (serial) => {
        await invoke('frida_start', { serial, file });
        return 'frida-server đang chạy.';
      })],
    ]);
    const main = version ? fridaMatches(file, version) : !running.length;
    (main ? items : other).push(item);
  }
  $('#frida').replaceChildren(...items);
  fridaOther.querySelector('summary')!.textContent = `${other.length} bản khác trên máy`;
  fridaOtherList.replaceChildren(...other);
  fridaOther.hidden = other.length === 0;
  showState('frida', items.length ? '' : other.length
    ? `Chưa có bản khớp ${version}. Hãy tải và cài, hoặc chạy một bản khác bên dưới.`
    : 'Chưa có frida-server trong /data/local/tmp.');
}

/** Opens or stops an app. */
const appAction = (command: 'launch_app' | 'stop_app', name: string): ToolAction => async (serial) => {
  await invoke(command, { serial, package: name });
  if (connectedTarget()?.serial === serial) {
    flash(Array.from($('#apps').children).find((item) => (item as HTMLElement).dataset.key === name));
  }
  return command === 'launch_app' ? 'Đã mở app.' : 'Đã dừng app.';
};
const openProject = (device: ToolDevice, name: string) =>
  projectRequests.dispatchEvent(new CustomEvent('open', { detail: [device, name] }));
const rank = (app: App) => app.foreground ? 0 : app.pids.length ? 1 : 2;

/** What the command palette offers for each app, first by package and then again by name. */
export async function loadAppCommands(device: MergedDevice, show: (commands: Command[]) => void) {
  const { serial, model } = device;
  const apps = await readApps(serial).catch((error) => { throw `${model}: ${error}`; });
  apps.sort((a, b) => Number(b.user) - Number(a.user) || rank(a) - rank(b));
  const act = (progress: string, command: 'launch_app' | 'stop_app', name: string) => () => {
    if (isToolBusy(serial)) reportError('Thiết bị đang bận.', model);
    else void actOnToolDevice(device, progress, appAction(command, name));
  };
  const list = (names?: Map<string, string>) => show(apps.flatMap((app): Command[] => {
    const name = names?.get(app.package);
    const command = (action: string, run: () => unknown): Command =>
      ({ group: 'App', name: name ?? app.package, action, detail: name && app.package, device, run });
    return [
      command('mở trong Project', () => openProject(device, app.package)),
      command('mở app', act('Đang mở app…', 'launch_app', app.package)),
      ...app.pids.length ? [command('dừng app', act('Đang dừng app…', 'stop_app', app.package))] : [],
      command('xem log', () => requestLog(device, app.package)),
    ];
  }));
  list();
  const names = await readAppNames(device);
  if (names) list(names);
}

function appRow(device: MergedDevice, app: App) {
  const bypass = (label: string, script: string): RowAction => [`${label} (mở lại app)`, () =>
    act('apps', `Đang mở ${label}…`, async (serial) => {
      await invoke('frida_run_bypass', { serial, package: app.package, script });
      return `Đã mở terminal: ${label} với ${app.package}. Đóng cửa sổ đó là hết bypass.`;
    })];
  return row('', '', [
    ['Mở', () => act('apps', 'Đang mở app…', appAction('launch_app', app.package))],
    ['Dừng', () => act('apps', 'Đang dừng app…', appAction('stop_app', app.package))],
  ], [
    ['Chạy project Frida…', () => openProject(device, app.package), true],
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
  ], app.package);
}

/** Rows are kept while the same list is read again, so their buttons must not depend on what may change. */
function syncRows<T>(entries: T[], key: (entry: T) => string, create: (entry: T) => HTMLElement, update?: (node: HTMLElement, entry: T) => void) {
  syncList($('#apps'), entries, key, () => document.createElement('li'), (node, entry) => {
    if (!node.firstChild) node.append(...create(entry).childNodes);
    update?.(node, entry);
  });
}

function renderApps() {
  const device = connectedTarget();
  if (activeTab !== 'apps' || !apps || !device) return;
  const text = filter.value.trim().toLowerCase();
  appOrder ??= new Map([...apps].sort((a, b) => rank(a) - rank(b)).map((app, i) => [app.package, i]));
  const order = (app: App) => appOrder!.get(app.package) ?? Infinity;
  // A search covers every app, those of the system last.
  const shown = (text
    ? apps.filter((app) => app.package.toLowerCase().includes(text) || appNames?.get(app.package)?.toLowerCase().includes(text))
    : apps.filter((app) => app.user || withSystem.checked))
    .sort((a, b) => (text ? Number(b.user) - Number(a.user) : 0) || order(a) - order(b) || 0);
  syncRows(shown, (app) => app.package, (app) => appRow(device, app), (item, app) => {
    const name = appNames?.get(app.package);
    const state = app.pids.length > 0 && `PID ${app.pids.join(', ')}`;
    item.querySelector('strong')!.textContent = name ?? app.package;
    const detail = item.querySelector('small')!;
    detail.textContent = [name && app.package, state, app.foreground && 'đang hiển thị'].filter(Boolean).join(' · ');
    detail.title = detail.textContent;
    item.classList.toggle('running', app.pids.length > 0);
    const [open, stop] = item.querySelectorAll<HTMLButtonElement>('.actions > button');
    if (!app.pids.length && document.activeElement === stop) open.focus({ preventScroll: true });
    stop.hidden = !app.pids.length;
    item.classList.toggle('foreground', app.foreground);
  });
  showState('apps', shown.length ? '' : filter.value ? 'Không có app khớp' : 'Chưa có app nào do người dùng cài', !shown.length && filter.value ? 'clear' : undefined);
  updateControls('apps');
}

function renderProcesses() {
  if (activeTab !== 'apps' || !processes || !connectedTarget()) return;
  const text = filter.value.trim().toLowerCase();
  const shown = processes.filter(({ pid, user, name }) => `${pid} ${user} ${name}`.toLowerCase().includes(text));
  syncRows(shown, ({ pid, name }) => `${pid} ${name}`, ({ pid, user, name }) => row(name, `PID ${pid} · ${user}`, [
    ['Dừng', async () => {
      const device = connectedTarget();
      if (!device) return;
      // Android restarts when some of its own processes end. Apps run as u0_a123.
      if (!/^u\d+_/.test(user) && !await ask(`Dừng ${name}?`, 'Dừng', 'Đây là tiến trình của hệ thống. Dừng nó có thể làm điện thoại khởi động lại.')) return;
      void actOnToolDevice(device, 'Đang dừng tiến trình…', async (serial) => {
        await invoke('kill_process', { serial, pid, name });
        return `Đã dừng ${name}.`;
      });
    }],
  ]));
  showState('apps', shown.length ? '' : 'Không có tiến trình khớp', !shown.length && filter.value ? 'clear' : undefined);
  updateControls('apps');
}

const renderList = () => (processMode.checked ? renderProcesses() : renderApps());
function changeMode() {
  const label = processMode.checked ? 'Lọc theo tên, PID hoặc user' : 'Tìm app hoặc package';
  filter.placeholder = label;
  filter.setAttribute('aria-label', label);
  withSystem.closest('label')!.hidden = processMode.checked;
  if (processMode.checked ? processes : apps) renderList();
  else void loadActive();
}

for (const select of targets) select.onchange = () => setToolTarget(select.value);
for (const radio of fridaSections) radio.onchange = () => {
  config.fridaSection = radio.value;
  save();
  selectFridaSection(radio.value);
};
arrowKeys($('#apps'), filter);
filter.oninput = withSystem.onchange = renderList;
$('#app-installed').onchange = processMode.onchange = changeMode;
$('#clear-app-filter').onclick = () => {
  filter.value = '';
  filter.focus();
  renderList();
};
for (const control of ['apps-retry', 'frida-retry']) {
  $(`#${control}`).onclick = () => void loadActive();
}
fridaRefresh.onclick = () => { if (!isProjectSection()) void loadActive(); };
$('#apps-refresh').onclick = () => {
  const device = connectedTarget();
  if (device) invalidateAppNames(device.serial);
  appOrder = undefined;
  void loadActive();
};
$<HTMLFormElement>('#sms').onsubmit = (event) => {
  event.preventDefault();
  const { from, text } = Object.fromEntries(new FormData(event.target as HTMLFormElement));
  void wait((event.target as HTMLFormElement).querySelector('button')!, act('frida', 'Đang gửi SMS giả…', async (serial) => {
    await invoke('send_sms', { serial, from, text });
    return `Đã chuyển SMS giả từ ${from} cho điện thoại.`;
  }));
};
installForm.onsubmit = (event) => {
  event.preventDefault();
  const version = versionInput.value;
  void wait(installForm.querySelector('button')!, act('frida', 'Đang tải và cài frida-server, có thể mất vài phút…',
    async (serial, update) => (await installFrida(serial, version, update)).message));
};
