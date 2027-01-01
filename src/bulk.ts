import { invoke } from '@tauri-apps/api/core';
import { deviceSerials, retainDeviceSelection, type MergedDevice } from './devices.ts';
import { addActivity, reportError, withNotice } from './notice.ts';
import { config } from './store.ts';
import { installMatchingFrida, invalidateAppNames, isToolBusy, readFridaHostVersion, withToolDeviceLock } from './tools.ts';

type Lock = (serials: readonly string[], action: () => Promise<void>) => Promise<boolean>;
type CaResult = { message: string; needsReboot: boolean };
type Action = (serial: string, update: (message: string) => void) => Promise<string | CaResult>;
type Target = { device: MergedDevice; name: string };

interface DeviceActions {
  withDeviceLock: Lock;
  isDeviceBusy: (serial: string) => boolean;
  enableProxy: (serial: string, address: string) => Promise<string>;
  disableProxy: (serial: string) => Promise<string>;
  installCa: (serial: string, address: string, file?: number[]) => Promise<CaResult>;
  rebootDevice: (serial: string) => Promise<string>;
}

export function pickCaFile(onFile: (file: File) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.der,.cer,.crt,.pem';
  input.onchange = () => {
    const file = input.files?.[0];
    if (file) onFile(file);
  };
  input.click();
}

export async function readCaFile(file: File) {
  // A certificate is far smaller than this, and a cut file is refused.
  return [...new Uint8Array(await file.slice(0, 1 << 16).arrayBuffer())];
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

export function setupBulk({ withDeviceLock, isDeviceBusy, enableProxy, disableProxy, installCa, rebootDevice }: DeviceActions) {
  const toolbar = $('#bulk');
  const group = toolbar.parentElement!;
  const all = $<HTMLInputElement>('#bulk-all');
  const selection = $('#bulk-selection');
  const buttons = toolbar.querySelectorAll('button');
  const result = $('#bulk-result');
  const title = $('#bulk-title');
  const summary = $('#bulk-summary');
  const list = $('#bulk-rows');
  const reboot = $<HTMLButtonElement>('#bulk-reboot');
  let ready: MergedDevice[] = [];
  let selected = new Set<string>();
  let current: symbol | undefined;

  const isBusy = (serial: string) => isDeviceBusy(serial) || isToolBusy(serial);
  const picked = () => ready.filter(({ serial }) => selected.has(serial));

  function update() {
    const devices = picked();
    all.checked = devices.length > 0 && devices.length === ready.length;
    all.indeterminate = devices.length > 0 && !all.checked;
    selection.textContent = devices.length ? `Đã chọn ${devices.length} máy` : 'Tích máy để thao tác cùng lúc';
    const idle = devices.some((device) => !deviceSerials(device).some(isBusy));
    for (const button of buttons) button.disabled = !idle;
  }

  all.onchange = () => {
    selected = new Set(all.checked ? ready.flatMap(deviceSerials) : []);
    for (const box of group.querySelectorAll<HTMLInputElement>('.bulk-select')) box.checked = all.checked;
    update();
  };

  $('#bulk-close').onclick = () => {
    current = undefined;
    result.hidden = true;
    list.replaceChildren();
    reboot.onclick = null;
    group.hidden = !ready.length;
    if (!toolbar.hidden) all.focus();
  };

  function snapshot(): Target[] {
    return picked().map((device) => ({
      device,
      name: ready.some((other) => other !== device && other.model === device.model)
        ? `${device.model} · ${device.serial}` : device.model,
    }));
  }

  function currentConnection(device: MergedDevice) {
    const serials = deviceSerials(device);
    return ready.find((item) => item.serial === device.serial)
      ?? ready.find((item) => deviceSerials(item).some((serial) => serials.includes(serial)));
  }

  async function run(targets: Target[], heading: string, progress: string, lock: Lock, action: Action) {
    if (!targets.length) return;
    const round = current = Symbol();
    let done = 0;
    let errors = 0;
    const total = () => `Xong ${done}/${targets.length} máy${errors ? `, ${errors} lỗi` : ''}`;
    const rows = targets.map((target) => {
      const row = document.createElement('li');
      const name = document.createElement('strong');
      name.textContent = target.name;
      const status = document.createElement('div');
      status.className = 'row-info';
      status.textContent = progress;
      row.append(name, status);
      return { target, row, status, needsReboot: false };
    });
    title.textContent = heading;
    summary.textContent = total();
    list.replaceChildren(...rows.map(({ row }) => row));
    reboot.hidden = true;
    reboot.onclick = null;
    result.hidden = group.hidden = false;

    await Promise.all(rows.map(async (row) => {
      const { target: { device, name }, status } = row;
      const finish = addActivity(progress, 'doing', name);
      const serials = [...new Set([...deviceSerials(device), ...deviceSerials(currentConnection(device) ?? device)])];
      try {
        const acquired = !serials.some(isBusy) && await lock(serials, async () => {
          const value = await action(device.serial, (message) => { status.textContent = message; });
          status.textContent = typeof value === 'string' ? value : value.message;
          row.needsReboot = typeof value !== 'string' && value.needsReboot;
        });
        if (!acquired) throw 'Bỏ qua vì thiết bị đang bận';
        done++;
        finish('done', status.textContent!);
      } catch (error) {
        const message = String(error);
        status.classList.add('error');
        status.textContent = message;
        errors++;
        finish('error', `${heading}: ${message}`);
      }
      if (current === round) summary.textContent = total();
    }));

    if (current === round) {
      const changed = rows.filter(({ needsReboot }) => needsReboot);
      if (changed.length) {
        reboot.hidden = false;
        reboot.textContent = `Khởi động lại ${changed.length} máy để CA có hiệu lực`;
        reboot.onclick = () => {
          const targets = changed.map(({ target }) => ({ ...target, device: currentConnection(target.device) ?? target.device }));
          const names = targets.map(({ name }) => `• ${name}`).join('\n');
          if (!confirm(`Khởi động lại các máy sau để CA có hiệu lực?\n${names}\nMàn hình và Frida sẽ bị ngắt.`)) return;
          void run(targets, 'Khởi động lại', 'Đang khởi động lại điện thoại…', withDeviceLock, rebootDevice);
        };
      }
    }
    if (current !== round || result.closest('[hidden]')) {
      const message = `${heading}: ${total()}`;
      if (errors) reportError(message);
      else void withNotice('', async () => message);
    }
  }

  $('#bulk-enable').onclick = () => {
    const address = config.proxy;
    void run(snapshot(), 'Bật proxy Burp', 'Đang bật proxy…', withDeviceLock, (serial) => enableProxy(serial, address));
  };
  $('#bulk-disable').onclick = () => {
    void run(snapshot(), 'Tắt proxy', 'Đang tắt proxy…', withDeviceLock, disableProxy);
  };
  $('#bulk-burp-ca').onclick = () => {
    const address = config.proxy;
    void run(snapshot(), 'Cài CA từ Burp', 'Đang cài CA…', withDeviceLock, (serial) => installCa(serial, address));
  };
  $('#bulk-file-ca').onclick = () => {
    const targets = snapshot();
    const address = config.proxy;
    pickCaFile((file) => {
      let bytes: Promise<number[]> | undefined;
      void run(targets, `Cài CA từ file: ${file.name}`, 'Đang cài CA…', withDeviceLock,
        async (serial) => installCa(serial, address, await (bytes ??= readCaFile(file))));
    });
  };
  $('#bulk-apks').onclick = async () => {
    const targets = snapshot();
    try {
      const paths = await invoke<string[]>('pick_apks');
      if (!paths.length) return;
      const heading = paths.length === 1 ? `Cài APK: ${paths[0].split(/[\\/]/).at(-1)}` : `Cài ${paths.length} file APK`;
      void run(targets, heading, 'Đang cài APK…', withToolDeviceLock,
        (serial) => invoke<string>('install_apks', { serial, paths }).finally(() => invalidateAppNames(serial)));
    } catch (error) {
      reportError(String(error));
    }
  };
  $('#bulk-frida').onclick = () => {
    let host: ReturnType<typeof readFridaHostVersion> | undefined;
    void run(snapshot(), 'Cài và chạy frida-server', 'Đang kiểm tra phiên bản Frida…', withToolDeviceLock, async (serial, update) => {
      const version = await (host ??= readFridaHostVersion());
      if (!version) throw 'Không tìm thấy lệnh Frida trên máy tính.';
      update(`Đang cài và chạy frida-server ${version}…`);
      return installMatchingFrida(serial, version, update);
    });
  };

  return {
    get ready() { return ready; },
    setDevices(devices: MergedDevice[]) {
      ready = devices;
      selected = retainDeviceSelection(selected, ready);
      toolbar.hidden = ready.length < 2;
      group.hidden = !ready.length && result.hidden;
      update();
    },
    checkbox(device: MergedDevice) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'bulk-select';
      box.dataset.serial = device.serial;
      box.setAttribute('aria-label', `Chọn ${device.model}`);
      box.checked = selected.has(device.serial);
      box.onchange = () => {
        for (const serial of deviceSerials(device)) {
          if (box.checked) selected.add(serial);
          else selected.delete(serial);
        }
        update();
      };
      return box;
    },
    update,
  };
}
