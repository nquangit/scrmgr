import { Channel, invoke } from '@tauri-apps/api/core';
import { BORDER, CONTROLS, GAP, HEADER, chromeWidth, fitScreenRows, fitScreens } from './layout.ts';
import { openScreen, qualities, type Screen } from './screen.ts';
import { config, save } from './store.ts';
import { addActivity, reportError, reportPoll, showActionNotice, showForgetNotice, withNotice } from './notice.ts';
import {
  actOnToolDevice, connectedTarget, fridaSectionChanges, isProjectSection, isToolBusy, logRequests, projectRequests,
  readFrida, rememberedTarget, selectFridaSection, setToolDevices, setToolTarget, showToolTab, targetChanges, toolBusyChanges,
  type ToolDevice,
} from './tools.ts';
import { closeDrawer, escapeDrawer, openDeviceDrawer, renderQuickFrida, setDrawerDevices } from './drawer.ts';
import { restoreAdbScroll } from './console.ts';
import { listenForApks } from './install.ts';
import { Broadcast } from './broadcast.ts';
import { deviceSerials, mergeConnections, type Device, type MergedDevice } from './devices.ts';
import { followApp, restoreLogScroll } from './log.ts';
import { setupRunPage } from './run.ts';
import { pickCaFile, readCaFile, setupBulk } from './bulk.ts';

const SAVED = 'saved';
const stateLabels = new Map([
  [SAVED, 'chưa kết nối'],
  ['unauthorized', 'chưa cho phép gỡ lỗi, hãy chấp nhận trên điện thoại'],
  ['offline', 'ngoại tuyến'],
]);

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const stage = $('#screen-stage');
const projectSlot = $('#project-screen-slot');
const screensTab = $('#tab-screens');
const devicePage = $('#tab-device');
const devicePanels = $('#device-panels');
const deviceSlot = $('#device-screen-slot');
const screenToggle = $<HTMLButtonElement>('#device-screen-toggle');
const hiddenPins = new Set<string>();
const main = $('main');
const grid = $('#screens');
const choices = $('#screen-choices');
const badge = $('#screen-count');
const tabs = ['screens', 'devices', 'frida', 'log', 'adb', 'changelog'] as const;
const deviceTabs = ['overview', 'apps', 'frida', 'log', 'adb'] as const;
type Tab = (typeof tabs)[number];
type DeviceTab = (typeof deviceTabs)[number];
let activeTab: Tab | 'device' = 'devices';
let deviceTab: DeviceTab = 'overview';
let current: string | undefined;
let projectCurrent: string | undefined;
let zoomed = false;
let autoSingle = false;
let renderedChoices = '';

const screens = new Map<string, Screen>();
const busy = new Set<string>();
const broadcast = new Broadcast();
const broadcastButton = $('#broadcast');
const keepAwake = $<HTMLInputElement>('#keep-awake');
const clipboard = $<HTMLInputElement>('#clipboard');
/** They apply to a session when it starts. */
const sessionOptions = [keepAwake, clipboard];
/** Every ready connection, including those merged into one row of `devices`. */
let connections: Device[] = [];
let devices: MergedDevice[] = [];
/** The HTTP proxy of each ready device in `devices`, once it has been read. */
const proxies = new Map<string, { address: string | null; broken: boolean }>();
const proxyReads = new Map<string, symbol>();
let rendered = '';
let refreshQueue = Promise.resolve();

function movePanel(panel: HTMLElement, parent: HTMLElement) {
  // A state-preserving move keeps the canvas's pointer capture across tabs.
  if (panel.parentElement === parent) return;
  if (parent.moveBefore) parent.moveBefore(panel, null);
  else parent.append(panel);
}

const activePanel = () => activeTab === 'device' ? deviceTab : activeTab;
const viewingOverview = () => activeTab === 'device' && deviceTab === 'overview';
const viewingProject = () => activePanel() === 'frida' && isProjectSection();

function updateStage() {
  if (viewingProject()) {
    movePanel(stage, projectSlot);
    $('#frida-refresh').before(broadcastButton);
  } else if (activeTab === 'device') {
    movePanel(stage, deviceSlot);
  } else if (activeTab === 'screens') {
    movePanel(stage, screensTab);
    $('#tab-screens h1').after(broadcastButton);
  }
  layout();
}

function showTab(tab: Tab | 'device', section = deviceTab) {
  if (tab === activeTab && (tab !== 'device' || section === deviceTab)) return;
  const returning = tab === 'devices' && activeTab === 'device' ? rememberedTarget()?.serial : undefined;
  const wasOverview = viewingOverview();
  closeMenus();
  closeDrawer();
  activeTab = tab;
  deviceTab = section;
  const panel = activePanel();
  devicePage.hidden = tab !== 'device';
  for (const name of tabs) {
    if (name === panel && tab !== 'device') movePanel($(`#tab-${name}`), main);
    $(`#tab-${name}`).hidden = name !== panel;
    const button = $(`[data-tab="${name}"]`);
    if (name === (tab === 'device' ? 'devices' : tab)) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  for (const name of deviceTabs) {
    const button = $(`[data-device-tab="${name}"]`);
    if (name === section) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (tab === 'device') {
    if (section !== 'overview' && section !== 'apps') movePanel($(`#tab-${section}`), devicePanels);
    $(`#tab-overview`).hidden = section !== 'overview';
    $(`#tab-apps`).hidden = section !== 'apps';
    $(`[data-device-tab="${section}"]`).focus({ preventScroll: true });
    renderDevicePage();
  } else {
    if (!returning || !focusDeviceControl([returning])) $(`[data-tab="${tab}"]`).focus({ preventScroll: true });
  }
  if (wasOverview && !viewingOverview()) overviewFridaRequest = undefined;
  if (!wasOverview && viewingOverview()) void loadOverviewFrida();
  project.setActive(viewingProject(), tab === 'device');
  updateStage();
  if (panel === 'adb') restoreAdbScroll();
  if (panel === 'log') restoreLogScroll();
  if (tab === 'devices') for (const serial of proxyReads.keys()) void readProxy(serial);
  showToolTab(panel === 'apps' || panel === 'frida' ? panel : undefined);
}

function openDevicePage(serial: string, section: DeviceTab) {
  const device = devices.find((device) => device.state === 'device' && deviceSerials(device).includes(serial));
  if (!device && rememberedTarget()?.serial !== serial) return false;
  setToolTarget(device?.serial ?? serial);
  if (activeTab === 'device' && section === deviceTab) {
    closeMenus();
    closeDrawer();
    $(`[data-device-tab="${section}"]`).focus({ preventScroll: true });
  } else showTab('device', section);
  return true;
}

function openTool(serial: string, tab: 'apps' | 'frida') {
  if (tab === 'frida') selectFridaSection('server');
  openDevicePage(serial, tab);
}

function closeMenus(target?: EventTarget | null, restoreFocus = false) {
  let closed = false;
  for (const menu of document.querySelectorAll<HTMLDetailsElement>('.action-menu[open]')) {
    if (target instanceof Node && menu.contains(target)) continue;
    menu.open = false;
    if (restoreFocus) menu.querySelector('summary')!.focus({ preventScroll: true });
    closed = true;
  }
  return closed;
}

async function withDeviceLock(serials: readonly string[], action: () => Promise<void>) {
  if (serials.some((serial) => busy.has(serial))) return false;
  for (const serial of serials) busy.add(serial);
  try {
    for (const serial of serials) {
      const quality = screens.get(serial)?.element.querySelector('select');
      if (quality) quality.disabled = true;
    }
    render();
    await action();
  } finally {
    try {
      await refresh();
    } finally {
      for (const serial of serials) {
        busy.delete(serial);
        const quality = screens.get(serial)?.element.querySelector('select');
        if (quality) quality.disabled = false;
      }
      render();
    }
  }
  return true;
}

async function onDevice<T>(device: Device, progress: string, done: string | ((result: T) => string) | undefined, action: () => Promise<T>) {
  await withDeviceLock([device.serial], async () => {
    await withNotice(progress, async () => {
      const result = await action();
      return typeof done === 'function' ? done(result) : done ?? (typeof result === 'string' ? result : undefined);
    }, device.model);
  });
}

async function installCa(serial: string, address: string, file?: number[]) {
  const needsReboot = await invoke<boolean>('install_ca', { serial, address, file });
  const message = needsReboot
    ? 'Đã chép CA vào kho chứng chỉ người dùng. CA có hiệu lực sau khi khởi động lại điện thoại.'
    : 'CA này đã có trong kho chứng chỉ người dùng. Nếu app vẫn chưa tin, hãy khởi động lại điện thoại.';
  return { needsReboot, message };
}

async function rebootDevice(serial: string) {
  await invoke('reboot_device', { serial });
  return 'Điện thoại đang khởi động lại.';
}

async function installDeviceCa(device: Device, address: string, file?: File) {
  const { serial, model } = device;
  let installed = false;
  await onDevice(device, 'Đang cài CA…', ({ needsReboot, message }) => {
    installed = needsReboot;
    return message;
  }, async () => installCa(serial, address, file && await readCaFile(file)));
  if (!installed || !confirm(`Khởi động lại ${model} ngay để CA có hiệu lực?`)) return;
  await onDevice(device, 'Đang khởi động lại điện thoại…', undefined, () => rebootDevice(serial));
}

function screenshot(device: Device) {
  let message = '';
  void onDevice(device, 'Đang chụp màn hình…', () => message, async () => {
    message = await invoke<string>('screenshot', { serial: device.serial });
  });
}

/** Opens a screen, in the place of `replaced` if given. */
async function open(device: Device, replaced?: Screen) {
  const { serial } = device;
  const saved = config.devices[serial];
  const screen = await openScreen(serial, {
    quality: saved?.quality && saved.quality in qualities ? saved.quality : 'medium',
    keepAwake: config.keepAwake,
    clipboard: config.clipboard,
    ratio: replaced?.ratio,
    onResize: layout,
    onTools(trigger, fallback) {
      openDeviceDrawer(trigger, device, openTool, fallback);
    },
    onInput(message) {
      const peers = [...screens].filter(([key, other]) => other !== screen && belongsToStage(key)).map(([, other]) => other);
      broadcast.send(message, peers);
    },
    onZoom() {
      selectScreen(serial);
      zoomed = !zoomed;
      layout();
    },
    onMove(before) {
      const elements = screenElements();
      const index = elements.indexOf(screen.element);
      const neighbor = elements[index + (before ? -1 : 1)];
      if (index === -1 || !neighbor) return;
      if (before) neighbor.before(screen.element);
      else neighbor.after(screen.element);
      layout();
      screen.element.querySelector('summary')!.focus({ preventScroll: true });
    },
    onScreenshot: () => screenshot(device),
    onQuality(quality) {
      const settings = config.devices[serial] ?? { model: device.model, wifi: device.wifi };
      config.devices[serial] = { ...settings, quality };
      save();
      void onDevice(device, 'Đang đổi chất lượng…', '', () => open(device, screen));
    },
    onClose(error) {
      screen.element.remove();
      if (screens.get(serial) === screen) screens.delete(serial);
      layout();
      render();
      if (error) reportError(error, device.model);
    },
  });
  screens.set(serial, screen);
  screen.element.querySelector('select')!.disabled = busy.has(serial);
  if (replaced?.element.isConnected) {
    replaced.element.replaceWith(screen.element);
  } else {
    grid.append(screen.element);
  }
  if (!replaced && (zoomed || autoSingle) && belongsToStage(serial)) selectScreen(serial);
  replaced?.setVisible(false);
  replaced?.close();
  layout();
}

async function openDeviceScreen(device: MergedDevice) {
  const group = devices.find((item) => item.serial === device.serial || item.others?.some(({ serial }) => serial === device.serial)) ?? device;
  const connections = [group, ...(group.others ?? [])];
  const shown = connections.find(({ serial }) => screens.has(serial));
  if (shown) return shown.serial;
  if (connections.some(({ serial }) => busy.has(serial))) {
    reportError('Chưa mở được màn hình vì thiết bị đang bận.', device.model);
    return;
  }
  await onDevice(device, 'Đang mở màn hình…', '', () => open(device));
  if (screens.has(device.serial)) return device.serial;
}

const stageInProject = () => stage.parentElement === projectSlot;
const stagePinned = () => stage.parentElement === deviceSlot;
const deviceBusy = (device: MergedDevice) => deviceSerials(device).some((serial) => busy.has(serial));
const pinnedScreen = () => {
  const device = connectedTarget();
  return device && deviceSerials(device).find((serial) => screens.has(serial));
};
const pinHidden = (device: MergedDevice) => deviceSerials(device).some((serial) => hiddenPins.has(serial));

function belongsToStage(serial: string) {
  if (stagePinned()) return !deviceSlot.hidden && pinnedScreen() === serial;
  if (stageInProject()) return viewingProject() && project.includes(serial);
  return activeTab === 'screens';
}

function selectScreen(serial: string | undefined) {
  if (stageInProject()) projectCurrent = serial;
  else if (!stagePinned()) current = serial;
}

function screenElements() {
  return [...grid.querySelectorAll<HTMLElement>('.screen')].filter((element) => belongsToStage(element.dataset.serial!));
}

function renderChoices(elements: HTMLElement[], selected: string | undefined) {
  const names = elements.map((element) => element.getAttribute('aria-label')!);
  const entries = elements.map((element, i) => {
    const serial = element.dataset.serial!;
    const name = names[i];
    const label = names.indexOf(name) === names.lastIndexOf(name) ? name : `${name} (${serial})`;
    return { serial, label };
  });
  const key = JSON.stringify(entries);
  if (key !== renderedChoices) {
    renderedChoices = key;
    choices.replaceChildren(...entries.map(({ serial, label }) => {
      const button = document.createElement('button');
      button.textContent = label;
      button.dataset.serial = serial;
      button.onclick = () => {
        selectScreen(serial);
        layout();
      };
      return button;
    }));
  }
  for (const choice of choices.querySelectorAll('button')) {
    choice.setAttribute('aria-pressed', String(choice.dataset.serial === selected));
  }
}

function layout() {
  badge.textContent = String(screens.size);
  badge.hidden = screens.size === 0;
  const device = connectedTarget();
  const pinAvailable = activeTab === 'device' && !viewingProject() && device;
  const hasScreen = Boolean(pinnedScreen());
  const pinned = pinAvailable && hasScreen && !pinHidden(pinAvailable);
  deviceSlot.hidden = !pinned;
  screenToggle.hidden = !pinAvailable;
  screenToggle.disabled = !hasScreen && Boolean(device && deviceBusy(device));
  screenToggle.textContent = pinned ? 'Ẩn màn hình' : hasScreen ? 'Hiện màn hình' : 'Mở màn hình';
  const elements = screenElements();
  const inProject = stageInProject();
  const empty = $('#no-screens');
  empty.hidden = elements.length > 0;
  empty.querySelector('p')!.textContent = inProject ? 'Màn hình của máy đã chọn mở ở đây khi bấm Chạy.'
    : 'Chọn “Mở màn hình” ở một hoặc nhiều thiết bị để xem và điều khiển tại đây.';
  empty.querySelector('button')!.hidden = inProject;
  if (screens.size < 2) zoomed = broadcast.enabled = false;
  const width = grid.clientWidth;
  const height = grid.clientHeight;
  broadcastButton.hidden = elements.length < 2 || !width || !height;
  broadcastButton.textContent = broadcast.enabled ? `Đồng loạt: ${elements.length} máy` : 'Đồng loạt';
  broadcastButton.setAttribute('aria-pressed', String(broadcast.enabled));
  grid.classList.toggle('broadcast', broadcast.enabled && elements.length > 1);
  for (const [serial, screen] of screens) {
    if (!belongsToStage(serial)) {
      screen.element.hidden = true;
      screen.setVisible(false);
    }
  }
  if (!width || !height) {
    for (const screen of screens.values()) screen.setVisible(false);
    return;
  }

  let selected = inProject ? projectCurrent : current;
  if (!elements.some((element) => element.dataset.serial === selected)) {
    selected = elements[0]?.dataset.serial;
    selectScreen(selected);
  }

  const side = innerHeight < 600;
  const columns = inProject || stagePinned() ? undefined : config.layout === 'row' ? elements.length
    : /^[1-4]$/.test(config.layout) ? Number(config.layout) : undefined;
  const ratios = elements.map((element) => screens.get(element.dataset.serial!)!.ratio);
  const availableWidth = width - 2 * GAP;
  // Keep the automatic threshold independent of the device picker.
  const rows = fitScreenRows(ratios, availableWidth, height + choices.offsetHeight - 2 * GAP, side, columns);
  autoSingle = columns === undefined && elements.length > 1 && rows.some((row) => row.some(([w]) => w < 150));
  const single = zoomed || autoSingle;
  choices.hidden = !single || elements.length < 2;
  if (!choices.hidden) renderChoices(elements, selected);
  const selectedScreen = single && selected ? screens.get(selected) : undefined;
  const singleSize = selectedScreen && fitScreens([selectedScreen.ratio], availableWidth, grid.clientHeight - 2 * GAP, side)[0];

  closeMenus();
  // Place the rows without moving screens past sessions excluded from the Project view.
  let index = 0;
  for (const [rowIndex, row] of rows.entries()) {
    const outerWidth = (w: number) => Math.max(w, 150) + chromeWidth(side);
    const rowWidth = singleSize ? outerWidth(singleSize[0]) : row.reduce((total, [w]) => total + outerWidth(w), GAP * (row.length - 1));
    let left = Math.max(0, (availableWidth - rowWidth) / 2);
    for (const size of row) {
      const element = elements[index++];
      const serial = element.dataset.serial!;
      const screen = screens.get(serial)!;
      const isCurrent = serial === selected;
      element.hidden = single && !isCurrent;
      screen.setVisible(!element.hidden);
      screen.zoomButton.hidden = elements.length < 2 || (autoSingle && !zoomed);
      screen.zoomButton.setAttribute('aria-pressed', String(zoomed && isCurrent));

      const [w, h] = isCurrent && singleSize ? singleSize : size;
      const view = element.querySelector<HTMLElement>('.view')!;
      view.style.width = `${w}px`;
      view.style.height = `${h}px`;
      element.style.width = `${outerWidth(w)}px`;
      element.style.gridRow = String(single ? 1 : rowIndex + 1);
      element.style.marginInlineStart = `${left}px`;
      element.classList.toggle('side', side);
      element.classList.toggle('compact', !side && w < 260);
      if (!element.hidden) left += outerWidth(w) + GAP;
    }
  }
}

function render() {
  // A device that is busy would miss a change.
  for (const box of sessionOptions) box.disabled = busy.size > 0;
  // Rebuilding on every poll would drop keyboard focus.
  renderDevicePage();
  const state = JSON.stringify([devices, [...busy], [...screens.keys()], [...proxies]]);
  if (state === rendered) return;
  rendered = state;
  const focused = document.activeElement?.closest<HTMLElement>('.device-name, .bulk-select');
  const previous = focused && bulk.ready.find((device) => device.serial === focused.dataset.serial);

  $('#no-devices').hidden = devices.length > 0;
  const groups = {
    ready: devices.filter((d) => d.state === 'device'),
    issues: devices.filter((d) => d.state !== 'device' && d.state !== SAVED),
    saved: devices.filter((d) => d.state === SAVED),
  };
  bulk.setDevices(groups.ready);
  for (const [group, items] of Object.entries(groups)) {
    const list = $(`#devices-${group}`);
    list.replaceChildren(...items.map(deviceRow));
    if (group !== 'ready') list.parentElement!.hidden = items.length === 0;
  }
  if (previous) {
    const checkbox = focused?.matches('.bulk-select') && groups.ready.length >= 2;
    focusDeviceControl(deviceSerials(previous), checkbox ? '.bulk-select' : '.device-name');
  }
}

function focusDeviceControl(serials: string[], selector = '.device-name') {
  const device = bulk.ready.find(({ serial }) => serial === serials[0])
    ?? bulk.ready.find((item) => deviceSerials(item).some((serial) => serials.includes(serial)));
  const control = [...$('#devices-ready').querySelectorAll<HTMLElement>(selector)]
    .find((element) => element.dataset.serial === device?.serial);
  control?.focus({ preventScroll: true });
  return Boolean(control);
}

function addButton(parent: HTMLElement, text: string, action: () => void) {
  const button = document.createElement('button');
  button.textContent = text;
  button.onclick = action;
  parent.append(button);
  return button;
}

const connectionLabel = ({ wifi, serial }: Device) => `${wifi ? 'Wi-Fi' : 'USB'} · ${serial}`;

function disconnect(device: Device) {
  return onDevice(device, 'Đang ngắt kết nối…', 'Đã ngắt kết nối.',
    () => invoke('disconnect_device', { serial: device.serial }));
}

async function enableProxy(serial: string, address: string) {
  await invoke('enable_proxy', { serial, address });
  await readProxy(serial);
  return /^(127\.0\.0\.1|localhost)(:|$)/.test(address)
    ? 'Đã bật proxy. Hãy tắt proxy trước khi ngắt kết nối, nếu không điện thoại sẽ mất mạng.' : 'Đã bật proxy.';
}

async function disableProxy(serial: string) {
  await invoke('disable_proxy', { serial });
  await readProxy(serial);
  return 'Đã tắt proxy.';
}

function turnOffProxy(device: Device) {
  return onDevice(device, 'Đang tắt proxy…', undefined, () => disableProxy(device.serial));
}

function proxyLabel(proxy: { address: string | null; broken: boolean }) {
  return `Proxy ${proxy.address}${proxy.broken ? ' · mất đường về máy tính, điện thoại có thể không vào được mạng' : ''}`;
}

function deviceRow(device: MergedDevice) {
  const { serial, state, model, wifi, others = [] } = device;
  const all: Device[] = [device, ...others];
  const item = document.createElement('li');
  const info = document.createElement('div');
  info.className = 'row-info';
  if (state === 'device') {
    if (bulk.ready.length >= 2) item.prepend(bulk.checkbox(device));
    const name = addButton(info, model, () => openDevicePage(serial, 'overview'));
    name.className = 'device-name';
    name.dataset.serial = serial;
  } else {
    const name = document.createElement('strong');
    name.textContent = model;
    info.append(name);
  }
  const detail = document.createElement('small');
  detail.textContent = all.map(connectionLabel).join('\n');
  if (state !== 'device') {
    const label = document.createElement('span');
    label.textContent = ` · ${stateLabels.get(state) ?? state}`;
    label.classList.toggle('warn', state !== SAVED);
    detail.append(label);
  }
  const proxy = proxies.get(serial);
  if (proxy?.address) {
    const label = document.createElement('span');
    label.className = proxy.broken ? 'warn' : 'accent';
    label.textContent = `\n${proxyLabel(proxy)}`;
    detail.append(label);
  }
  info.append(detail);
  const actions = document.createElement('div');
  actions.className = 'actions';
  item.append(info, actions);

  const button = (text: string, action: () => void) => {
    const b = addButton(actions, text, action);
    b.disabled = deviceBusy(device);
    return b;
  };

  if (state === SAVED) {
    // Serials from wireless debugging discovery have no address; adb reconnects those by itself.
    if (/^[^:]+:\d+$/.test(serial)) {
      button('Kết nối', () => onDevice(device, 'Đang kết nối…', 'Đã kết nối.',
        () => invoke('connect_device', { address: serial }))).className = 'primary';
    }
    button('Quên', () => {
      const saved = config.devices[serial];
      delete config.devices[serial];
      save();
      devices = devices.filter((d) => d.serial !== serial);
      render();
      showForgetNotice(model, () => {
        const restored = { ...saved, ...config.devices[serial] };
        config.devices[serial] = restored;
        save();
        if (!devices.some((d) => d.serial === serial)) {
          devices = [...devices, { serial, model: restored.model, wifi: restored.wifi, state: SAVED }];
        }
        render();
      });
    });
    return item;
  }

  if (state === 'device') {
    if (proxy?.address) button('Tắt proxy', () => void turnOffProxy(device));
    button(all.some(({ serial }) => screens.has(serial)) ? 'Xem màn hình' : 'Mở màn hình', async () => {
      const opened = await openDeviceScreen(device);
      if (!opened) return;
      current = opened;
      showTab('screens');
    }).className = 'primary';
  } else if (wifi) button('Ngắt kết nối', () => void disconnect(device));
  return item;
}

let overviewKey = '';
let overviewFridaRequest: symbol | undefined;
let overviewFridaKey = '';

function renderDevicePage() {
  if (activeTab !== 'device') return;
  const target = rememberedTarget();
  const connection = $('#device-connection');
  const label = target ? connectionLabel(target) : '';
  if (label !== connection.textContent) connection.title = connection.textContent = label;
  const device = connectedTarget();
  screenToggle.disabled = !pinnedScreen() && Boolean(device && deviceBusy(device));
  if (!viewingOverview()) return;
  const offline = $('#device-offline');
  const overview = $('#device-overview');
  offline.hidden = Boolean(device);
  overview.hidden = !device;
  if (!device) {
    const status = offline.querySelector('p')!;
    const message = target ? `${target.model} đã ngắt kết nối` : 'Chưa có thiết bị sẵn sàng';
    if (message !== status.textContent) status.textContent = message;
    return;
  }
  const proxy = proxies.get(device.serial);
  const screen = pinnedScreen();
  const key = JSON.stringify([device.serial, device.model, deviceSerials(device), proxy, screen]);
  if (key !== overviewKey) {
    overviewKey = key;
    renderOverview(device, screen);
  }
  const locked = deviceBusy(device) || deviceSerials(device).some(isToolBusy);
  for (const button of overview.querySelectorAll('button')) {
    button.disabled = locked || Boolean(overviewFridaRequest && button.closest('#device-frida'));
  }
}

function renderOverview(device: MergedDevice, screen: string | undefined) {
  const { serial, model, wifi, others = [] } = device;
  const links = $('#device-links');
  const proxyPanel = $('#device-proxy');
  const actions = $('#device-actions');
  const all = [device, ...others];
  const wireless = all.filter((d) => d.wifi);
  links.replaceChildren(...all.map((link) => {
    const row = document.createElement('p');
    row.textContent = connectionLabel(link);
    if (link.wifi) addButton(row, others.length ? `Ngắt Wi-Fi ${link.serial}` : 'Ngắt kết nối', () => void disconnect(link));
    return row;
  }));
  const linkActions = document.createElement('div');
  linkActions.className = 'actions';
  links.append(linkActions);
  if (!wireless.length) addButton(linkActions, 'Chuyển sang Wi-Fi', () => void onDevice(device, 'Đang bật adb qua Wi-Fi…',
    'Đã kết nối qua Wi-Fi, có thể rút cáp.', () => invoke('enable_wifi', { serial })));
  // Disconnecting alone leaves the port open on the phone.
  addButton(linkActions, 'Tắt adb Wi-Fi trên máy', () => {
    const cable = wifi ? ' Sau đó phải cắm cáp mới kết nối lại được.' : '';
    if (!confirm(`Tắt adb qua mạng trên ${model}? Kết nối adb sẽ bị ngắt trong giây lát, kể cả màn hình, Frida và proxy qua cáp.${cable}`)) return;
    void onDevice(device, 'Đang tắt adb Wi-Fi…', 'Đã tắt adb qua mạng trên điện thoại.', async () => {
      await invoke('disable_wifi', { serial });
      await Promise.allSettled(wireless.map((d) => invoke('disconnect_device', { serial: d.serial })));
    });
  });

  const proxy = proxies.get(serial);
  const status = document.createElement('p');
  status.textContent = proxy?.address ? proxyLabel(proxy) : proxy ? 'Proxy đang tắt.' : 'Chưa rõ trạng thái proxy.';
  status.classList.toggle('warn', Boolean(proxy?.broken));
  const proxyActions = document.createElement('div');
  proxyActions.className = 'actions';
  proxyPanel.replaceChildren(status, proxyActions);
  addButton(proxyActions, proxy?.address ? 'Bật lại proxy Burp' : 'Bật proxy Burp', () => {
    const address = config.proxy;
    void onDevice(device, 'Đang bật proxy…', undefined, () => enableProxy(serial, address));
  });
  if (proxy?.address) addButton(proxyActions, 'Tắt proxy', () => void turnOffProxy(device));
  addButton(proxyActions, 'Cài CA từ Burp', () => void installDeviceCa(device, config.proxy));
  addButton(proxyActions, 'Cài CA từ file…', () => {
    const address = config.proxy;
    pickCaFile((file) => void installDeviceCa(device, address, file));
  });

  actions.replaceChildren();
  addButton(actions, 'Chụp màn hình', () => screenshot(device));
  if (screen) addButton(actions, 'Đóng màn hình', () => screens.get(screen)?.close());
  addButton(actions, 'Khởi động lại', () => {
    if (!confirm(`Khởi động lại ${model}? Màn hình, Frida và kết nối của máy sẽ bị ngắt.`)) return;
    void onDevice(device, 'Đang khởi động lại điện thoại…', undefined, () => rebootDevice(serial));
  });
}

async function loadOverviewFrida() {
  const device = connectedTarget();
  const panel = $('#device-frida');
  if (!device) {
    overviewFridaRequest = undefined;
    overviewFridaKey = '';
    panel.replaceChildren();
    return;
  }
  const request = overviewFridaRequest = Symbol();
  const { serial } = device;
  if (panel.dataset.serial !== serial || !overviewFridaKey) {
    panel.dataset.serial = serial;
    panel.textContent = 'Đang đọc…';
    overviewFridaKey = '';
  }
  const current = () => viewingOverview() && connectedTarget()?.serial === serial && overviewFridaRequest === request;
  renderDevicePage();
  const result = await readFrida(serial).catch((error) => String(error) || 'Không đọc được dữ liệu.');
  if (!current()) return;
  overviewFridaRequest = undefined;
  const key = JSON.stringify(result);
  if (key === overviewFridaKey) {
    renderDevicePage();
    return;
  }
  overviewFridaKey = key;
  const focused = panel.contains(document.activeElement);
  panel.replaceChildren();
  if (typeof result === 'string') {
    const message = document.createElement('p');
    message.className = 'error';
    message.textContent = result;
    panel.append(message);
    addButton(panel, 'Thử lại', () => void loadOverviewFrida());
  } else {
    renderQuickFrida(panel, result, (group, label, progress, action) => {
      addButton(group, label, () => void actOnToolDevice(device, progress, action));
    }, () => openTool(serial, 'frida'));
  }
  renderDevicePage();
  if (focused) (panel.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? $('[data-device-tab="overview"]')).focus({ preventScroll: true });
}

async function readProxy(serial: string) {
  const read = Symbol();
  proxyReads.set(serial, read);
  const status = await invoke<{ address: string | null; broken: boolean }>('proxy_status', { serial }).catch(() => undefined);
  if (proxyReads.get(serial) !== read) return;
  if (status) proxies.set(serial, status);
  else {
    // Read again on the next poll.
    proxyReads.delete(serial);
    proxies.delete(serial);
  }
  render();
}

async function readDevices() {
  const online = await invoke<Device[]>('list_devices');
  for (const { serial, state, model, wifi, id } of online) {
    const saved = config.devices[serial];
    if (state === 'device' && (saved?.model !== model || saved.wifi !== wifi || (id && saved.id !== id))) {
      config.devices[serial] = { ...saved, model, wifi, id: id ?? saved?.id };
      save();
    }
  }
  const offline = Object.entries(config.devices)
    .filter(([serial, saved]) => !online.some((d) => d.serial === serial
      || (d.state === 'device' && d.id && d.id === saved.id && d.model === saved.model)))
    .map(([serial, { model, wifi }]) => ({ serial, model, wifi, state: SAVED }));
  const merged = mergeConnections(online);
  devices = [...merged, ...offline];
  connections = online.filter((d) => d.state === 'device');
  const ready = merged.filter((d) => d.state === 'device');
  for (const serial of proxyReads.keys()) {
    if (ready.some((d) => d.serial === serial)) continue;
    proxyReads.delete(serial);
    proxies.delete(serial);
  }
  for (const { serial } of ready) if (!proxyReads.has(serial)) void readProxy(serial);
  setToolDevices(ready, connections);
  project.setDevices(ready);
  setDrawerDevices(connections);
  render();
}

function refresh() {
  // Give action-triggered refreshes a fresh snapshot after any in-flight poll.
  refreshQueue = refreshQueue.then(async () => {
    try {
      await readDevices();
      reportPoll();
    } catch (error) {
      reportPoll(String(error));
    }
  });
  return refreshQueue;
}

async function poll() {
  await refresh();
  setTimeout(poll, 2000);
}

async function checkUpdate() {
  let update: { version: string; installed: boolean } | null;
  try {
    update = await invoke('check_update');
  } catch (error) {
    // Only listed, because the app also works without internet.
    addActivity(`Không kiểm tra được bản mới: ${error}`, 'error');
    return;
  }
  if (!update) return;
  const { version, installed } = update;
  showActionNotice(
    installed ? `Đã có bản ${version}. Cập nhật sẽ đóng các màn hình đang mở rồi mở lại app.` : `Đã có bản ${version}.`,
    installed ? 'Cập nhật' : 'Mở trang tải',
    () => withNotice(installed ? `Đang cập nhật lên bản ${version}…` : '', (show) => invoke('install_update', {
      progress: new Channel<number>((percent) => show(`Đang tải bản ${version}… ${percent}%`)),
    })),
  );
}

function onSubmit(selector: string, progress: string, done: string, command: string) {
  const form = $<HTMLFormElement>(selector);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button')!;
    submit.disabled = true;
    if (await withNotice(progress, async () => {
      await invoke(command, Object.fromEntries(new FormData(form)));
      return done;
    })) form.reset();
    await refresh();
    submit.disabled = false;
  };
}

const layoutSelect = $<HTMLSelectElement>('#layout');
layoutSelect.value = config.layout;
if (!layoutSelect.value) layoutSelect.value = 'auto';
layoutSelect.onchange = () => {
  config.layout = layoutSelect.value;
  save();
  layout();
};

keepAwake.checked = config.keepAwake;
clipboard.checked = config.clipboard;
for (const box of sessionOptions) box.onchange = () => {
  config.keepAwake = keepAwake.checked;
  config.clipboard = clipboard.checked;
  save();
  for (const [serial, screen] of screens) {
    const device = connections.find((d) => d.serial === serial);
    // The old session must not go on with an option the user has turned off.
    if (!device) screen.close();
    else void onDevice(device, 'Đang mở lại màn hình…', '', () => open(device, screen).catch((error) => {
      screen.close();
      throw error;
    }));
  }
};

const proxyInput = $<HTMLInputElement>('#proxy-address');
proxyInput.value = config.proxy;
proxyInput.onchange = () => {
  config.proxy = proxyInput.value.trim() || proxyInput.placeholder;
  proxyInput.value = config.proxy;
  save();
  rendered = '';
  render();
};

const railToggle = $('#rail-toggle');
function showRail() {
  document.body.classList.toggle('no-rail', !config.rail);
  railToggle.setAttribute('aria-expanded', String(config.rail));
  railToggle.title = config.rail ? 'Ẩn thanh bên' : 'Hiện thanh bên';
  railToggle.setAttribute('aria-label', railToggle.title);
}
showRail();
railToggle.onclick = () => {
  config.rail = !config.rail;
  save();
  showRail();
};
for (const tab of tabs) $(`[data-tab="${tab}"]`).onclick = () => showTab(tab);
for (const tab of deviceTabs) $(`[data-device-tab="${tab}"]`).onclick = () => showTab('device', tab);
screenToggle.onclick = () => {
  const device = connectedTarget();
  if (!device) return;
  const hide = Boolean(pinnedScreen()) && !pinHidden(device);
  for (const serial of deviceSerials(device)) {
    if (hide) hiddenPins.add(serial);
    else hiddenPins.delete(serial);
  }
  if (!pinnedScreen()) void openDeviceScreen(device);
  layout();
};
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-go-devices]')) {
  button.onclick = () => showTab('devices');
}
document.addEventListener('click', (event) => closeMenus(event.target));
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented && (closeMenus(undefined, true) || escapeDrawer())) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);
window.addEventListener('keydown', (event) => {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || !/^[1-5]$/.test(event.key)) return;
  event.preventDefault();
  showTab(tabs[Number(event.key) - 1]);
});
// A reload drops every screen and log, and Tauri sends the calls that were still waiting a second time.
window.addEventListener('keydown', (event) => {
  // The browser goes by the key code of R, whatever the keyboard layout.
  if (event.key === 'F5' || event.key === 'BrowserRefresh' || (event.ctrlKey && !event.altKey && event.keyCode === 82)) event.preventDefault();
}, true);
// The menu offers a reload except on text that can be edited or copied.
window.addEventListener('contextmenu', (event) => {
  if (getSelection()?.isCollapsed !== false && !(event.target as Element).closest('input, textarea')) event.preventDefault();
});

for (const [name, value] of Object.entries({ 'screen-gap': GAP, 'screen-border': BORDER, 'screen-header': HEADER, 'screen-controls': CONTROLS })) {
  grid.style.setProperty(`--${name}`, `${value}px`);
}
new ResizeObserver(layout).observe(grid, { box: 'border-box' });
grid.addEventListener('scroll', (event) => {
  if (event.target instanceof Element && !event.target.closest('.action-menu')) closeMenus();
}, true);

// Native file drops disable HTML drag events on Windows.
grid.onpointerdown = (event) => {
  if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) return;
  if (event.target.closest('button, .action-menu')) return;
  event.target.closest('.screen > header')?.setPointerCapture(event.pointerId);
};
grid.onpointerup = (event) => {
  if (!(event.target instanceof Element) || !event.target.matches('.screen > header')
    || !event.target.hasPointerCapture(event.pointerId)) return;
  const dragged = event.target.parentElement!;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.screen');
  if (!target || target === dragged) return;
  const isBefore = dragged.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING;
  if (isBefore) target.after(dragged);
  else target.before(dragged);
  layout();
};

listenForApks((serial) => connections.find((device) => device.serial === serial));
const project = setupRunPage(openDeviceScreen, layout);
const bulk = setupBulk({ withDeviceLock, isDeviceBusy: (serial) => busy.has(serial), enableProxy, disableProxy, installCa, rebootDevice });
fridaSectionChanges.addEventListener('change', () => {
  project.setActive(viewingProject(), activeTab === 'device');
  updateStage();
});
projectRequests.addEventListener('open', (event) => {
  const [device, name] = (event as CustomEvent<[ToolDevice, string]>).detail;
  if (!openDevicePage(device.serial, 'frida')) return;
  project.openFor(name);
  selectFridaSection('project');
});
logRequests.addEventListener('open', (event) => {
  const [device, name] = (event as CustomEvent<[ToolDevice, string]>).detail;
  if (openDevicePage(device.serial, 'log')) followApp(name);
});
targetChanges.addEventListener('change', () => {
  renderDevicePage();
  if (viewingOverview()) void loadOverviewFrida();
  if (activeTab === 'device') layout();
});
toolBusyChanges.addEventListener('change', (event) => {
  renderDevicePage();
  bulk.update();
  const device = connectedTarget();
  const { detail: serial } = event as CustomEvent<string>;
  if (viewingOverview() && device && deviceSerials(device).includes(serial) && !deviceSerials(device).some(isToolBusy)) void loadOverviewFrida();
});
broadcastButton.onclick = () => {
  broadcast.enabled = !broadcast.enabled;
  layout();
};
onSubmit('#connect', 'Đang kết nối…', 'Đã kết nối.', 'connect_device');
onSubmit('#pair', 'Đang ghép nối…', 'Đã ghép nối. Giờ hãy kết nối bằng địa chỉ trong màn hình Gỡ lỗi không dây.', 'pair_device');
void poll();
void checkUpdate();
