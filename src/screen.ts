import { Channel, invoke } from '@tauri-apps/api/core';
import * as protocol from './protocol.ts';
import { Action, FINGER_ID } from './protocol.ts';

// Android KeyEvent codes.
const Key = { Home: 3, Back: 4, VolumeUp: 24, VolumeDown: 25, Power: 26, Recents: 187 };
const keyCodes: Record<string, number> = {
  Enter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: Key.Back,
  ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
  Home: 122, End: 123, PageUp: 92, PageDown: 93,
};
const META_SHIFT = 0x1;
const META_CTRL = 0x1000;

const buttons: [label: string, title: string, code: number][] = [
  ['◁', 'Quay lại', Key.Back],
  ['○', 'Màn hình chính', Key.Home],
  ['□', 'Ứng dụng gần đây', Key.Recents],
  ['−', 'Giảm âm lượng', Key.VolumeDown],
  ['+', 'Tăng âm lượng', Key.VolumeUp],
  ['Nguồn', 'Nút nguồn', Key.Power],
];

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
  close(): void;
}

interface Options {
  quality: string;
  onQuality(quality: string): void;
  /** Runs when the session ends, whoever ended it. */
  onClose(error?: string): void;
}

/** Resolves once the device is connected. */
export async function openScreen(serial: string, { quality, onQuality, onClose }: Options): Promise<Screen> {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false })!;
  let control: ControlQueue | undefined;
  const send = (message: Uint8Array) => void control?.send(message);

  let config = new Uint8Array();
  let waitingForKey = true;
  let failure: string | undefined;
  let opened = false;
  let ended = false;
  const decoder = new VideoDecoder({
    output(frame) {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
      }
      context.drawImage(frame, 0, 0);
      frame.close();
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
      if (opened) onClose(failure);
      return;
    }
    if (decoder.state === 'closed') return;
    const packet = protocol.parseVideoPacket(buffer);
    if (packet.kind === 'config') {
      config = new Uint8Array(packet.data);
      decoder.configure({ codec: protocol.avcCodec(config), optimizeForLatency: true });
      waitingForKey = true;
    } else if (packet.kind === 'frame') {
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
    session = await invoke('start_session', { serial, quality: qualities[quality], packets });
    if (ended) throw new Error(failure ?? 'Thiết bị đã đóng phiên ngay sau khi mở');
    opened = true;
  } catch (error) {
    if (decoder.state !== 'closed') decoder.close();
    throw error;
  }
  const close = () => void invoke('stop_session', { id: session.id });
  control = new ControlQueue(session.id);

  const pressKey = (code: number, meta = 0) => {
    send(protocol.keycode(Action.Down, code, meta));
    send(protocol.keycode(Action.Up, code, meta));
  };
  listenToPointer(canvas, send, pressKey);
  listenToKeyboard(canvas, send, pressKey);

  const element = document.createElement('section');
  element.className = 'screen';
  element.setAttribute('aria-label', session.name);
  const button = (label: string, title: string, action: () => void) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = action;
    return b;
  };
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = session.name;
  title.title = serial;
  const zoom = button('⤢', 'Phóng to hoặc thu nhỏ', () => {
    element.parentElement?.classList.toggle('zoomed', element.classList.toggle('zoom'));
  });
  const select = document.createElement('select');
  select.title = 'Chất lượng hình';
  select.setAttribute('aria-label', select.title);
  select.append(...Object.entries(qualities).map(([value, { label }]) => new Option(label, value, false, value === quality)));
  select.onchange = () => onQuality(select.value);
  header.draggable = true;
  header.append(title, select, zoom, button('✕', 'Đóng màn hình', close));
  const view = document.createElement('div');
  view.className = 'view';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', `Màn hình ${session.name}`);
  view.append(canvas);
  const footer = document.createElement('footer');
  footer.append(
    ...buttons.map(([label, name, code]) => button(label, name, () => pressKey(code))),
    button('⟳', 'Xoay màn hình', () => send(protocol.rotateDevice())),
  );
  element.append(header, view, footer);
  return { element, close };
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
