import { invoke } from '@tauri-apps/api/core';
import { openScreen, type Screen } from './screen.ts';

interface Device {
  serial: string;
  state: string;
  model: string;
  wifi: boolean;
}

const stateLabels: Record<string, string> = {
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

async function open({ serial }: Device) {
  const screen = await openScreen(serial, (error) => {
    screens.get(serial)?.element.remove();
    screens.delete(serial);
    layout();
    render();
    if (error) report(error, true);
  });
  screens.set(serial, screen);
  grid.append(screen.element);
  layout();
}

function layout() {
  $('#no-screens').hidden = screens.size > 0;
  // Phones are tall, so favour columns over rows.
  const columns = screens.size <= 4 ? screens.size : Math.ceil(screens.size / 2);
  grid.style.setProperty('--columns', String(Math.max(1, columns)));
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

    const screen = screens.get(device.serial);
    if (screen) button('Đóng màn hình', () => screen.close());
    else if (device.state === 'device') {
      button('Mở màn hình', () => onDevice(device, `Đang mở ${device.model}…`, '', () => open(device))).className = 'primary';
    }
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
  devices = await invoke<Device[]>('list_devices');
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

onSubmit('#connect', 'Đang kết nối…', 'Đã kết nối.', 'connect_device');
onSubmit('#pair', 'Đang ghép nối…', 'Đã ghép nối. Giờ hãy kết nối bằng địa chỉ trong màn hình Gỡ lỗi không dây.', 'pair_device');
void poll();
