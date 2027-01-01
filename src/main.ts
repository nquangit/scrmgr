import { invoke } from '@tauri-apps/api/core';
import { BORDER, CONTROLS, GAP, HEADER, chromeWidth, fitScreenRows, fitScreens } from './layout.ts';
import { openScreen, qualities, type Screen } from './screen.ts';
import { config, save } from './store.ts';
import { reportError, reportPoll, showForgetNotice, withNotice } from './notice.ts';
import { logRequests, setToolDevices, setToolTarget, showToolTab } from './tools.ts';
import { closeDrawer, escapeDrawer, openDeviceDrawer, setDrawerDevices } from './drawer.ts';
import { restoreAdbScroll } from './console.ts';
import { listenForApks } from './install.ts';
import { rowMenu } from './menu.ts';
import { Broadcast } from './broadcast.ts';
import { mergeConnections, type Device, type MergedDevice } from './devices.ts';
import { followApp, restoreLogScroll } from './log.ts';

const SAVED = 'saved';
const stateLabels = new Map([
  [SAVED, 'chưa kết nối'],
  ['unauthorized', 'chưa cho phép gỡ lỗi, hãy chấp nhận trên điện thoại'],
  ['offline', 'ngoại tuyến'],
]);

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const grid = $('#screens');
const choices = $('#screen-choices');
const badge = $('#screen-count');
const tabs = ['screens', 'devices', 'apps', 'frida', 'log', 'adb'] as const;
type Tab = (typeof tabs)[number];
let activeTab: Tab = 'devices';
let current: string | undefined;
let zoomed = false;
let autoSingle = false;
let renderedChoices = '';

const screens = new Map<string, Screen>();
const busy = new Set<string>();
const broadcast = new Broadcast();
const broadcastButton = $('#broadcast');
/** Every ready connection, including those merged into one row of `devices`. */
let connections: Device[] = [];
let devices: MergedDevice[] = [];
let rendered = '';
let refreshQueue = Promise.resolve();

function showTab(tab: Tab) {
  if (tab === activeTab) return;
  closeMenus();
  closeDrawer();
  activeTab = tab;
  for (const name of tabs) {
    const button = $<HTMLButtonElement>(`[data-tab="${name}"]`);
    const current = name === tab;
    $(`#tab-${name}`).hidden = !current;
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $(`[data-tab="${tab}"]`).focus({ preventScroll: true });
  layout();
  if (tab === 'adb') restoreAdbScroll();
  if (tab === 'log') restoreLogScroll();
  showToolTab(tab === 'apps' || tab === 'frida' ? tab : undefined);
}

function openTool(serial: string, tab: 'apps' | 'frida') {
  setToolTarget(devices.find((d) => d.others?.some((other) => other.serial === serial))?.serial ?? serial);
  showTab(tab);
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

async function onDevice(device: Device, progress: string, done: string, action: () => Promise<unknown>) {
  if (busy.has(device.serial)) return;
  busy.add(device.serial);
  const quality = screens.get(device.serial)?.element.querySelector('select');
  if (quality) quality.disabled = true;
  render();
  await withNotice(progress, async () => {
    await action();
    return done;
  }, device.model);
  await refresh();
  busy.delete(device.serial);
  const currentQuality = screens.get(device.serial)?.element.querySelector('select');
  if (currentQuality) currentQuality.disabled = false;
  render();
}

/** Opens a screen, in the place of `replaced` if given. */
async function open(device: Device, replaced?: Screen) {
  const { serial } = device;
  const saved = config.devices[serial];
  const screen = await openScreen(serial, {
    quality: saved?.quality && saved.quality in qualities ? saved.quality : 'medium',
    ratio: replaced?.ratio,
    onResize: layout,
    onTools(trigger, fallback) {
      openDeviceDrawer(trigger, device, openTool, fallback);
    },
    onInput(message) {
      broadcast.send(message, [...screens.values()].filter((other) => other !== screen));
    },
    onZoom() {
      current = serial;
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
  if (!replaced && (zoomed || autoSingle)) current = serial;
  replaced?.setVisible(false);
  replaced?.close();
  layout();
}

function screenElements() {
  return [...grid.querySelectorAll<HTMLElement>('.screen')];
}

function renderChoices(elements: HTMLElement[]) {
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
        current = serial;
        layout();
      };
      return button;
    }));
  }
  for (const choice of choices.querySelectorAll('button')) {
    choice.setAttribute('aria-pressed', String(choice.dataset.serial === current));
  }
}

function layout() {
  $('#no-screens').hidden = screens.size > 0;
  badge.textContent = String(screens.size);
  badge.hidden = screens.size === 0;
  const elements = screenElements();
  if (!current || !screens.has(current)) current = elements[0]?.dataset.serial;
  if (elements.length < 2) zoomed = broadcast.enabled = false;
  broadcastButton.hidden = elements.length < 2;
  broadcastButton.textContent = broadcast.enabled ? `Đồng loạt: ${elements.length} máy` : 'Đồng loạt';
  broadcastButton.setAttribute('aria-pressed', String(broadcast.enabled));
  grid.classList.toggle('broadcast', broadcast.enabled);
  const width = grid.offsetWidth;
  const height = grid.offsetHeight;
  if (!width || !height) {
    for (const screen of screens.values()) screen.setVisible(false);
    return;
  }

  const side = innerHeight < 600;
  const columns = config.layout === 'row' ? elements.length : /^[1-4]$/.test(config.layout) ? Number(config.layout) : undefined;
  const ratios = elements.map((element) => screens.get(element.dataset.serial!)!.ratio);
  const availableWidth = width - 2 * GAP;
  // Keep the automatic threshold independent of the device picker.
  const rows = fitScreenRows(ratios, availableWidth, height + choices.offsetHeight - 2 * GAP, side, columns);
  autoSingle = columns === undefined && elements.length > 1 && rows.some((row) => row.some(([w]) => w < 150));
  const single = zoomed || autoSingle;
  choices.hidden = !single || elements.length < 2;
  if (!choices.hidden) renderChoices(elements);
  const selected = single && current ? screens.get(current) : undefined;
  const singleSize = selected && fitScreens([selected.ratio], availableWidth, grid.offsetHeight - 2 * GAP, side)[0];

  closeMenus();
  const focused = document.activeElement;
  const containers = [...grid.querySelectorAll<HTMLElement>('.screen-row')];
  let index = 0;
  for (const [rowIndex, row] of rows.entries()) {
    let container = containers[rowIndex];
    if (!container) {
      container = document.createElement('div');
      container.className = 'screen-row';
      grid.append(container);
    }
    for (const [column, size] of row.entries()) {
      const element = elements[index++];
      const serial = element.dataset.serial!;
      const screen = screens.get(serial)!;
      const isCurrent = serial === current;
      element.hidden = single && !isCurrent;
      screen.setVisible(activeTab === 'screens' && !element.hidden);
      screen.zoomButton.hidden = elements.length < 2 || (autoSingle && !zoomed);
      screen.zoomButton.setAttribute('aria-pressed', String(zoomed && isCurrent));

      const [w, h] = isCurrent && singleSize ? singleSize : size;
      const view = element.querySelector<HTMLElement>('.view')!;
      view.style.width = `${w}px`;
      view.style.height = `${h}px`;
      element.style.width = `${Math.max(w, 150) + chromeWidth(side)}px`;
      element.classList.toggle('side', side);
      element.classList.toggle('compact', !side && w < 260);
      if (container.children[column] !== element) container.insertBefore(element, container.children[column] ?? null);
    }
  }
  for (const container of containers.slice(rows.length)) container.remove();
  if (focused instanceof HTMLElement && focused !== document.activeElement && focused.closest('.screen:not([hidden])')) {
    focused.focus({ preventScroll: true });
  }
}

function render() {
  // Rebuilding on every poll would drop keyboard focus.
  const state = JSON.stringify([devices, [...busy], [...screens.keys()]]);
  if (state === rendered) return;
  rendered = state;

  $('#no-devices').hidden = devices.length > 0;
  const groups = {
    ready: devices.filter((d) => d.state === 'device'),
    issues: devices.filter((d) => d.state !== 'device' && d.state !== SAVED),
    saved: devices.filter((d) => d.state === SAVED),
  };
  for (const [group, items] of Object.entries(groups)) {
    const list = $(`#devices-${group}`);
    list.replaceChildren(...items.map(deviceRow));
    list.parentElement!.hidden = items.length === 0;
  }
}

function deviceRow(device: MergedDevice) {
  const { serial, state, model, wifi, others = [] } = device;
  const all: Device[] = [device, ...others];
  const item = document.createElement('li');
  const info = document.createElement('div');
  info.className = 'row-info';
  const name = document.createElement('strong');
  name.textContent = model;
  const detail = document.createElement('small');
  detail.textContent = all.map((d) => `${d.wifi ? 'Wi-Fi' : 'USB'} · ${d.serial}`).join('\n');
  if (state !== 'device') {
    const label = document.createElement('span');
    label.textContent = ` · ${stateLabels.get(state) ?? state}`;
    label.classList.toggle('warn', state !== SAVED);
    detail.append(label);
  }
  info.append(name, detail);
  const actions = document.createElement('div');
  actions.className = 'actions';
  item.append(info, actions);

  const button = (text: string, action: () => void, parent = actions) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.disabled = all.some((d) => busy.has(d.serial));
    b.onclick = action;
    parent.append(b);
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

  const shown = all.find((d) => screens.has(d.serial));
  const screen = shown && screens.get(shown.serial);
  if (state === 'device') {
    button('Ứng dụng', () => openTool(serial, 'apps'));
    button('Frida', () => openTool(serial, 'frida'));
    button(screen ? 'Xem màn hình' : 'Mở màn hình', () => {
      if (shown) {
        current = shown.serial;
        showTab('screens');
      }
      else void onDevice(device, 'Đang mở màn hình…', '', async () => {
        await open(device);
        showTab('screens');
      });
    }).className = 'primary';
  }
  if (screen || wifi || state === 'device') {
    const { menu, items } = rowMenu(`Thao tác khác cho ${model}`);
    actions.append(menu);
    const menuButton = (text: string, action: () => void) => button(text, () => {
      menu.open = false;
      action();
    }, items);
    if (screen) menuButton('Đóng màn hình', screen.close);
    const wireless = all.filter((d) => d.wifi);
    for (const connection of wireless) {
      const label = others.length ? `Ngắt Wi-Fi ${connection.serial}` : 'Ngắt kết nối';
      menuButton(label, () => onDevice(connection, 'Đang ngắt kết nối…', 'Đã ngắt kết nối.',
        () => invoke('disconnect_device', { serial: connection.serial })));
    }
    if (!wireless.length && state === 'device') menuButton('Chuyển sang Wi-Fi', () => onDevice(device, 'Đang bật adb qua Wi-Fi…',
      'Đã kết nối qua Wi-Fi, có thể rút cáp.', () => invoke('enable_wifi', { serial })));
  }
  return item;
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
  setToolDevices(merged.filter((d) => d.state === 'device'));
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

for (const tab of tabs) $(`[data-tab="${tab}"]`).onclick = () => showTab(tab);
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
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || !/^[1-6]$/.test(event.key)) return;
  event.preventDefault();
  showTab(tabs[Number(event.key) - 1]);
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
logRequests.addEventListener('open', (event) => {
  followApp(...(event as CustomEvent<Parameters<typeof followApp>>).detail);
  showTab('log');
});
broadcastButton.onclick = () => {
  broadcast.enabled = !broadcast.enabled;
  layout();
};
onSubmit('#connect', 'Đang kết nối…', 'Đã kết nối.', 'connect_device');
onSubmit('#pair', 'Đang ghép nối…', 'Đã ghép nối. Giờ hãy kết nối bằng địa chỉ trong màn hình Gỡ lỗi không dây.', 'pair_device');
void poll();
