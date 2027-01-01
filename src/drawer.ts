import { invoke } from '@tauri-apps/api/core';
import { wait } from './motion.ts';
import { withNotice } from './notice.ts';
import {
  actOnToolDevice, fridaMatches, isToolBusy, pullApk, readAppNames, readApps, readFrida, requestLog, toolBusyChanges, type ToolDevice,
} from './tools.ts';

const drawer = document.querySelector<HTMLElement>('#drawer')!;
const title = drawer.querySelector<HTMLElement>('#drawer-title')!;
const body = drawer.querySelector<HTMLElement>('.drawer-body')!;
const subtitle = drawer.querySelector<HTMLElement>('#drawer-serial')!;
const quickPanel = body.querySelector<HTMLElement>('#drawer-device')!;
const disconnected = quickPanel.querySelector<HTMLElement>('#quick-disconnected')!;
const appPanel = quickPanel.querySelector<HTMLElement>('#quick-app')!;
const fridaPanel = quickPanel.querySelector<HTMLElement>('#quick-frida')!;
type OpenTool = (serial: string, tab: 'apps' | 'frida') => void;
let ready: ToolDevice[] = [];
let quick: { device: ToolDevice; connected: boolean; openTool: OpenTool } | undefined;
let opener: HTMLButtonElement | undefined;
let fallback: HTMLElement | undefined;

function showDrawer(trigger: HTMLButtonElement, content: HTMLElement, heading: string, serial = '', focusFallback?: HTMLElement) {
  // The same content can be opened from several buttons, and a resize can swap which one is visible.
  if (opener && !content.hidden && subtitle.textContent === serial) {
    closeDrawer(true);
    return false;
  }
  closeDrawer();
  opener = trigger;
  fallback = focusFallback;
  opener.setAttribute('aria-expanded', 'true');
  for (const panel of body.children) (panel as HTMLElement).hidden = panel !== content;
  title.textContent = heading;
  subtitle.textContent = serial;
  subtitle.hidden = !serial;
  drawer.hidden = false;
  body.scrollTop = 0;
  title.focus({ preventScroll: true });
  return true;
}

export function closeDrawer(restoreFocus = false) {
  if (!opener) return;
  const trigger = opener;
  const returnTo = fallback;
  opener = undefined;
  fallback = undefined;
  quick = undefined;
  drawer.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  if (!restoreFocus) return;
  if (!trigger.closest('details:not([open])') && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
  else if (returnTo?.getClientRects().length) returnTo.focus({ preventScroll: true });
}

export function escapeDrawer() {
  if (!opener || !drawer.contains(document.activeElement)) return false;
  closeDrawer(true);
  return true;
}

export function openDeviceDrawer(trigger: HTMLButtonElement, device: ToolDevice, openTool: OpenTool, focusFallback: HTMLElement) {
  const online = ready.find(({ serial }) => serial === device.serial);
  const selected = online ?? device;
  if (!showDrawer(trigger, quickPanel, selected.model, selected.serial, focusFallback)) return;
  quick = { device: selected, connected: Boolean(online), openTool };
  updateQuickDevice();
  if (online) loadQuick();
}

export function setDrawerDevices(devices: ToolDevice[]) {
  ready = devices;
  if (!quick) return;
  const online = ready.find(({ serial }) => serial === quick?.device.serial);
  const connected = Boolean(online);
  if (connected !== quick.connected) {
    quick = { ...quick, device: online ?? quick.device, connected };
    updateQuickDevice();
    if (connected) loadQuick();
  } else if (online && online.model !== quick.device.model) {
    quick.device = online;
    updateQuickDevice();
  }
}

function updateQuickDevice() {
  if (!quick) return;
  const { device, connected } = quick;
  title.textContent = device.model;
  disconnected.textContent = connected ? '' : `${device.model} đã ngắt kết nối`;
  disconnected.hidden = connected;
  if (!connected) {
    appPanel.replaceChildren();
    fridaPanel.replaceChildren();
  }
  updateQuickControls();
}

function updateQuickControls() {
  const locked = !quick?.connected || isToolBusy(quick.device.serial);
  for (const button of quickPanel.querySelectorAll('button')) button.disabled = locked;
}

const loadApps = () => void loadSection(appPanel, readApps, renderQuickApp);
const loadFrida = () => void loadSection(fridaPanel, readFrida, (panel, result) => {
  renderQuickFrida(panel, result, deviceAction, () => {
    if (quick?.connected) quick.openTool(quick.device.serial, 'frida');
  });
});
function loadQuick() {
  loadApps();
  loadFrida();
}

const requests = new Map<HTMLElement, symbol>();
async function loadSection<T>(panel: HTMLElement, read: (serial: string) => Promise<T>, render: (panel: HTMLElement, result: T) => void) {
  const context = quick;
  if (!context?.connected) return;
  const request = Symbol();
  requests.set(panel, request);
  // A retry or reconnect can read the same serial before an earlier request finishes.
  const current = () => quick === context && requests.get(panel) === request;
  if (panel.contains(document.activeElement)) title.focus({ preventScroll: true });
  panel.replaceChildren();
  paragraph(panel, 'Đang đọc…');
  try {
    const result = await read(context.device.serial);
    if (!current()) return;
    panel.replaceChildren();
    render(panel, result);
  } catch (error) {
    if (!current()) return;
    panel.replaceChildren();
    paragraph(panel, String(error) || 'Không đọc được dữ liệu.', 'error');
    button(panel, 'Thử lại', () => void loadSection(panel, read, render));
  }
  updateQuickControls();
}

function paragraph(panel: HTMLElement, text: string, kind = '') {
  const line = document.createElement('p');
  line.textContent = text;
  if (kind) line.className = kind;
  panel.append(line);
  return line;
}

function button(panel: HTMLElement, label: string, action: () => unknown) {
  const control = document.createElement('button');
  control.textContent = label;
  control.onclick = () => void wait(control, action());
  panel.append(control);
}

function actions(panel: HTMLElement) {
  const group = document.createElement('div');
  group.className = 'actions';
  panel.append(group);
  return group;
}

function deviceAction(panel: HTMLElement, label: string, progress: string, action: (serial: string) => Promise<string>) {
  const context = quick;
  button(panel, label, () => {
    if (quick === context && context?.connected) return actOnToolDevice(context.device, progress, action);
  });
}

function renderQuickApp(panel: HTMLElement, apps: Awaited<ReturnType<typeof readApps>>) {
  const app = apps.find(({ foreground }) => foreground);
  if (!app) {
    paragraph(panel, 'Không đọc được app đang hiển thị');
    return;
  }
  const { package: name, pids } = app;
  const detail = `${name} · ${pids.length ? `PID ${pids.join(', ')}` : 'Chưa rõ PID'}`;
  const line = paragraph(panel, detail);
  const context = quick!;
  void readAppNames(context.device).then((names) => {
    const label = names?.get(name);
    if (label && quick === context && line.parentElement === panel) line.textContent = `${label} · ${detail}`;
  });
  const group = actions(panel);
  deviceAction(group, 'Dừng', 'Đang dừng app…', async (serial) => {
    await invoke('stop_app', { serial, package: name });
    return 'Đã dừng app.';
  });
  deviceAction(group, 'Mở lại', 'Đang mở lại app…', async (serial) => {
    await invoke('stop_app', { serial, package: name });
    await invoke('launch_app', { serial, package: name });
    return 'Đã mở lại app.';
  });
  button(group, 'Chép tên', () => void withNotice('', async () => {
    await navigator.clipboard.writeText(name);
    return `Đã chép ${name}`;
  }, quick?.device.model));
  button(group, 'Xem log', () => { if (quick) requestLog(quick.device, name); });
  deviceAction(group, 'Lấy APK', 'Đang lấy APK…', (serial) => pullApk(serial, name));
}

export function renderQuickFrida(
  panel: HTMLElement, [{ installed, running }, version]: Awaited<ReturnType<typeof readFrida>>,
  runAction: typeof deviceAction, openFrida: () => void,
) {
  if (running.length) {
    for (const { name, pid } of running) {
      paragraph(panel, `${name} · PID ${pid}`);
      if (version && !fridaMatches(name, version)) paragraph(panel, `Lệch phiên bản Frida trên máy tính (${version}).`, 'warn');
      runAction(panel, 'Dừng', 'Đang dừng frida-server…', async (serial) => {
        await invoke('frida_kill', { serial, pid });
        return 'Đã dừng frida-server.';
      });
    }
    return;
  }
  const file = version && installed.find((name) => fridaMatches(name, version));
  if (file) {
    paragraph(panel, file);
    runAction(panel, 'Chạy', 'Đang chạy frida-server…', async (serial) => {
      await invoke('frida_start', { serial, file });
      return 'frida-server đang chạy.';
    });
  } else {
    paragraph(panel, version
      ? `Chưa cài frida-server khớp phiên bản ${version}.`
      : 'Không tìm thấy lệnh Frida trên máy tính.');
    button(panel, 'Mở mục Frida', openFrida);
  }
}

quickPanel.querySelector<HTMLButtonElement>('#quick-refresh')!.onclick = loadQuick;
for (const tab of ['apps', 'frida'] as const) {
  quickPanel.querySelector<HTMLButtonElement>(`#quick-open-${tab}`)!.onclick = () => {
    if (quick?.connected) quick.openTool(quick.device.serial, tab);
  };
}
toolBusyChanges.addEventListener('change', (event) => {
  const serial = (event as CustomEvent<string>).detail;
  if (!quick?.connected || quick.device.serial !== serial) return;
  updateQuickControls();
  if (!isToolBusy(serial)) loadQuick();
});

drawer.querySelector<HTMLButtonElement>('#drawer-close')!.onclick = () => closeDrawer(true);
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-drawer]')) {
  const kind = button.dataset.drawer!;
  const content = body.querySelector<HTMLElement>(`#drawer-${kind}`)!;
  button.onclick = () => showDrawer(button, content, kind === 'connect' ? 'Kết nối' : 'Hoạt động');
}
