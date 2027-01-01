import { invoke } from '@tauri-apps/api/core';
import { deviceSerials as aliases, type MergedDevice } from './devices.ts';
import { reportError, withNotice } from './notice.ts';
import { blocked, mergeApps, usesDevice } from './project.ts';
import { config, save } from './store.ts';
import {
  actOnToolDevice, connectedTarget, installMatchingFrida, invalidateAppNames, isToolBusy,
  readAppNames, readApps, readFrida, rememberedTarget, targetChanges, toolBusyChanges,
} from './tools.ts';

interface Script {
  name: string;
  command: string;
}

interface DeviceRead {
  pending?: Promise<void>;
  apps?: Awaited<ReturnType<typeof readApps>>;
  frida?: Awaited<ReturnType<typeof readFrida>>;
  names?: Map<string, string>;
  error?: string;
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const deviceBusy = (device: MergedDevice) => aliases(device).some(isToolBusy);

function syncList<T, E extends HTMLElement>(
  parent: HTMLElement, entries: T[], key: (entry: T) => string, create: () => E, update: (node: E, entry: T) => void,
) {
  const focused = document.activeElement;
  const existing = new Map(Array.from(parent.children, (node) => [(node as E).dataset.key, node as E]));
  for (const [index, entry] of entries.entries()) {
    const id = key(entry);
    const node = existing.get(id) ?? create();
    existing.delete(id);
    node.dataset.key = id;
    update(node, entry);
    if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] ?? null);
  }
  for (const node of existing.values()) node.remove();
  if (focused instanceof HTMLElement && focused !== document.activeElement && parent.contains(focused) && !focused.hidden) {
    focused.focus({ preventScroll: true });
  }
}

export function setupRunPage(openScreen: (device: MergedDevice) => Promise<unknown>, updateScreens: () => void) {
  const folders = $<HTMLSelectElement>('#project-folder');
  const pick = $<HTMLButtonElement>('#project-pick');
  const remove = $<HTMLButtonElement>('#project-remove');
  const folderState = $('#project-state');
  const scriptList = $('#project-scripts');
  const withDevice = $<HTMLInputElement>('#project-with-device');
  const filter = $<HTMLInputElement>('#project-app-filter');
  const appList = $('#project-apps');
  const attach = $<HTMLInputElement>('#project-attach');
  const deviceList = $('#project-devices');
  const issues = $('#project-issues');
  const run = $<HTMLButtonElement>('#project-run');
  let active = false;
  let fixed = false;
  let folder = config.projects[0] ?? '';
  let folderRequest = 0;
  let readingFolder = false;
  let scripts: Script[] = [];
  let appFromMenu: string | undefined;
  let devices: MergedDevice[] = [];
  let selection: { device: MergedDevice; serials: Set<string> }[] | undefined;
  let deviceKey = '';
  let running = false;
  const reads = new Map<string, DeviceRead>();
  const skipServer = new Set<string>();
  const opened = new Set<string>();

  const selected = () => {
    const target = connectedTarget();
    return fixed ? target ? [target] : [] : devices.filter((d) => selection?.some(({ device }) => device.serial === d.serial));
  };
  const connected = (serial: string) => devices.some((device) => device.serial === serial);
  const settings = () => config.projectSettings[folder] ?? {};

  function setProjects(projects: string[]) {
    config.projects = projects.slice(0, 10);
    for (const project of Object.keys(config.projectSettings)) {
      if (!config.projects.includes(project)) delete config.projectSettings[project];
    }
    save();
  }

  function remember(project: string) {
    setProjects([project, ...config.projects.filter((item) => item !== project)]);
  }

  function chooseDevice(device: MergedDevice) {
    return { device, serials: new Set(aliases(device)) };
  }

  function defaultSelection() {
    const target = rememberedTarget();
    if (!fixed && !selection && target) selection = [chooseDevice(target)];
  }

  function showFolderState(message = '', error = false) {
    folderState.textContent = message;
    folderState.classList.toggle('error', error);
    folderState.hidden = !message;
  }

  async function loadFolder(project: string) {
    const request = ++folderRequest;
    if (project !== folder) {
      scripts = [];
      filter.value = '';
    }
    folder = project;
    folders.replaceChildren(...config.projects.map((path) => {
      const name = path.split(/[\\/]/).filter(Boolean).at(-1);
      return new Option(name && name !== path ? `${name} · ${path}` : path, path);
    }));
    folders.value = folder;
    folders.title = folder;
    $('#project-empty').hidden = Boolean(folder);
    $('#project-heading').hidden = folders.hidden = remove.hidden = !folder;
    readingFolder = Boolean(folder);
    showFolderState(folder ? 'Đang đọc package.json…' : '');
    render();
    if (!folder) return;

    try {
      const result = await invoke<Script[]>('frida_project', { folder });
      if (request !== folderRequest) return;
      scripts = result.sort((a, b) => Number(b.name === 'dev') - Number(a.name === 'dev'));
      if (appFromMenu) {
        // The app is only used by an action that runs on a device.
        const script = [action(), ...scripts].find(needsDevice);
        config.projectSettings[folder] = { ...settings(), package: appFromMenu, script: script?.name ?? settings().script };
        appFromMenu = undefined;
        save();
      }
      showFolderState();
    } catch (error) {
      if (request !== folderRequest) return;
      scripts = [];
      showFolderState(String(error) || 'Không đọc được package.json.', true);
    }
    readingFolder = false;
    render();
  }

  function readDevice(device: MergedDevice, invalidate = false) {
    const { serial } = device;
    const state = { ...reads.get(serial) };
    if (invalidate) {
      state.names = undefined;
      invalidateAppNames(serial);
    }
    reads.set(serial, state);
    state.pending = Promise.all([readFrida(serial), readApps(serial)]).then(([frida, apps]) => {
      if (reads.get(serial) !== state) return;
      Object.assign(state, { frida, apps, error: undefined });
    }, (error) => {
      if (reads.get(serial) !== state) return;
      Object.assign(state, { error: String(error) || 'Không đọc được thiết bị.' });
    }).finally(() => {
      if (reads.get(serial) !== state) return;
      state.pending = undefined;
      render();
    });
    void readAppNames(device).then((names) => {
      if (reads.get(serial) !== state || !names) return;
      state.names = names;
      if (!state.pending) render();
    });
  }

  function action() {
    return scripts.find(({ name }) => name === settings().script) ?? scripts[0];
  }

  function needsDevice(script: Script) {
    const value = settings().device?.[script.name];
    return typeof value === 'boolean' ? value : usesDevice(script.name, script.command);
  }

  function problem(device: MergedDevice, packageName: string, attachMode: boolean) {
    if (!connected(device.serial)) return { kind: 'offline', message: 'Đã ngắt kết nối' };
    const state = reads.get(device.serial);
    if (deviceBusy(device)) return { kind: 'busy', message: 'Thiết bị đang bận' };
    if (state?.error) return { kind: 'error', message: state.error };
    if (!state?.frida || state.pending) return { kind: 'reading', message: 'Đang kiểm tra thiết bị…' };
    const [status, version] = state.frida;
    const app = state.apps?.find((item) => item.package === packageName);
    return blocked({
      running: status.running.map(({ name }) => name), version, installed: !packageName || Boolean(app),
      skipServer: aliases(device).some((serial) => skipServer.has(serial)),
    }) ?? (attachMode && packageName && !app?.pids.length ? { kind: 'app', message: 'App chưa chạy' } : undefined);
  }

  function selectApp(packageName: string) {
    config.projectSettings[folder] = { ...settings(), package: packageName };
    save();
    render();
    appList.scrollTop = 0;
  }

  function renderApps(picked: MergedDevice[], packageName: string) {
    const all = mergeApps(picked.map(({ serial }) => {
      const state = reads.get(serial);
      return (state?.apps ?? []).map((app) => ({ ...app, name: state?.names?.get(app.package) }));
    }));
    const query = filter.value.trim();
    const text = query.toLowerCase();
    const shown = all.filter((app) => app.package !== packageName && (text
      ? app.package.toLowerCase().includes(text) || app.name?.toLowerCase().includes(text) : app.user));
    const manualApp = (pkg: string) => ({ package: pkg, user: false, devices: 0, running: false });
    if (packageName) shown.unshift(all.find((app) => app.package === packageName) ?? manualApp(packageName));
    if (query !== packageName && /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/i.test(query) && !all.some((app) => app.package === query)) {
      shown.push(manualApp(query));
    }
    syncList(appList, shown, (app) => app.package, () => {
      const button = document.createElement('button');
      button.append(document.createElement('strong'), document.createElement('small'));
      return button;
    }, (button, app) => {
      const pressed = app.package === packageName;
      button.setAttribute('aria-pressed', String(pressed));
      button.querySelector('strong')!.textContent = app.name ?? (app.devices || pressed ? app.package : `Dùng ${app.package}`);
      const detail = [app.name ? app.package : '', picked.length > 1 ? `${app.devices}/${picked.length} máy` : '', app.running ? 'đang chạy' : ''];
      const description = button.querySelector('small')!;
      description.textContent = detail.filter(Boolean).join(' · ');
      description.hidden = !description.textContent;
      button.onclick = () => selectApp(app.package);
    });
  }

  function installServer(device: MergedDevice, version: string) {
    if (deviceBusy(device)) return;
    void actOnToolDevice(device, `Đang cài và chạy frida-server ${version}…`,
      (serial, update) => installMatchingFrida(serial, version, update));
  }

  function renderDevices(packageName: string) {
    const target = rememberedTarget();
    const offline = (selection ?? []).map(({ device }) => device).filter((device) => !connected(device.serial));
    const visible = fixed ? target ? [target] : [] : [...devices, ...offline];
    const rows = visible.map((device) => ({
      device, picked: fixed || selection?.some((item) => item.device.serial === device.serial),
      issue: problem(device, packageName, attach.checked),
    }));
    const label = ({ model, serial }: MergedDevice) => rows.filter(({ device }) => device.model === model).length > 1
      ? `${model} (${serial})` : model;
    $('#project-devices-empty').hidden = devices.length > 0;
    if (!fixed) syncList(deviceList, rows, ({ device }) => device.serial, () => {
      const node = document.createElement('label');
      node.className = 'inline';
      node.innerHTML = '<input type="checkbox"><span><strong></strong> <small></small></span>';
      return node;
    }, (node, { device, picked, issue }) => {
      const box = node.querySelector('input')!;
      box.checked = Boolean(picked);
      node.querySelector('strong')!.textContent = label(device);
      node.querySelector('small')!.textContent = reads.get(device.serial)?.pending || issue?.kind === 'reading' ? 'đang kiểm tra…'
        : issue ? 'chưa chạy được' : opened.has(device.serial) ? 'đã mở terminal' : 'sẵn sàng';
      box.onchange = () => {
        selection = (selection ?? []).filter((item) => item.device.serial !== device.serial);
        if (box.checked) {
          selection.push(chooseDevice(device));
          readDevice(device);
        }
        render();
        updateScreens();
      };
    });
    const focusedControl = document.activeElement as HTMLElement | null;
    const focused = focusedControl?.closest<HTMLElement>('#project-issues li');
    const problems = rows.flatMap(({ device, picked, issue }) => picked && issue ? [{ device, issue }] : []);
    syncList(issues, problems, ({ device }) => device.serial, () => {
      const node = document.createElement('li');
      node.innerHTML = '<small></small><div class="actions"><button></button><button>Vẫn chạy</button><button>Thử lại</button></div>';
      return node;
    }, (node, { device, issue }) => {
      const { serial } = device;
      const read = reads.get(serial);
      const version = read?.frida?.[1];
      const message = node.querySelector('small')!;
      message.textContent = `${label(device)} · ${issue.message}`;
      message.className = issue.kind === 'error' ? 'error' : '';
      const [install, bypass, retry] = node.querySelectorAll('button');
      install.hidden = issue.kind !== 'server' || !version;
      install.textContent = `Cài và chạy ${version ?? ''}`;
      install.onclick = () => { if (version) installServer(device, version); };
      bypass.hidden = issue.kind !== 'server';
      bypass.onclick = () => {
        const item = fixed ? undefined : selection?.find(({ device }) => device.serial === serial);
        for (const alias of item?.serials ?? aliases(device)) skipServer.add(alias);
        render();
      };
      retry.hidden = issue.kind !== 'error';
      retry.setAttribute('aria-disabled', String(Boolean(read?.pending)));
      retry.onclick = () => {
        if (read?.pending) return;
        readDevice(device, true);
        render();
      };
    });
    if (focused && (!focused.isConnected || focusedControl?.hidden)) {
      const label = Array.from(deviceList.children).find((node) => (node as HTMLElement).dataset.key === focused.dataset.key);
      (fixed ? $('#frida-refresh') : label?.querySelector('input'))?.focus({ preventScroll: true });
    }
    return rows.filter(({ picked, issue }) => picked && !issue).length;
  }

  function render() {
    if (!active) return;
    const script = action();
    const deviceAction = Boolean(script && needsDevice(script));
    const packageName = settings().package ?? '';
    $('#project-actions').hidden = !script;
    $('#project-app').hidden = $('#project-device-view').hidden = !deviceAction;
    $('#project-host-only').hidden = !script || deviceAction;
    $('#project-run-footer').hidden = !folder;
    withDevice.checked = deviceAction;
    syncList(scriptList, scripts, ({ name }) => name, () => document.createElement('button'), (button, item) => {
      button.textContent = item.name;
      button.title = item.command;
      button.setAttribute('aria-pressed', String(script === item));
      button.onclick = () => {
        config.projectSettings[folder] = { ...settings(), script: item.name };
        save();
        render();
      };
    });
    const count = fixed ? Number(Boolean(rememberedTarget())) : selection?.length ?? 0;
    let ready = 0;
    if (deviceAction) {
      renderApps(selected(), packageName);
      ready = renderDevices(packageName);
    }
    const runCount = ready || count;
    run.textContent = deviceAction && runCount > 1 ? `Chạy trên ${runCount} máy` : script && !deviceAction ? `Chạy ${script.name}` : 'Chạy';
    const missing = !script ? 'Chưa có action để chạy' : deviceAction && !packageName ? 'Chọn app'
      : deviceAction && !count ? 'Chọn thiết bị' : '';
    const noReady = deviceAction && !ready;
    const checking = selected().some(({ serial }) => reads.get(serial)?.pending);
    run.disabled = !running && (Boolean(missing) || (noReady && !checking));
    run.setAttribute('aria-disabled', String(running || readingFolder || Boolean(missing) || noReady));
    $('#project-run-state').textContent = running ? 'Đang chuẩn bị chạy…' : readingFolder ? 'Đang đọc action…'
      : missing || (noReady ? (checking ? 'Đang kiểm tra thiết bị…' : 'Chưa có máy sẵn sàng')
        : deviceAction && ready < count ? `Bỏ qua ${count - ready} máy chưa sẵn sàng` : '');
  }

  pick.onclick = async () => {
    if (pick.getAttribute('aria-disabled') === 'true') return;
    pick.setAttribute('aria-disabled', 'true');
    try {
      const project = await invoke<string | null>('pick_folder', { start: folder });
      if (project) {
        remember(project);
        await loadFolder(project);
      }
    } catch (error) {
      reportError(String(error));
    } finally {
      pick.removeAttribute('aria-disabled');
    }
  };
  folders.onchange = () => {
    remember(folders.value);
    void loadFolder(folders.value);
  };
  remove.onclick = () => {
    setProjects(config.projects.filter((project) => project !== folder));
    void loadFolder(config.projects[0] ?? '');
    if (!folder) pick.focus();
  };
  withDevice.onchange = () => {
    const script = action();
    if (!script) return;
    const current = settings();
    config.projectSettings[folder] = { ...current, device: { ...current.device, [script.name]: withDevice.checked } };
    save();
    render();
  };
  filter.oninput = () => {
    renderApps(selected(), settings().package ?? '');
    appList.scrollTop = 0;
  };
  for (const mode of document.querySelectorAll<HTMLInputElement>('input[name="project-mode"]')) mode.onchange = render;

  run.onclick = async () => {
    const script = action();
    if (run.getAttribute('aria-disabled') === 'true' || !script) return;
    const project = folder;
    const deviceAction = needsDevice(script);
    const packageName = settings().package ?? '';
    const attachMode = attach.checked;
    const picked = selected();
    running = true;
    render();
    try {
      if (!deviceAction) {
        await withNotice(`Đang chạy ${script.name}…`, async () => {
          await invoke('frida_run_script', { project, script: script.name });
          return `Đã mở terminal chạy ${script.name}.`;
        });
        return;
      }
      for (const device of picked) {
        opened.delete(device.serial);
        readDevice(device);
      }
      render();
      await Promise.all(picked.map(async ({ serial }) => {
        let pending: DeviceRead['pending'];
        while ((pending = reads.get(serial)?.pending)) await pending;
      }));
      await Promise.all(picked.filter((device) => !problem(device, packageName, attachMode)).map(async (device) => {
        await openScreen(device).catch((error) => reportError(String(error), device.model));
        if (!connected(device.serial)) return;
        if (deviceBusy(device)) {
          reportError('Thiết bị đang bận. Chưa mở terminal.', device.model);
          return;
        }
        await actOnToolDevice(device, 'Đang mở project Frida…', async (serial) => {
          await invoke('frida_run_project', { serial, package: packageName, attach: attachMode, project, script: script.name });
          opened.add(serial);
          return `Đã mở terminal chạy ${script.name} với ${packageName}.`;
        });
      }));
    } finally {
      running = false;
      render();
    }
  };

  $('#frida-refresh').addEventListener('click', () => {
    if (!active) return;
    for (const device of selected()) readDevice(device, true);
    void loadFolder(folder);
  });
  targetChanges.addEventListener('change', () => {
    if (!active || !fixed) return;
    for (const device of selected()) if (!reads.has(device.serial)) readDevice(device);
    render();
  });
  toolBusyChanges.addEventListener('change', (event) => {
    if (!active) return;
    const { detail: serial } = event as CustomEvent<string>;
    const device = devices.find((item) => aliases(item).includes(serial));
    if (!device) return;
    if (!deviceBusy(device) && (!fixed || selected().some((item) => item.serial === device.serial))) readDevice(device);
    render();
  });

  return {
    setActive(value: boolean, fixedDevice: boolean) {
      if (active === value && fixed === fixedDevice) return;
      const wasActive = active;
      fixed = fixedDevice;
      active = value;
      if (!active) return;
      defaultSelection();
      for (const device of fixed ? selected() : devices) readDevice(device);
      if (!wasActive) void loadFolder(folder);
      else render();
    },
    setDevices(ready: MergedDevice[]) {
      const key = JSON.stringify(ready);
      if (key === deviceKey) return;
      deviceKey = key;
      devices = ready;
      for (const item of selection ?? []) {
        const device = ready.find((device) => device.serial === item.device.serial)
          ?? ready.find((device) => aliases(device).some((serial) => item.serials.has(serial)));
        if (!device) continue;
        item.device = device;
        for (const serial of aliases(device)) item.serials.add(serial);
      }
      selection = selection?.filter((item, index, all) => all.findIndex(({ device }) => device.serial === item.device.serial) === index);
      for (const serial of reads.keys()) {
        if (connected(serial)) continue;
        reads.delete(serial);
        opened.delete(serial);
      }
      if (!active) return;
      defaultSelection();
      for (const device of fixed ? selected() : ready) if (!reads.has(device.serial)) readDevice(device);
      render();
      updateScreens();
    },
    includes(serial: string) {
      return selected().some((device) => aliases(device).includes(serial));
    },
    openFor(packageName: string) {
      $<HTMLInputElement>('input[name="project-mode"]:not(#project-attach)').checked = true;
      filter.value = '';
      appFromMenu = packageName;
      if (active && !readingFolder) void loadFolder(folder);
    },
  };
}
