import { Channel, invoke } from '@tauri-apps/api/core';
import { icon as symbol } from './icon.ts';
import { markBadge, markLabel } from './marks.ts';
import * as protocol from './protocol.ts';
import { Action, FINGER_ID } from './protocol.ts';
import { startRecording, type Recording } from './recording.ts';

// Android KeyEvent codes.
const Key = { Home: 3, Back: 4, VolumeUp: 24, VolumeDown: 25, Power: 26, Recents: 187 };
const keyCodes: Record<string, number> = {
  Enter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: Key.Back,
  ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
  Home: 122, End: 123, PageUp: 92, PageDown: 93,
};
const META_SHIFT = 0x1;
const META_CTRL = 0x1000;

// Beyond this many undecoded frames, latency is worse than a jump to the next key frame.
const MAX_QUEUED_FRAMES = 30;

/** Sends control messages in order: one request at a time, later messages wait and go together. */
class ControlQueue {
  private pending: Uint8Array[] = [];
  private busy = false;
  private readonly id: number;

  constructor(id: number) {
    this.id = id;
  }

  async send(message: Uint8Array) {
    this.pending.push(message);
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.pending.length > 0) {
        const messages = this.pending.splice(0);
        const body = new Uint8Array(4 + messages.reduce((sum, m) => sum + m.length, 0));
        new DataView(body.buffer).setUint32(0, this.id);
        let offset = 4;
        for (const m of messages) {
          body.set(m, offset);
          offset += m.length;
        }
        await invoke('send_control', body);
      }
    } catch (error) {
      console.warn('control', error); // the session ended; its empty packet closes the screen
    } finally {
      this.busy = false;
    }
  }
}

export const qualities: Record<string, { label: string; maxSize: number; bitRate: number; maxFps: number }> = {
  low: { label: 'Nhẹ', maxSize: 720, bitRate: 2_000_000, maxFps: 30 },
  medium: { label: 'Vừa', maxSize: 1280, bitRate: 4_000_000, maxFps: 60 },
  high: { label: 'Nét', maxSize: 1920, bitRate: 8_000_000, maxFps: 60 },
  native: { label: 'Gốc', maxSize: 0, bitRate: 16_000_000, maxFps: 60 },
};

export interface Screen {
  element: HTMLElement;
  zoomButton: HTMLButtonElement;
  readonly ratio: number;
  setVisible(visible: boolean): void;
  /** Input repeated from another screen. */
  receive(message: Uint8Array): void;
  /** Resolves once the video is saved, also if that fails. */
  stopRecording(): Promise<unknown>;
  close(): void;
}

interface Options {
  quality: string;
  keepAwake: boolean;
  clipboard: boolean;
  ratio?: number;
  onQuality(quality: string): void;
  onResize(): void;
  /** Everything the user does to the device. */
  onInput(message: Uint8Array): void;
  onZoom(): void;
  onMove(before: boolean): void;
  onScreenshot(): void;
  /** `saved` is the path of the video, once it has ended. */
  onRecord(saved: Promise<string>): void;
  onTools(trigger: HTMLButtonElement, fallback: HTMLElement): void;
  /** Runs when the session ends. `error` says why, unless it was closed here. */
  onClose(error?: string): void;
}

/** Resolves once the device is connected. */
export async function openScreen(serial: string, options: Options): Promise<Screen> {
  const { quality, keepAwake, clipboard, onQuality, onClose, onResize, onInput, onZoom, onMove, onScreenshot, onRecord, onTools } = options;
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false })!;
  let control: ControlQueue | undefined;
  const send = (message: Uint8Array) => void control?.send(message);
  const input = (message: Uint8Array) => {
    send(message);
    onInput(message);
  };
  /** From the stream, as the canvas falls behind while the screen is hidden. */
  let size: protocol.Size | undefined;

  let config = new Uint8Array();
  let waitingForKey = true;
  let visible = false;
  let skippedFrame = false;
  let hasFrame = false;
  let failure: string | undefined;
  let opened = false;
  let ended = false;
  let closing = false;
  let recording: Recording | undefined;
  const decoder = new VideoDecoder({
    output(frame) {
      if (!visible && !recording) {
        skippedFrame = true;
        frame.close();
        return;
      }
      const resized = !hasFrame || canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight;
      if (resized) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        hasFrame = true;
      }
      context.drawImage(frame, 0, 0);
      frame.close();
      if (resized) onResize();
    },
    error(error) {
      failure = `Không giải mã được video: ${error.message}`;
      close();
    },
  });

  const packets = new Channel<ArrayBuffer>();
  packets.onmessage = (buffer) => {
    if (buffer.byteLength === 0) {
      if (decoder.state !== 'closed') decoder.close();
      ended = true;
      recording?.stop();
      if (opened) onClose(failure ?? (closing ? undefined : 'Màn hình đã đóng vì mất kết nối với điện thoại.'));
      return;
    }
    if (decoder.state === 'closed') return;
    const packet = protocol.parseVideoPacket(buffer);
    if (packet.kind === 'session') {
      size = { width: packet.width, height: packet.height };
    } else if (packet.kind === 'config') {
      config = new Uint8Array(packet.data);
      decoder.configure({ codec: protocol.avcCodec(config), optimizeForLatency: true });
      waitingForKey = true;
    } else if (packet.kind === 'frame') {
      if (!visible && !recording) {
        skippedFrame = true;
        return;
      }
      if (!waitingForKey && decoder.decodeQueueSize > MAX_QUEUED_FRAMES) {
        waitingForKey = true;
        send(protocol.resetVideo());
      }
      if (waitingForKey && !packet.key) return;
      waitingForKey = false;
      let data = packet.data;
      if (packet.key) {
        // Without an avcC description, the decoder needs SPS and PPS in front of each key frame.
        data = new Uint8Array(config.length + packet.data.length);
        data.set(config);
        data.set(packet.data, config.length);
      }
      decoder.decode(new EncodedVideoChunk({ type: packet.key ? 'key' : 'delta', timestamp: packet.pts, data }));
    }
  };

  let session: { id: number; name: string };
  try {
    session = await invoke('start_session', { serial, options: { ...qualities[quality], keepAwake, clipboard }, packets });
    if (ended) throw new Error(failure ?? 'Thiết bị đã đóng phiên ngay sau khi mở');
    opened = true;
  } catch (error) {
    if (decoder.state !== 'closed') decoder.close();
    throw error;
  }
  const close = () => {
    closing = true;
    void invoke('stop_session', { id: session.id });
  };
  control = new ControlQueue(session.id);

  const pressKey = (code: number, meta = 0) => {
    input(protocol.keycode(Action.Down, code, meta));
    input(protocol.keycode(Action.Up, code, meta));
  };
  listenToPointer(canvas, input, pressKey);
  listenToKeyboard(canvas, input, pressKey);

  const element = document.createElement('section');
  element.className = 'screen';
  element.dataset.serial = serial;
  element.setAttribute('aria-label', session.name);
  const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
  const label = (control: HTMLElement, name: string) => {
    control.title = name;
    control.setAttribute('aria-label', name);
  };
  const button = (name: string, action: () => void, path?: string) => {
    const b = document.createElement('button');
    if (path) b.innerHTML = icon(path);
    else b.textContent = name;
    label(b, name);
    b.onclick = action;
    return b;
  };
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = session.name;
  title.title = serial;
  title.prepend(markBadge(serial));
  const zoomButton = button('Xem một máy', onZoom, 'M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4');
  zoomButton.setAttribute('aria-pressed', 'false');
  const closeButton = button('Đóng màn hình', close);
  closeButton.replaceChildren(symbol('close'));
  const stopButton = button('Dừng quay video', () => recording?.stop(), 'M7 7h10v10H7z');
  stopButton.className = 'stop-recording';
  stopButton.hidden = true;
  header.append(title, stopButton, zoomButton, closeButton);
  const record = async () => {
    recordItem.disabled = true;
    try {
      recording = await startRecording(canvas, qualities[quality].bitRate);
    } catch (error) {
      recordItem.disabled = false;
      onRecord(Promise.reject(error));
      return;
    }
    stopButton.hidden = false;
    if (ended) recording.stop();
    onRecord(recording.saved);
    await recording.saved.catch(() => {});
    recording = undefined;
    recordItem.disabled = false;
    stopButton.hidden = true;
  };

  const view = document.createElement('div');
  view.className = 'view';
  canvas.tabIndex = 0;
  const hint = document.createElement('span');
  hint.className = 'keyboard-hint';
  hint.textContent = 'F6 để thoát bàn phím, Ctrl+K để tìm';
  hint.setAttribute('aria-hidden', 'true');
  canvas.setAttribute('aria-label', `Màn hình ${session.name}. ${hint.textContent}`);
  view.append(canvas, hint);

  const back = button('Quay lại', () => pressKey(Key.Back), 'm10 6-6 6 6 6M4 12h16');
  const extra: [name: string, action: () => void, path: string][] = [
    ['Giảm âm lượng', () => pressKey(Key.VolumeDown), 'M3 9h4l5-4v14l-5-4H3zM16 12h5'],
    ['Tăng âm lượng', () => pressKey(Key.VolumeUp), 'M3 9h4l5-4v14l-5-4H3zM16 12h6m-3-3v6'],
    ['Xoay màn hình', () => input(protocol.rotateDevice()), 'M20 8a8 8 0 1 0 0 8m0-13v5h-5'],
    ['Nguồn', () => pressKey(Key.Power), 'M12 3v9m5-6a8 8 0 1 1-10 0'],
  ];
  const menu = document.createElement('details');
  menu.className = 'action-menu screen-menu';
  const summary = document.createElement('summary');
  summary.append(symbol('more'));
  label(summary, 'Điều khiển khác');
  const items = document.createElement('div');
  items.className = 'menu-items';
  const overflow = document.createElement('div');
  overflow.className = 'compact-actions';
  const toolsPath = 'm13 3-8 11h6l-1 7 9-11h-6l1-7z';
  const toolsButton = button('Công cụ nhanh', () => onTools(toolsButton, summary), toolsPath);
  const toolsItem = button('Công cụ nhanh', () => {
    menu.open = false;
    onTools(toolsItem, summary);
  }, toolsPath);
  toolsButton.className = 'quick-tools';
  for (const trigger of [toolsButton, toolsItem]) {
    trigger.setAttribute('aria-controls', 'drawer');
    trigger.setAttribute('aria-expanded', 'false');
  }
  header.insertBefore(toolsButton, zoomButton);
  toolsItem.append('Công cụ nhanh');
  overflow.append(toolsItem);
  for (const [name, action, path] of extra) {
    const item = button(name, () => {
      menu.open = false;
      summary.focus();
      action();
    }, path);
    item.append(name);
    overflow.append(item);
  }
  const qualityLabel = document.createElement('label');
  qualityLabel.textContent = 'Chất lượng hình';
  const select = document.createElement('select');
  select.append(...Object.entries(qualities).map(([value, { label }]) => new Option(label, value, false, value === quality)));
  select.onchange = () => onQuality(select.value);
  qualityLabel.append(select);
  const move = (before: boolean) => {
    menu.open = false;
    summary.focus();
    onMove(before);
  };
  const menuItem = (name: string, action: () => void) => button(name, () => {
    menu.open = false;
    summary.focus();
    action();
  });
  const recordItem = menuItem('Quay video', () => void record());
  items.append(overflow, qualityLabel, markLabel(serial),
    menuItem('Chụp màn hình', onScreenshot),
    recordItem,
    menuItem('Tắt đèn màn hình điện thoại', () => input(protocol.setDisplayPower(false))),
    menuItem('Bật đèn màn hình điện thoại', () => input(protocol.setDisplayPower(true))),
    button('Chuyển lên trước', () => move(true)), button('Chuyển ra sau', () => move(false)));
  menu.append(summary, items);
  menu.ontoggle = () => {
    if (!menu.open) return;
    const anchor = summary.getBoundingClientRect();
    const { width, height } = items.getBoundingClientRect();
    const side = element.classList.contains('side');
    const left = side ? anchor.left - width - 4 : anchor.right - width;
    const top = side ? anchor.bottom - height : anchor.top - height - 4;
    items.style.left = `${Math.max(6, Math.min(left, innerWidth - width - 6))}px`;
    items.style.top = `${Math.max(6, Math.min(top, innerHeight - height - 6))}px`;
  };

  const footer = document.createElement('footer');
  footer.append(
    back,
    button('Màn hình chính', () => pressKey(Key.Home), 'm3 10 9-7 9 7M5 9v11h14V9m-9 11v-6h4v6'),
    button('Ứng dụng gần đây', () => pressKey(Key.Recents), 'M4 5h11v14H4zm14 1v12m3-10v8'),
    ...extra.map(([name, action, path]) => {
      const control = button(name, action, path);
      control.className = 'extra-control';
      return control;
    }),
    menu,
  );
  element.append(header, view, footer);
  element.onkeydown = (event) => {
    if (event.key !== 'F6') return;
    if (event.target === canvas) {
      event.preventDefault();
      back.focus();
    } else if (event.target instanceof HTMLButtonElement || event.target === summary) {
      event.preventDefault();
      menu.open = false;
      canvas.focus();
    }
  };
  return {
    element, zoomButton, close,
    get ratio() { return size ? size.width / size.height : options.ratio ?? 0.45; },
    async stopRecording() {
      recording?.stop();
      await recording?.saved.catch(() => {});
    },
    receive(message) { if (size) send(protocol.retarget(message, size)); },
    setVisible(next) {
      if (visible === next) return;
      visible = next;
      if (visible && skippedFrame) {
        waitingForKey = true;
        skippedFrame = false;
        send(protocol.resetVideo());
      }
    },
  };
}

type Send = (message: Uint8Array) => void;
type PressKey = (code: number, meta?: number) => void;

function listenToPointer(canvas: HTMLCanvasElement, send: Send, pressKey: PressKey) {
  const position = (e: MouseEvent) => {
    const box = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - box.left) / box.width) * canvas.width,
      y: ((e.clientY - box.top) / box.height) * canvas.height,
    };
  };
  const down = new Set<number>();
  const touch = (action: number, e: PointerEvent) =>
    send(protocol.touch(action, e.pointerType === 'mouse' ? FINGER_ID : BigInt(e.pointerId), position(e), canvas));

  canvas.onpointerdown = (e) => {
    canvas.focus();
    // Same as scrcpy: right click is Back, middle click is Home.
    if (e.button === 2) return pressKey(Key.Back);
    if (e.button === 1) {
      e.preventDefault();
      return pressKey(Key.Home);
    }
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    down.add(e.pointerId);
    touch(Action.Down, e);
  };
  canvas.onpointermove = (e) => {
    if (down.has(e.pointerId)) touch(Action.Move, e);
  };
  canvas.onpointerup = canvas.onpointercancel = (e) => {
    if ((e.type === 'pointercancel' || e.button === 0) && down.delete(e.pointerId)) touch(Action.Up, e);
  };
  canvas.oncontextmenu = (e) => e.preventDefault();
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    send(protocol.scroll(position(e), canvas, -e.deltaX / 100, -e.deltaY / 100));
  }, { passive: false });
}

function listenToKeyboard(canvas: HTMLCanvasElement, send: Send, pressKey: PressKey) {
  canvas.onkeydown = (e) => {
    const code = keyCodes[e.key];
    if (code !== undefined) {
      e.preventDefault();
      pressKey(code, (e.shiftKey ? META_SHIFT : 0) | (e.ctrlKey ? META_CTRL : 0));
    } else if (e.ctrlKey && !e.altKey && /^Key[A-Z]$/.test(e.code)) {
      if (e.code === 'KeyV') return; // handled by the paste event, which needs no clipboard permission
      e.preventDefault();
      pressKey(29 + e.code.charCodeAt(3) - 65, META_CTRL);
    } else if ([...e.key].length === 1 && !e.metaKey && (!e.ctrlKey || e.altKey)) {
      e.preventDefault();
      // Android can only inject characters that exist on its virtual keyboard, so others are pasted.
      send(/^[ -~]$/.test(e.key) ? protocol.text(e.key) : protocol.setClipboard(e.key, true));
    }
  };
  canvas.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain');
    if (text) send(protocol.setClipboard(text, true));
  });
}
