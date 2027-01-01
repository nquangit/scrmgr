import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { reportError } from './notice.ts';
import { actOnToolDevice, connectedTarget, invalidateAppNames, isToolBusy, type ToolDevice } from './tools.ts';

const apps = document.querySelector<HTMLElement>('#tab-apps')!;
const isApk = (path: string) => path.toLowerCase().endsWith('.apk');
let highlighted: HTMLElement | undefined;

function highlight(element?: HTMLElement) {
  if (highlighted === element) return;
  highlighted?.classList.remove('apk-drop-target');
  element?.classList.add('apk-drop-target');
  highlighted = element;
}

export function listenForApks(findDevice: (serial: string) => ToolDevice | undefined) {
  let apks = false;
  void getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === 'leave') {
      highlight();
      return;
    }
    if (payload.type === 'enter') apks = payload.paths.length > 0 && payload.paths.every(isApk);
    const { x, y } = payload.position;
    const screen = document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio)?.closest<HTMLElement>('.screen');
    const device = screen ? findDevice(screen.dataset.serial!) : !apps.closest('[hidden]') ? connectedTarget() : undefined;
    if (payload.type !== 'drop') {
      highlight(apks && device && !isToolBusy(device.serial) ? screen ?? apps : undefined);
      return;
    }

    highlight();
    const { paths } = payload;
    if (!paths.length || !paths.every(isApk)) {
      reportError('Chỉ nhận file .apk. Hãy kéo lại các file APK cần cài.');
    } else if (!device) {
      reportError('Hãy thả APK lên màn hình của thiết bị đang kết nối hoặc trong mục Ứng dụng của thiết bị đó.');
    } else if (isToolBusy(device.serial)) {
      reportError('Thiết bị đang bận. Hãy đợi thao tác hiện tại hoàn tất rồi thả lại APK.', device.model);
    } else {
      const label = paths.length === 1 ? paths[0].split(/[\\/]/).at(-1) : `${paths.length} file APK`;
      // Earlier APKs may have been installed even if a later one fails.
      void actOnToolDevice(device, `Đang cài ${label}…`,
        (serial) => invoke<string>('install_apks', { serial, paths }).finally(() => invalidateAppNames(serial)));
    }
  }).catch((error) => reportError(`Không bật được kéo thả APK: ${error}`));
}
