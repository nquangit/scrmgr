import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { BORDER, CONTROLS, GAP, HEADER, chromeWidth, fitScreenRows, fitScreens } from './layout.ts';
import { openScreen, qualities, type Screen } from './screen.ts';
import { config, save } from './store.ts';
import { addActivity, reportError, reportPoll, showActionNotice, showForgetNotice, withNotice } from './notice.ts';
import {
  actOnToolDevice, connectedTarget, fridaSectionChanges, isProjectSection, isToolBusy, loadAppCommands, logRequests, projectRequests,
  fridaMatches, readFrida, readFridaHostVersion, readFridaStatus, rememberedTarget, selectFridaSection, setToolDevices, setToolTarget, showToolTab, targetChanges, toolBusyChanges,
  type ToolDevice,
} from './tools.ts';
import { closeDrawer, escapeDrawer, openDeviceDrawer, renderQuickFrida, setDrawerDevices } from './drawer.ts';
import { restoreAdbScroll } from './console.ts';
import { listenForApks } from './install.ts';
import { Broadcast } from './broadcast.ts';
import { SAVED, assignMarks, deviceSerials, mergeConnections, type Device, type MergedDevice } from './devices.ts';
import { ask, choose } from './ask.ts';
import { icon } from './icon.ts';
import { syncList } from './list.ts';
import { animate, flash, wait } from './motion.ts';
import { markBadge, markLabel, updateMarks } from './marks.ts';
import { rowMenu } from './menu.ts';
import { openPalette, type Command } from './palette.ts';
import { followApp, restoreLogScroll } from './log.ts';
import { setupRunPage } from './run.ts';
import { pickCaFile, readCaFile, setupBulk } from './bulk.ts';

const stateLabel = ({ state, wifi }: Device) => state === 'unauthorized'
  ? 'Chưa cho phép gỡ lỗi. Mở khoá điện thoại rồi bấm Cho phép.'
  : state === 'offline' ? `Mất liên lạc. ${wifi ? 'Ngắt kết nối rồi kết nối lại.' : 'Rút cáp rồi cắm lại.'}` : state;

/** A column of the device list. */
interface Cell {
  text: string;
  tone?: 'on' | 'bad';
  title?: string;
}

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
const openProjectScreen = $<HTMLButtonElement>('#open-project-screen');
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
/** The page is not told about this, and would go on drawing every screen. */
let minimized = false;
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
/** Every connection, also those that are not ready. */
let online: Device[] = [];
let devices: MergedDevice[] = [];
/** The HTTP proxy of each ready device in `devices`, once it has been read. */
const proxies = new Map<string, { address: string | null; broken: boolean }>();
const proxyReads = new Map<string, symbol>();
/** What the list says about `frida-server`. Read when a phone connects and after actions, not on every poll. */
const fridas = new Map<string, Cell>();
const fridaReads = new Map<string, symbol>();
let hostVersion: ReturnType<typeof readFridaHostVersion> | undefined;
/** Notices about a phone that are to go once they no longer hold, by serial. */
const closedNotices = new Map<string, () => void>();
const proxyNotices = new Map<string, () => void>();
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
  if (tab === 'devices') {
    hostVersion = undefined;
    for (const serial of proxyReads.keys()) void readProxy(serial);
    for (const serial of fridaReads.keys()) void readFridaCell(serial);
  }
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
    const ended = await withNotice(progress, async () => {
      const result = await action();
      return typeof done === 'function' ? done(result) : done ?? (typeof result === 'string' ? result : undefined);
    }, device.model);
    if (ended) flash(Array.from($('#devices-ready').children).find((row) => (row as HTMLElement).dataset.key === device.serial));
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
  const { serial } = device;
  let installed = false;
  await onDevice(device, 'Đang cài CA…', ({ needsReboot, message }) => {
    installed = needsReboot;
    return message;
  }, async () => installCa(serial, address, file && await readCaFile(file)));
  if (installed) await askReboot(device, 'CA có hiệu lực sau khi khởi động lại. Màn hình và Frida của máy sẽ bị ngắt.');
}

async function askReboot(device: Device, detail: string) {
  if (!await ask(`Khởi động lại ${device.model}?`, 'Khởi động lại', detail)) return;
  await onDevice(device, 'Đang khởi động lại điện thoại…', undefined, () => rebootDevice(device.serial));
}

function screenshot(device: Device) {
  let message = '';
  return onDevice(device, 'Đang chụp màn hình…', () => message, async () => {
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
      if (stageInProject()) {
        project.focusOn(project.focusedDevice() ? undefined : serial);
        return;
      }
      selectScreen(serial);
      zoomed = !zoomed;
      layout();
    },
    onMove(before) {
      const elements = screenElements();
      const index = elements.indexOf(screen.element);
      const neighbor = elements[index + (before ? -1 : 1)];
      if (index === -1 || !neighbor) return;
      moveScreens(() => neighbor[before ? 'before' : 'after'](screen.element));
      screen.element.querySelector('summary')!.focus({ preventScroll: true });
    },
    onScreenshot: () => void screenshot(device),
    onRecord: (saved) => void saved.then((path) => withNotice('Đang lưu video…', async () => `Đã lưu video vào ${path}`, device.model),
      (error) => reportError(`Không quay được video: ${error}`, device.model)),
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
      // An action that cuts the connection says so itself.
      if (error && !busy.has(serial)) offerScreen(device, error);
    },
  });
  closedNotices.get(serial)?.();
  closedNotices.delete(serial);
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

/** Tells that a screen closed by itself. */
function offerScreen({ serial, model }: Device, error: string) {
  addActivity(error, 'error', model);
  closedNotices.get(serial)?.();
  closedNotices.set(serial, showActionNotice(`${model}: ${error}`, 'Mở lại', async () => {
    const device = devices.find((item) => item.state === 'device' && deviceSerials(item).includes(serial));
    if (device) return Boolean(await openDeviceScreen(device));
    reportError('Điện thoại chưa kết nối lại.', model);
    return false;
  }));
}

/** Moves screens, which slide to their new places. Their size does not change on the way, so no video is scaled. */
function moveScreens(move: () => void) {
  const before = screenElements().map((element) => [element, element.getBoundingClientRect()] as const);
  move();
  layout();
  for (const [element, from] of before) {
    const to = element.getBoundingClientRect();
    if (!from.width || !to.width || (from.x === to.x && from.y === to.y)) continue;
    animate(element, { translate: [`${from.x - to.x}px ${from.y - to.y}px`, '0px 0px'] }, 180);
  }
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

/** Goes to the screen of `device` on its tab, and opens it if needed. */
async function showDeviceScreen(device: MergedDevice) {
  const serial = await openDeviceScreen(device);
  if (!serial) return;
  // The stage must be on the tab first, as each place remembers its own screen.
  showTab('screens');
  selectScreen(serial);
  layout();
  return serial;
}

const typeOn = (serial?: string) => screens.get(serial ?? '')?.element.querySelector('canvas')!.focus({ preventScroll: true });

/** For opening several at once. The caller holds the lock of the device. */
async function openLockedScreen(serial: string) {
  const group = devices.find((device) => deviceSerials(device).includes(serial));
  if (!group) throw 'Đã ngắt kết nối';
  if (deviceSerials(group).some((item) => screens.has(item))) return 'Màn hình đang mở.';
  await open(group);
  return 'Đã mở màn hình.';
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
      button.append(markBadge(serial), label);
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
  // On the project page the device row says which phone is shown.
  const focused = inProject ? project.focusedDevice() : undefined;
  const focusedSerial = focused && elements.map((element) => element.dataset.serial!).find((serial) => deviceSerials(focused).includes(serial));
  const closed = focused && !focusedSerial;
  const noDevices = inProject && !connections.length;
  const empty = $('#no-screens');
  empty.hidden = elements.length > 0 && !closed;
  empty.querySelector('p')!.textContent = closed ? `Chưa mở màn hình của ${focused.model}.`
    : noDevices ? 'Chưa có thiết bị sẵn sàng.'
    : inProject ? 'Màn hình của máy đã chọn mở ở đây khi bấm Chạy.'
    : 'Chọn “Mở màn hình” ở một hoặc nhiều thiết bị để xem và điều khiển tại đây.';
  empty.querySelector('button')!.hidden = inProject && !noDevices;
  openProjectScreen.hidden = !closed || !connections.some(({ serial }) => serial === focused.serial);
  openProjectScreen.disabled = Boolean(focused && deviceBusy(focused));
  if (screens.size < 2) zoomed = broadcast.enabled = false;
  const width = grid.clientWidth;
  const height = grid.clientHeight;
  broadcastButton.hidden = elements.length < 2 || !width || !height;
  broadcastButton.textContent = broadcast.enabled ? `Đồng loạt: ${elements.length} máy` : 'Đồng loạt';
  broadcastButton.setAttribute('aria-pressed', String(broadcast.enabled));
  grid.classList.toggle('broadcast', broadcast.enabled && elements.length > 1);
  for (const [serial, screen] of screens) {
    if (!belongsToStage(serial) || closed) {
      screen.element.hidden = true;
      screen.setVisible(false);
    }
  }
  if (!width || !height || minimized) {
    for (const screen of screens.values()) screen.setVisible(false);
    return;
  }

  if (closed) {
    choices.hidden = true;
    return;
  }

  if (focusedSerial) projectCurrent = focusedSerial;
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
  const zoom = inProject ? Boolean(focusedSerial) : zoomed;
  const single = zoom || autoSingle;
  choices.hidden = !single || elements.length < 2 || Boolean(focusedSerial);
  if (!choices.hidden && inProject) {
    renderedChoices = '';
    const note = document.createElement('small');
    note.textContent = 'Không đủ chỗ cho mọi màn hình. Bấm tên máy để đổi.';
    choices.replaceChildren(note);
  } else if (!choices.hidden) {
    renderChoices(elements, selected);
  }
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
      screen.zoomButton.hidden = elements.length < 2 || (autoSingle && !zoom);
      screen.zoomButton.setAttribute('aria-pressed', String(zoom && isCurrent));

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
  const state = JSON.stringify([devices, [...busy], [...screens.keys()], [...proxies], [...fridas]]);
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
  syncList($('#devices-ready'), groups.ready, ({ serial }) => serial, createReadyRow, updateReadyRow);
  for (const group of ['issues', 'saved'] as const) {
    const list = $(`#devices-${group}`);
    list.replaceChildren(...groups[group].map(otherRow));
    list.parentElement!.hidden = groups[group].length === 0;
  }
  // The row is another one once the phone is reached another way.
  if (previous && !focused?.isConnected) {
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

/** `action` returns a promise if the button is to show that it is still working. */
function addButton(parent: HTMLElement, text: string, action: () => unknown) {
  const button = document.createElement('button');
  button.textContent = text;
  button.onclick = () => void wait(button, action());
  parent.append(button);
  return button;
}

const linkIcon = ({ wifi }: Device) => wifi ? icon('wifi', 'Wi-Fi') : icon('usb', 'USB');
const connectionLabel = ({ wifi, serial }: Device) => `${wifi ? 'Wi-Fi' : 'USB'} · ${serial}`;

function disconnect(device: Device) {
  return onDevice(device, 'Đang ngắt kết nối…', 'Đã ngắt kết nối.',
    () => invoke('disconnect_device', { serial: device.serial }));
}

const throughAdb = (address?: string | null) => /^(127\.0\.0\.1|localhost)(:|$)/.test(address ?? '');

async function enableProxy(serial: string, address: string) {
  await invoke('enable_proxy', { serial, address });
  await readProxy(serial);
  return throughAdb(address)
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

function createReadyRow() {
  const item = document.createElement('li');
  item.innerHTML = '<input type="checkbox" class="bulk-select"><button class="device-name"></button>'
    + '<div class="device-cells"><span></span><span></span><span></span></div><button class="device-open"></button>';
  const current = () => devices.find(({ serial }) => serial === item.dataset.key)!;
  const [name, open] = item.querySelectorAll('button');
  name.onclick = () => openDevicePage(item.dataset.key!, 'overview');
  open.onclick = () => void wait(open, showDeviceScreen(current()));
  const { menu, items } = rowMenu('');
  const menuButton = (action: (device: MergedDevice) => void) => addButton(items, '', () => {
    menu.open = false;
    action(current());
  });
  menuButton((device) => {
    const address = config.proxy;
    if (proxies.get(device.serial)?.address) void turnOffProxy(device);
    else void onDevice(device, 'Đang bật proxy…', undefined, () => enableProxy(device.serial, address));
  });
  menuButton((device) => {
    for (const link of [device, ...device.others ?? []]) if (link.wifi) void disconnect(link);
  }).textContent = 'Ngắt Wi-Fi';
  item.append(menu);
  return item;
}

function updateReadyRow(item: HTMLLIElement, device: MergedDevice) {
  const { serial, model, others = [] } = device;
  const all: Device[] = [device, ...others];
  const locked = deviceBusy(device);
  const name = item.querySelector<HTMLButtonElement>('.device-name')!;
  if (!item.querySelector('.mark')) {
    item.querySelector('.menu-items')!.append(markLabel(serial));
    name.append(markBadge(serial), document.createElement('span'), icon('next'));
  }
  name.dataset.serial = serial;
  name.querySelector('span:last-of-type')!.textContent = name.title = model;
  bulk.bindCheckbox(item.querySelector('input')!, device);

  const proxy = proxies.get(serial);
  const cells: Cell[] = [
    { text: serial, title: all.map(connectionLabel).join('\n') },
    !proxy ? { text: 'Đang đọc proxy…' } : !proxy.address ? { text: 'Không proxy' }
      : { text: proxy.broken ? 'Proxy mất đường về' : `Proxy ${proxy.address}`, tone: proxy.broken ? 'bad' : 'on', title: proxyLabel(proxy) },
    fridas.get(serial) ?? { text: 'Đang đọc Frida…' },
  ];
  for (const [i, cell] of item.querySelectorAll<HTMLElement>('.device-cells > span').entries()) {
    const { text, tone, title } = cells[i];
    cell.textContent = text;
    cell.title = title ?? text;
    cell.dataset.tone = tone ?? '';
  }

  item.querySelector('.device-cells > span')!.prepend(...all.map(linkIcon));

  const open = item.querySelector<HTMLButtonElement>('.device-open')!;
  open.textContent = all.some(({ serial }) => screens.has(serial)) ? 'Xem màn hình' : 'Mở màn hình';
  open.disabled = locked;
  item.querySelector('summary')!.setAttribute('aria-label', `Thao tác khác cho ${model}`);
  const [proxyButton, wifiButton] = item.querySelectorAll<HTMLButtonElement>('.menu-items > button');
  proxyButton.textContent = proxy?.address ? 'Tắt proxy' : 'Bật proxy Burp';
  proxyButton.disabled = wifiButton.disabled = locked;
  wifiButton.hidden = !all.some(({ wifi }) => wifi);
}

/** A phone that is not ready, or only remembered. */
function otherRow(device: MergedDevice) {
  const { serial, state, model, wifi } = device;
  const all: Device[] = [device, ...device.others ?? []];
  const item = document.createElement('li');
  const name = document.createElement('strong');
  if (config.devices[serial]?.mark) name.append(markBadge(serial));
  name.append(model);
  const detail = document.createElement('small');
  detail.title = all.map(connectionLabel).join(', ');
  for (const link of all) {
    const address = document.createElement('span');
    address.className = 'address';
    address.append(linkIcon(link), link.serial);
    detail.append(address, ' ');
  }
  const actions = document.createElement('div');
  actions.className = 'actions';
  const button = (text: string, action: () => void) => {
    addButton(actions, text, action).disabled = deviceBusy(device);
    // These rows are made again on every change. Only the first button takes time.
    if (deviceBusy(device)) actions.firstElementChild!.ariaBusy = 'true';
  };
  item.append(name, detail, actions);

  if (state !== SAVED) {
    const label = document.createElement('span');
    label.className = 'warn';
    label.textContent = stateLabel(device);
    detail.prepend(label, ' ');
    if (wifi) button('Ngắt kết nối', () => void disconnect(device));
    return item;
  }
  // Serials from wireless debugging discovery have no address; adb reconnects those by itself.
  const addresses = all.map(({ serial }) => serial).filter((serial) => /^[^:]+:\d+$/.test(serial)).reverse();
  if (addresses.length) button('Kết nối', () => void onDevice(device, 'Đang kết nối…', 'Đã kết nối.', async () => {
    // The phone may have had several addresses. The last one is the most likely.
    for (const [i, address] of addresses.entries()) {
      try {
        return await invoke('connect_device', { address });
      } catch (error) {
        if (i === addresses.length - 1) throw error;
      }
    }
  }));
  button('Quên', () => {
    const forgotten = all.map(({ serial }) => [serial, config.devices[serial]] as const);
    for (const [serial] of forgotten) delete config.devices[serial];
    save();
    listDevices();
    showForgetNotice(model, () => {
      for (const [serial, saved] of forgotten) config.devices[serial] = { ...saved, ...config.devices[serial] };
      save();
      listDevices();
    });
  });
  return item;
}

let overviewKey = '';
let overviewFridaRequest: symbol | undefined;
let overviewFridaKey = '';

function renderDevicePage() {
  if (activeTab !== 'device') return;
  const target = rememberedTarget();
  const mark = $('#device-mark');
  if (target && mark.dataset.serial !== target.serial) {
    mark.dataset.serial = target.serial;
    mark.replaceChildren(markBadge(target.serial));
  }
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
    row.append(linkIcon(link), link.serial);
    if (link.wifi) addButton(row, others.length ? `Ngắt Wi-Fi ${link.serial}` : 'Ngắt kết nối', () => disconnect(link));
    return row;
  }));
  const linkActions = document.createElement('div');
  linkActions.className = 'actions';
  links.append(linkActions);
  if (!wireless.length) addButton(linkActions, 'Chuyển sang Wi-Fi', () => onDevice(device, 'Đang bật adb qua Wi-Fi…',
    'Đã kết nối qua Wi-Fi, có thể rút cáp.', () => invoke('enable_wifi', { serial })));
  // Disconnecting alone leaves the port open on the phone.
  addButton(linkActions, 'Tắt adb Wi-Fi trên máy', async () => {
    const cable = wifi ? ' Sau đó phải cắm cáp mới kết nối lại được.' : '';
    if (!await ask(`Tắt adb Wi-Fi trên ${model}?`, 'Tắt adb Wi-Fi',
      `Kết nối adb sẽ bị ngắt trong giây lát, kể cả màn hình, Frida và proxy qua cáp.${cable}`)) return;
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
    return onDevice(device, 'Đang bật proxy…', undefined, () => enableProxy(serial, address));
  });
  if (proxy?.address) addButton(proxyActions, 'Tắt proxy', () => turnOffProxy(device));
  addButton(proxyActions, 'Cài CA từ Burp', () => void installDeviceCa(device, config.proxy));
  addButton(proxyActions, 'Cài CA từ file…', () => {
    const address = config.proxy;
    pickCaFile((file) => void installDeviceCa(device, address, file));
  });

  actions.replaceChildren();
  addButton(actions, 'Chụp màn hình', () => screenshot(device));
  if (screen) addButton(actions, 'Đóng màn hình', () => screens.get(screen)?.close());
  addButton(actions, 'Khởi động lại', () => void askReboot(device, 'Màn hình, Frida và kết nối của máy sẽ bị ngắt.'));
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
      addButton(group, label, () => actOnToolDevice(device, progress, action));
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
  const { address, broken } = status ?? {};
  if (!broken) {
    proxyNotices.get(serial)?.();
    proxyNotices.delete(serial);
  } else if (address && !proxyNotices.has(serial)) {
    const device = devices.find((item) => item.serial === serial);
    if (device) proxyNotices.set(serial, showActionNotice(
      `${device.model}: Proxy mất đường về máy tính nên điện thoại có thể không vào được mạng.`, 'Nối lại', async () => {
        await onDevice(device, 'Đang nối lại proxy…', undefined, () => enableProxy(serial, address));
        return !proxies.get(serial)?.broken;
      }));
  }
  if (status) proxies.set(serial, status);
  else {
    // Read again on the next poll.
    proxyReads.delete(serial);
    proxies.delete(serial);
  }
  render();
}

async function readFridaCell(serial: string) {
  const read = Symbol();
  fridaReads.set(serial, read);
  hostVersion ??= readFridaHostVersion();
  const cell = await Promise.all([readFridaStatus(serial), hostVersion]).then(([{ running }, version]): Cell => {
    if (!running.length) return { text: 'Frida chưa chạy' };
    const other = version && running.find(({ name }) => !fridaMatches(name, version));
    const { name } = other || running[0];
    const server = /^frida-server-([\d.]+)(?:-|$)/.exec(name)?.[1] ?? 'khác bản';
    return other ? { text: `Frida ${server}, máy tính ${version}`, tone: 'bad', title: `Không khớp: máy tính ${version}, thiết bị đang chạy ${name}` }
      : { text: `Frida ${server}`, tone: 'on', title: `Đang chạy ${name}` };
  }, (error): Cell => ({ text: 'Chưa rõ Frida', title: String(error) }));
  if (fridaReads.get(serial) !== read) return;
  fridas.set(serial, cell);
  render();
}

/** Lists the connections last read, and what is remembered of the others. */
function listDevices() {
  const offline = Object.entries(config.devices)
    .filter(([serial, saved]) => !online.some((d) => d.serial === serial
      || (d.state === 'device' && d.id && d.id === saved.id && d.model === saved.model)))
    .map(([serial, { model, wifi, id }]) => ({ serial, model, wifi, id, state: SAVED }));
  devices = [...mergeConnections(online), ...mergeConnections(offline)];
  render();
}

async function readDevices() {
  online = await invoke<Device[]>('list_devices');
  for (const { serial, state, model, wifi, id } of online) {
    const saved = config.devices[serial];
    if (state === 'device' && (saved?.model !== model || saved.wifi !== wifi || (id && saved.id !== id))) {
      config.devices[serial] = { ...saved, model, wifi, id: id ?? saved?.id };
      save();
    }
  }
  if (assignMarks(config.devices, online.filter((d) => d.state === 'device').map((d) => d.serial))) {
    save();
    updateMarks();
  }
  connections = online.filter((d) => d.state === 'device');
  listDevices();
  const ready = devices.filter((d) => d.state === 'device');
  for (const serial of proxyReads.keys()) {
    if (ready.some((d) => d.serial === serial)) continue;
    proxyReads.delete(serial);
    proxies.delete(serial);
    proxyNotices.get(serial)?.();
    proxyNotices.delete(serial);
  }
  for (const serial of fridaReads.keys()) {
    if (ready.some((d) => d.serial === serial)) continue;
    fridaReads.delete(serial);
    fridas.delete(serial);
  }
  for (const { serial } of ready) {
    if (!proxyReads.has(serial)) void readProxy(serial);
    if (!fridaReads.has(serial)) void readFridaCell(serial);
  }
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
    const connecting = withNotice(progress, async () => {
      await invoke(command, Object.fromEntries(new FormData(form)));
      return done;
    });
    void wait(submit, connecting);
    if (await connecting) form.reset();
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

/** What Alt and the number of a phone do on this page. */
function goToDevice(mark: number) {
  const device = devices.find(({ state, serial }) => state === 'device' && config.devices[serial]?.mark === mark);
  if (!device) return;
  closeMenus();
  if (activeTab === 'screens') {
    void showDeviceScreen(device).then(typeOn);
  } else if (activeTab === 'frida' && isProjectSection()) {
    // Typing in a box goes on, and typing on a phone moves to the other one.
    const typing = document.activeElement instanceof HTMLCanvasElement;
    project.focusOn(device.serial);
    if (typing) typeOn(deviceSerials(device).find((serial) => screens.has(serial)));
    // The box may belong to what is no longer shown.
    if (!document.activeElement?.checkVisibility()) document.querySelector<HTMLElement>('#project-devices .current .project-device')?.focus();
  } else if (activeTab === 'frida' || activeTab === 'log' || activeTab === 'adb') {
    setToolTarget(device.serial);
  } else {
    openDevicePage(device.serial, activeTab === 'device' ? deviceTab : 'overview');
  }
}

function deviceCommands(device: MergedDevice): Command[] {
  const { serial, model } = device;
  const command = (action: string, run: () => unknown, extra = true): Command =>
    ({ group: 'Máy', name: model, action, detail: serial, device, extra, run });
  const open = deviceSerials(device).some((item) => screens.has(item));
  const address = config.proxy;
  return [
    command(open ? 'xem màn hình' : 'mở màn hình', () => showDeviceScreen(device).then(typeOn), false),
    ...deviceTabs.map((tab) => command(`mở ${$(`[data-device-tab="${tab}"]`).textContent}`, () => openDevicePage(serial, tab))),
    ...deviceBusy(device) ? [] : [
      proxies.get(serial)?.address ? command('tắt proxy', () => turnOffProxy(device))
        : command('bật proxy Burp', () => onDevice(device, 'Đang bật proxy…', undefined, () => enableProxy(serial, address))),
      command('chụp màn hình', () => screenshot(device)),
    ],
  ];
}

function showPalette() {
  const ready = devices.filter(({ state }) => state === 'device');
  const target = connectedTarget()?.serial;
  ready.sort((a, b) => Number(b.serial === target) - Number(a.serial === target));
  const command = (name: string, run: () => unknown, shortcut?: string, extra = false): Command => ({ group: 'Lệnh', name, shortcut, extra, run });
  const drawer = (kind: string) => () => {
    closeDrawer();
    $(`.rail [data-drawer="${kind}"]`).click();
  };
  openPalette([
    ...ready.flatMap(deviceCommands),
    ...viewingProject() ? [command('Chạy project', project.run, 'Ctrl+Enter')] : [],
    ...ready.length < 2 ? [] : bulk.forAll.map(([action, run]) => command(`Mọi máy: ${action}`, () => {
      // The result of each phone is listed there.
      showTab('devices');
      run();
    })),
    ...tabs.map((tab, i) => command(`Trang ${$(`#tab-${tab} h1`).textContent}`, () => showTab(tab), `Ctrl+${i + 1}`)),
    ...Array.from(document.querySelectorAll<HTMLInputElement>('input[name="frida-section"]'), (radio) =>
      command(`Trang Frida: ${radio.parentElement!.textContent}`, () => {
        showTab('frida');
        radio.click();
      }, undefined, true)),
    command('Kết nối Wi-Fi', drawer('connect')),
    command('Hoạt động', drawer('activity')),
  ], ready.map((device) => (show) => loadAppCommands(device, show)));
}
$('#open-palette').onclick = showPalette;

function focusFilter() {
  const output = $<HTMLInputElement>('#project-output-filter');
  const shown = [$<HTMLInputElement>('#app-filter'), $<HTMLInputElement>('#project-app-filter'), output, $<HTMLInputElement>('#log-filter')]
    .filter((input) => input.checkVisibility());
  const active = document.activeElement;
  const input = active !== output && active?.closest('#project-output-panel') ? output : shown.find((item) => item !== active) ?? shown[0];
  input?.focus();
  input?.select();
  return Boolean(input);
}

// The only keys that the app keeps while the keyboard is on a phone.
window.addEventListener('keydown', (event) => {
  const { code, ctrlKey, altKey } = event;
  if (ctrlKey === altKey || event.shiftKey || event.metaKey) return;
  const mark = altKey ? /^Digit([1-9])$/.exec(code)?.[1] : undefined;
  if (!mark && !(ctrlKey && code === 'KeyK')) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
  if (dialog) {
    if (!mark && dialog.matches('.palette')) dialog.close();
  } else if (mark) goToDevice(Number(mark));
  else showPalette();
}, true);
window.addEventListener('keydown', (event) => {
  if (document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape' && !event.defaultPrevented && (closeMenus(undefined, true) || escapeDrawer())) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);
window.addEventListener('keydown', (event) => {
  // A phone has already taken what it gets.
  if (event.defaultPrevented || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
  const dialog = document.querySelector('dialog[open]');
  if (/^[1-6]$/.test(event.key)) {
    event.preventDefault();
    if (!dialog) showTab(tabs[Number(event.key) - 1]);
  } else if (event.key === 'Enter' && !dialog && viewingProject()) {
    event.preventDefault();
    if (!event.repeat) project.run();
  } else if (event.code === 'KeyF' && !dialog && focusFilter()) {
    event.preventDefault();
  }
});
let asking = false;

/** Returns whether the app may close. */
async function beforeClose() {
  const proxied = () => devices.filter(({ state, serial }) => state === 'device' && throughAdb(proxies.get(serial)?.address));
  const phones = proxied();
  if (phones.length) {
    const turnOff = 'Tắt proxy rồi đóng';
    const answer = await choose('Proxy vẫn đang bật', ['Đóng, giữ proxy', turnOff],
      `${phones.map(({ model }) => model).join(', ')} sẽ mất mạng khi rút cáp hoặc tắt Burp, cho tới khi tắt proxy.`);
    if (!answer) return false;
    if (answer === turnOff) {
      await Promise.all(phones.map(turnOffProxy));
      if (proxied().length) {
        reportError('App chưa đóng vì còn máy chưa tắt được proxy.');
        return false;
      }
    }
  }
  await Promise.all([...screens.values()].map((screen) => screen.stopRecording()));
  return true;
}

void getCurrentWindow().onCloseRequested(async (event) => {
  if (asking) {
    event.preventDefault();
    return;
  }
  asking = true;
  // An error must not keep the window open.
  if (!await beforeClose().catch(() => true)) event.preventDefault();
  asking = false;
});
// Text from adb may name a phone, so only real errors are kept.
const recordError = (error: unknown) => {
  if (error instanceof Error) void invoke('record_error', { message: `${error}\n${error.stack}` }).catch(() => {});
};
window.addEventListener('error', (event) => recordError(event.error));
window.addEventListener('unhandledrejection', (event) => recordError(event.reason));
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
void listen<{ width: number }>('tauri://resize', ({ payload }) => {
  if (minimized === (payload.width === 0)) return;
  minimized = !minimized;
  layout();
});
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
  moveScreens(() => target[isBefore ? 'after' : 'before'](dragged));
};

listenForApks((serial) => connections.find((device) => device.serial === serial));
const project = setupRunPage(openDeviceScreen, layout);
const bulk = setupBulk({ withDeviceLock, isDeviceBusy: (serial) => busy.has(serial), enableProxy, disableProxy, installCa, rebootDevice,
  openScreen: openLockedScreen, showScreens: () => { if (activeTab === 'devices') showTab('screens'); } });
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
  if (activeTab === 'devices' && !isToolBusy(serial) && fridaReads.has(serial)) void readFridaCell(serial);
  if (viewingOverview() && device && deviceSerials(device).includes(serial) && !deviceSerials(device).some(isToolBusy)) void loadOverviewFrida();
});
selectFridaSection(config.fridaSection);
openProjectScreen.onclick = () => {
  const device = project.focusedDevice();
  if (device) void openDeviceScreen(device).then(layout);
};
broadcastButton.onclick = () => {
  broadcast.enabled = !broadcast.enabled;
  layout();
};
onSubmit('#connect', 'Đang kết nối…', 'Đã kết nối.', 'connect_device');
onSubmit('#pair', 'Đang ghép nối…', 'Đã ghép nối. Giờ hãy kết nối bằng địa chỉ trong màn hình Gỡ lỗi không dây.', 'pair_device');
void poll();
void checkUpdate();
