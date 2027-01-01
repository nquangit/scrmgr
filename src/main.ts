import { invoke } from '@tauri-apps/api/core';
import { columnCount } from './layout.ts';
import { openScreen, qualities, type Screen } from './screen.ts';
import { config, save } from './store.ts';
import { closeTools, openTools } from './tools.ts';

interface Device {
  serial: string;
  state: string;
  model: string;
  wifi: boolean;
}

const SAVED = 'saved';
const stateLabels: Record<string, string> = {
  [SAVED]: 'chưa kết nối',
  unauthorized: 'chưa cho phép gỡ lỗi, hãy chấp nhận trên điện thoại',
  offline: 'ngoại tuyến',
};

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const list = $('#devices');
const grid = $('#screens');
const status = $('#status');

const screens = new Map<string, Screen>();
/** Serials with an action in progress. */
const busy = new Set<string>();
let devices: Device[] = [];
let rendered = '';

function report(message: string, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

/** Runs an action, reports its outcome and refreshes the list. */
async function attempt(progress: string, done: string, action: () => Promise<unknown>) {
  report(progress);
  try {
    await action();
    report(done);
    return true;
  } catch (error) {
    report(String(error), true);
    return false;
  } finally {
    await refresh();
  }
}

async function onDevice(device: Device, progress: string, done: string, action: () => Promise<unknown>) {
  busy.add(device.serial);
  render();
  await attempt(progress, done, action);
  busy.delete(device.serial);
  render();
}

/** Opens a screen, in the place of `replaced` if given. */
async function open(device: Device, replaced?: Screen) {
  const { serial } = device;
  const saved = config.devices[serial];
  const screen = await openScreen(serial, {
    quality: saved?.quality && saved.quality in qualities ? saved.quality : 'medium',
    onQuality(quality) {
      config.devices[serial].quality = quality;
      save();
      void onDevice(device, 'Đang đổi chất lượng…', '', () => open(device, screen));
    },
    onClose(error) {
      screen.element.remove();
      if (screens.get(serial) === screen) screens.delete(serial);
      layout();
      render();
      if (error) report(error, true);
    },
  });
  screens.set(serial, screen);
  if (replaced?.element.isConnected) {
    screen.element.classList.toggle('zoom', replaced.element.classList.contains('zoom'));
    replaced.element.replaceWith(screen.element);
  } else {
    grid.append(screen.element);
  }
  replaced?.close();
  layout();
}

function layout() {
  $('#no-screens').hidden = screens.size > 0;
  grid.style.setProperty('--columns', String(columnCount(screens.size, config.layout)));
  if (!grid.querySelector('.zoom')) grid.classList.remove('zoomed');
}

function render() {
  // Rebuilding on every poll would drop keyboard focus.
  const state = JSON.stringify([devices, [...busy], [...screens.keys()]]);
  if (state === rendered) return;
  rendered = state;

  $('#no-devices').hidden = devices.length > 0;
  list.replaceChildren(...devices.map((device) => {
    const item = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = device.model;
    const detail = document.createElement('small');
    const label = device.state === 'device' ? '' : ` · ${stateLabels[device.state] ?? device.state}`;
    detail.textContent = `${device.wifi ? 'Wi-Fi' : 'USB'} · ${device.serial}${label}`;
    const actions = document.createElement('div');
    actions.className = 'actions';
    const button = (text: string, action: () => void) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.disabled = busy.has(device.serial);
      b.onclick = action;
      actions.append(b);
      return b;
    };

    if (device.state === SAVED) {
      // Serials from wireless debugging discovery have no address; adb reconnects those by itself.
      if (/^[^:]+:\d+$/.test(device.serial)) {
        button('Kết nối', () => onDevice(device, `Đang kết nối ${device.model}…`, 'Đã kết nối.',
          () => invoke('connect_device', { address: device.serial }))).className = 'primary';
      }
      button('Xoá', () => {
        delete config.devices[device.serial];
        save();
        devices = devices.filter((d) => d !== device);
        render();
      });
      item.append(name, detail, actions);
      return item;
    }

    const screen = screens.get(device.serial);
    if (screen) button('Đóng màn hình', () => screen.close());
    else if (device.state === 'device') {
      button('Mở màn hình', () => onDevice(device, `Đang mở ${device.model}…`, '', () => open(device))).className = 'primary';
    }
    if (device.state === 'device') button('Công cụ', () => openTools(device));
    if (device.wifi) {
      button('Ngắt kết nối', () => onDevice(device, 'Đang ngắt kết nối…', 'Đã ngắt kết nối.',
        () => invoke('disconnect_device', { serial: device.serial })));
    } else if (device.state === 'device') {
      button('Chuyển sang Wi-Fi', () => onDevice(device, 'Đang bật adb qua Wi-Fi…', 'Đã kết nối qua Wi-Fi, có thể rút cáp.',
        () => invoke('enable_wifi', { serial: device.serial })));
    }
    item.append(name, detail, actions);
    return item;
  }));
}

async function refresh() {
  const online = await invoke<Device[]>('list_devices');
  for (const { serial, state, model, wifi } of online) {
    const saved = config.devices[serial];
    if (state === 'device' && saved?.model !== model) {
      config.devices[serial] = { ...saved, model, wifi };
      save();
    }
  }
  const offline = Object.entries(config.devices)
    .filter(([serial]) => !online.some((d) => d.serial === serial))
    .map(([serial, { model, wifi }]) => ({ serial, model, wifi, state: SAVED }));
  devices = [...online, ...offline];
  closeTools((serial) => !online.some((d) => d.serial === serial && d.state === 'device'));
  render();
}

async function poll() {
  try {
    await refresh();
  } catch (error) {
    report(String(error), true);
  }
  setTimeout(poll, 2000);
}

function onSubmit(selector: string, progress: string, done: string, command: string) {
  const form = $<HTMLFormElement>(selector);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button')!;
    submit.disabled = true;
    if (await attempt(progress, done, () => invoke(command, Object.fromEntries(new FormData(form))))) form.reset();
    submit.disabled = false;
  };
}

const layoutSelect = $<HTMLSelectElement>('#layout');
layoutSelect.value = config.layout;
layoutSelect.onchange = () => {
  config.layout = layoutSelect.value;
  save();
  layout();
};

// Screens are reordered by dragging their headers.
let dragged: HTMLElement | undefined;
grid.ondragstart = (e) => {
  dragged = (e.target as HTMLElement).closest<HTMLElement>('.screen') ?? undefined;
  e.dataTransfer!.effectAllowed = 'move';
};
grid.ondragend = () => (dragged = undefined);
grid.ondragover = (e) => {
  if (dragged) e.preventDefault();
};
grid.ondrop = (e) => {
  const target = (e.target as HTMLElement).closest<HTMLElement>('.screen');
  if (!dragged || !target || target === dragged) return;
  e.preventDefault();
  const isBefore = dragged.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING;
  if (isBefore) target.after(dragged);
  else target.before(dragged);
};

onSubmit('#connect', 'Đang kết nối…', 'Đã kết nối.', 'connect_device');
onSubmit('#pair', 'Đang ghép nối…', 'Đã ghép nối. Giờ hãy kết nối bằng địa chỉ trong màn hình Gỡ lỗi không dây.', 'pair_device');
void poll();
