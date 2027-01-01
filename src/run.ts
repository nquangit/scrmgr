import { invoke } from '@tauri-apps/api/core';
import { deviceSerials as aliases, type MergedDevice } from './devices.ts';
import { arrowKeys } from './arrows.ts';
import { animate } from './motion.ts';
import { syncList } from './list.ts';
import { markBadge } from './marks.ts';
import { reportError, withNotice } from './notice.ts';
import { blocked, mergeApps, usesDevice } from './project.ts';
import { computerRun, setupRuns, type Run } from './runs.ts';
import { config, save } from './store.ts';
import {
  actOnToolDevice, connectedTarget, installMatchingFrida, invalidateAppNames, isToolBusy,
  readAppNames, readApps, readFrida, rememberedTarget, targetChanges, toolBusyChanges, type ToolAction,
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

/** A phone in the device row, or output that belongs to none of them. */
interface Entry {
  ids: string[];
  label: string;
  picked: boolean;
  device?: MergedDevice;
  run?: Run;
  issue?: { kind: string; message: string };
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const deviceBusy = (device: MergedDevice) => aliases(device).some(isToolBusy);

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
  const restart = $<HTMLInputElement>('input[name="project-mode"]:not(#project-attach)');
  const deviceList = $('#project-devices');
  const screenSlot = $('#project-screen-slot');
  const run = $<HTMLButtonElement>('#project-run');
  const runIn = $<HTMLSelectElement>('#project-run-in');
  const runs = setupRuns(render);
  const screenToggle = $<HTMLButtonElement>('#project-screen-toggle');
  const controlsToggle = $<HTMLButtonElement>('#project-controls-toggle');
  arrowKeys(appList, filter);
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
  /** The last action that failed on a phone. */
  const failures = new Map<string, string>();
  /** Whose screen and output are shown: the serials of a phone or the key of a run on the computer. Everything if not set. */
  let focused: string[] | undefined;
  /** Phones picked last time, picked again when they connect. */
  const lastPicked = new Set(config.projectDevices);

  const selected = () => {
    const target = connectedTarget();
    return fixed ? target ? [target] : [] : devices.filter((d) => selection?.some(({ device }) => device.serial === d.serial));
  };
  const connected = (serial: string) => devices.some((device) => device.serial === serial);
  const hasFocus = (ids: string[]) => Boolean(focused?.some((id) => ids.includes(id)));
  const settings = () => config.projectSettings[folder] ?? {};

  function showControls(shown: boolean) {
    config.projectControls = shown;
    $('#frida-project').classList.toggle('controls-collapsed', !shown);
    controlsToggle.setAttribute('aria-expanded', String(shown));
    controlsToggle.title = shown ? 'Thu gọn cột Project' : 'Mở cột Project';
    controlsToggle.setAttribute('aria-label', controlsToggle.title);
  }
  showControls(config.projectControls);
  controlsToggle.onclick = () => {
    showControls(!config.projectControls);
    save();
    render();
    // Only the content: a column that grows slowly would resize the screens again and again.
    for (const part of document.querySelectorAll('.project-fields, #project-run-footer')) animate(part, { opacity: [0, 1] }, 120);
  };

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
    if (fixed) return;
    const again = devices.filter((device) => aliases(device).some((serial) => lastPicked.has(serial))
      && !selection?.some((item) => item.device.serial === device.serial));
    if (again.length) selection = [...(selection ?? []), ...again.map(chooseDevice)];
    const target = rememberedTarget();
    if (selection || !target) return;
    selection = [chooseDevice(target)];
    lastPicked.clear();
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
    pick.classList.toggle('primary', !folder);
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
        config.projectSettings[folder] = { ...settings(), package: appFromMenu, attach: false, script: script?.name ?? settings().script };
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
    // A copied command may be used later, so the device need not be ready now.
    if (config.runIn === 'copy') return;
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

  function focusOn(ids?: string[]) {
    focused = ids;
    render();
    updateScreens();
  }

  /** Runs `action` and marks the phone if it fails, as the notice may be gone by then. */
  function act(device: MergedDevice, progress: string, action: ToolAction) {
    return actOnToolDevice(device, progress, async (serial, update) => {
      try {
        return await action(serial, update);
      } catch (error) {
        failures.set(serial, String(error));
        throw error;
      }
    });
  }

  function installServer(device: MergedDevice, version: string) {
    if (deviceBusy(device)) return;
    failures.delete(device.serial);
    void act(device, `Đang cài và chạy frida-server ${version}…`,
      (serial, update) => installMatchingFrida(serial, version, update));
  }

  /** One row for what runs where: the box picks a phone to run on, its name shows its screen and output. */
  function renderDevices(shownRuns: Run[], deviceAction: boolean, packageName: string) {
    const target = rememberedTarget();
    const offline = (selection ?? []).map(({ device }) => device).filter((device) => !connected(device.serial));
    const visible = !deviceAction ? [] : fixed ? target ? [target] : [] : [...devices, ...offline];
    const ids = visible.map(aliases);
    const entries: Entry[] = [
      ...visible.map((device, i) => ({
        ids: ids[i], label: device.model, device, run: shownRuns.find((run) => run.ids.some((id) => ids[i].includes(id))),
        picked: fixed || Boolean(selection?.some((item) => item.device.serial === device.serial)),
        issue: problem(device, packageName, attach.checked),
      })),
      // Output of another action, or of a phone that is gone.
      ...shownRuns.filter((run) => !ids.some((serials) => run.ids.some((id) => serials.includes(id))))
        .map((run) => ({ ids: run.ids, label: run.label, run, picked: false })),
    ];
    if (focused && !entries.some((entry) => hasFocus(entry.ids))) {
      focused = undefined;
      updateScreens();
    }
    const everything = { ids: [''], label: 'Tất cả', picked: false };
    const active = document.activeElement?.closest<HTMLElement>('#project-devices > div');
    syncList<Entry, HTMLDivElement>(deviceList, entries.length > 1 ? [everything, ...entries] : entries, (entry) => entry.ids[0], () => {
      const node = document.createElement('div');
      node.innerHTML = '<input type="checkbox"><button class="project-device"><strong></strong><small></small></button>'
        + '<button class="fix"></button><button class="fix">Bỏ qua kiểm tra</button><button class="fix">Thử lại</button>';
      return node;
    }, (node, entry) => {
      const { device, run, picked, issue, label } = entry;
      const [show, install, bypass, retry] = node.querySelectorAll('button');
      const box = node.querySelector('input')!;
      const state = node.querySelector('small')!;
      const all = entry === everything;
      if (!all && !show.querySelector('.mark')) show.prepend(markBadge(entry.ids[0]));
      node.querySelector('strong')!.textContent = label;
      node.classList.toggle('current', all ? !focused : hasFocus(entry.ids));
      show.setAttribute('aria-pressed', String(node.classList.contains('current')));
      show.title = all ? 'Xem mọi màn hình và đầu ra' : device ? `Xem màn hình và đầu ra của ${label} (${entry.ids[0]})` : run!.title;
      show.onclick = () => focusOn(all ? undefined : entry.ids);

      const read = device && reads.get(device.serial);
      const failure = device && failures.get(device.serial);
      const checking = Boolean(read?.pending) || issue?.kind === 'reading';
      const [text, tone] = run?.command ? [run.stopping ? 'đang dừng' : 'đang chạy', 'on']
        : checking ? ['đang kiểm tra…', ''] : issue ? [issue.message, 'bad']
        : failure ? ['lỗi', 'bad'] : run?.error ? [run.error, 'bad'] : run ? ['đã kết thúc', '']
        : opened.has(entry.ids[0]) ? ['đã mở terminal', ''] : ['sẵn sàng', ''];
      state.hidden = all;
      state.textContent = text;
      state.title = failure ?? '';
      state.dataset.tone = tone;

      box.hidden = !device || fixed;
      box.checked = picked;
      box.setAttribute('aria-label', `Chạy trên ${label}`);
      box.title = box.getAttribute('aria-label')!;
      const version = read?.frida?.[1];
      const server = issue?.kind === 'server' && !run?.command && !checking;
      install.hidden = !server || !version;
      install.textContent = `Cài và chạy ${version ?? ''}`;
      bypass.hidden = !server || !picked;
      retry.hidden = issue?.kind !== 'error' || checking;
      if (!device) return;
      const { serial } = device;
      box.onchange = () => {
        selection = (selection ?? []).filter((item) => item.device.serial !== serial);
        if (box.checked) {
          selection.push(chooseDevice(device));
          readDevice(device);
        }
        lastPicked.clear();
        config.projectDevices = selection.flatMap(({ serials }) => [...serials]);
        save();
        render();
        updateScreens();
      };
      install.onclick = () => { if (version) installServer(device, version); };
      bypass.onclick = () => {
        const item = fixed ? undefined : selection?.find(({ device }) => device.serial === serial);
        for (const alias of item?.serials ?? aliases(device)) skipServer.add(alias);
        render();
      };
      retry.onclick = () => {
        readDevice(device, true);
        render();
      };
    });
    // Keep the keyboard on a phone whose button has gone.
    if (active && !active.contains(document.activeElement?.checkVisibility() ? document.activeElement : null)) {
      (active.isConnected ? active : deviceList.firstElementChild)?.querySelector<HTMLElement>('.project-device')?.focus({ preventScroll: true });
    }
    return entries.filter(({ picked, issue }) => picked && !issue).length;
  }

  function render() {
    if (!active) return;
    const script = action();
    const deviceAction = Boolean(script && needsDevice(script));
    const packageName = settings().package ?? '';
    $('#project-actions').hidden = !script;
    $('#project-app').hidden = !deviceAction;
    $('#project-host-only').hidden = !script || deviceAction;
    screenSlot.hidden = !deviceAction || !config.projectScreens;
    $('#project-run-footer').hidden = !folder;
    withDevice.checked = deviceAction;
    (settings().attach ? attach : restart).checked = true;
    syncList(scriptList, scripts, ({ name }) => name, () => document.createElement('button'), (button, item) => {
      button.textContent = item.name;
      button.title = item.command;
      button.setAttribute('aria-pressed', String(script === item));
      button.tabIndex = script === item ? 0 : -1;
      button.onclick = () => {
        config.projectSettings[folder] = { ...settings(), script: item.name };
        save();
        render();
      };
    });
    const count = fixed ? Number(Boolean(rememberedTarget())) : selection?.length ?? 0;
    if (deviceAction) renderApps(selected(), packageName);
    const shownRuns = runs.list(fixed ? rememberedTarget() ?? null : undefined);
    const ready = renderDevices(shownRuns, deviceAction, packageName);
    runs.render(shownRuns, focused);
    screenToggle.hidden = !deviceAction;
    screenToggle.textContent = !config.projectScreens ? 'Hiện màn hình' : !runs.alone ? 'Ẩn màn hình'
      : runs.alone === 'screens' ? 'Xem đầu ra' : 'Xem màn hình';
    const runCount = ready || count;
    const copying = config.runIn === 'copy';
    run.querySelector('use')!.setAttribute('href', copying ? '#i-copy' : '#i-play');
    run.ariaBusy = String(running);
    run.querySelector('span')!.textContent = deviceAction && runCount > 1 ? `${copying ? 'Chép lệnh cho' : 'Chạy trên'} ${runCount} máy`
      : copying ? 'Chép lệnh' : script && !deviceAction ? `Chạy ${script.name}` : 'Chạy';
    const missing = !script ? 'Chưa có lệnh npm để chạy' : deviceAction && !packageName ? 'Chọn app'
      : deviceAction && !count ? 'Chọn thiết bị' : '';
    const noReady = deviceAction && !ready;
    const checking = selected().some(({ serial }) => reads.get(serial)?.pending);
    run.disabled = !running && (Boolean(missing) || (noReady && !checking));
    run.setAttribute('aria-disabled', String(running || readingFolder || Boolean(missing) || noReady));
    $('#project-run-state').textContent = running ? 'Đang chuẩn bị chạy…' : readingFolder ? 'Đang đọc package.json…'
      : missing || (noReady ? (checking ? 'Đang kiểm tra thiết bị…' : 'Chưa có máy sẵn sàng')
        : deviceAction && ready < count ? `Bỏ qua ${count - ready} máy chưa sẵn sàng` : '');
    // The collapsed column shows neither text.
    run.title = config.projectControls ? 'Ctrl+Enter'
      : `${[run.textContent, $('#project-run-state').textContent].filter(Boolean).join('. ')} (Ctrl+Enter)`;
  }

  // One stop for Tab, where the arrow keys choose, like radio buttons.
  scriptList.onkeydown = (event) => {
    const { key, target } = event;
    if (!/^Arrow/.test(key) || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
    event.preventDefault();
    const button = target as HTMLElement;
    const next = (key === 'ArrowRight' || key === 'ArrowDown' ? button.nextElementSibling : button.previousElementSibling) as HTMLElement | null;
    next?.click();
    next?.focus();
  };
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
  screenToggle.onclick = () => {
    if (config.projectScreens && runs.alone) {
      runs.showScreens(runs.alone === 'output');
    } else {
      config.projectScreens = !config.projectScreens;
      save();
      runs.showScreens(true);
    }
    render();
    updateScreens();
  };
  runIn.value = config.runIn;
  runIn.onchange = () => {
    config.runIn = runIn.value;
    save();
    render();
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
  restart.onchange = attach.onchange = () => {
    config.projectSettings[folder] = { ...settings(), attach: attach.checked };
    save();
    render();
  };

  run.onclick = async () => {
    const script = action();
    if (run.getAttribute('aria-disabled') === 'true' || !script) return;
    const project = folder;
    const deviceAction = needsDevice(script);
    const packageName = settings().package ?? '';
    const attachMode = attach.checked;
    const picked = selected();
    const where = config.runIn;
    const request = (serial?: string) => ({
      run: { project, script: script.name, target: serial ? { serial, package: packageName, attach: attachMode } : null },
    });
    async function launch(serial?: string, device?: MergedDevice) {
      const suffix = device ? ` với ${packageName}` : '';
      if (where === 'app') {
        const app = reads.get(serial ?? '')?.names?.get(packageName) ?? packageName;
        await runs.start(device, project, script!.name, device ? `${script!.name} với ${app}` : script!.name, request(serial));
        // The output already shows it, and a notice would cover the command box.
        return;
      }
      await invoke('frida_open_project', { ...request(serial), terminal: where });
      return `Đã mở terminal chạy ${script!.name}${suffix}.`;
    }
    running = true;
    render();
    try {
      if (where === 'copy') {
        await withNotice('Đang chép lệnh…', async () => {
          const targets = deviceAction ? picked.filter(({ serial }) => connected(serial)) : [undefined];
          const results = await Promise.allSettled(targets.map((device) =>
            invoke<string>('frida_project_command', request(device?.serial))));
          const lines = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
          for (const [i, result] of results.entries()) {
            if (result.status === 'rejected') reportError(String(result.reason), targets[i]?.model);
          }
          if (!lines.length) throw 'Chưa chép được lệnh nào.';
          await navigator.clipboard.writeText(lines.join('\n'));
          return lines.length > 1 ? `Đã chép ${lines.length} lệnh, mỗi máy một dòng.` : 'Đã chép lệnh.';
        });
        return;
      }
      if (!deviceAction) {
        if (focused) focused = [computerRun(project, script.name)];
        await withNotice(`Đang mở ${script.name}…`, () => launch());
        return;
      }
      if (focused && !picked.some((device) => hasFocus(aliases(device)))) focusOn();
      for (const device of picked) {
        opened.delete(device.serial);
        failures.delete(device.serial);
        readDevice(device);
      }
      render();
      await Promise.all(picked.map(async ({ serial }) => {
        let pending: DeviceRead['pending'];
        while ((pending = reads.get(serial)?.pending)) await pending;
      }));
      await Promise.all(picked.filter((device) => !problem(device, packageName, attachMode)).map(async (device) => {
        if (!await openScreen(device)) failures.set(device.serial, 'Chưa mở được màn hình.');
        if (!connected(device.serial)) return;
        if (deviceBusy(device)) {
          reportError('Thiết bị đang bận. Chưa chạy project.', device.model);
          return;
        }
        await act(device, 'Đang mở project Frida…', async (serial) => {
          const message = await launch(serial, device);
          if (where !== 'app') opened.add(serial);
          return message;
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
      if (!active) {
        screenToggle.hidden = true;
        return;
      }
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
        failures.delete(serial);
      }
      const shown = ready.find((device) => hasFocus(aliases(device)));
      if (shown) focused = [...new Set([...focused!, ...aliases(shown)])];
      if (!active) return;
      defaultSelection();
      for (const device of fixed ? selected() : ready) if (!reads.has(device.serial)) readDevice(device);
      render();
      updateScreens();
    },
    includes: (serial: string) => hasFocus([serial]) || selected().some((device) => aliases(device).includes(serial)),
    /** The phone whose screen alone is shown. */
    focusedDevice: () => [...devices, ...selected()].find((device) => hasFocus(aliases(device))),
    focusOn: (serial?: string) => focusOn(serial === undefined ? undefined
      : aliases(devices.find((device) => aliases(device).includes(serial)) ?? { serial })),
    /** Presses the button, if it can be pressed now. */
    run: () => run.click(),
    openFor(packageName: string) {
      filter.value = '';
      runs.restoreSize();
      showControls(true);
      appFromMenu = packageName;
      if (active && !readingFolder) void loadFolder(folder);
    },
  };
}
