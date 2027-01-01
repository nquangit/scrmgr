// scrcpy 5.2 wire format. Reference: vendor/scrcpy/app/src/control_msg.c and doc/develop.md.

export type Size = { width: number; height: number };
export type Point = { x: number; y: number };

export const Action = { Down: 0, Up: 1, Move: 2 } as const;

/** SC_POINTER_ID_GENERIC_FINGER */
export const FINGER_ID = 0xffff_ffff_ffff_fffen;

const MAX_TEXT_BYTES = 300;
const MAX_CLIPBOARD_BYTES = (1 << 18) - 14;

function message(type: number, length: number): [Uint8Array, DataView] {
  const bytes = new Uint8Array(length);
  bytes[0] = type;
  return [bytes, new DataView(bytes.buffer)];
}

/** Encodes as UTF-8, cut at a character boundary. */
function utf8(value: string, maxBytes: number): Uint8Array {
  const buffer = new Uint8Array(maxBytes);
  return buffer.subarray(0, new TextEncoder().encodeInto(value, buffer).written);
}

function writePosition(view: DataView, offset: number, at: Point, screen: Size) {
  const clamp = (value: number, size: number) => Math.min(Math.max(Math.round(value), 0), size - 1);
  view.setInt32(offset, clamp(at.x, screen.width));
  view.setInt32(offset + 4, clamp(at.y, screen.height));
  view.setUint16(offset + 8, screen.width);
  view.setUint16(offset + 10, screen.height);
}

export function keycode(action: number, code: number, meta = 0): Uint8Array {
  const [bytes, view] = message(0, 14);
  bytes[1] = action;
  view.setUint32(2, code);
  view.setUint32(10, meta);
  return bytes;
}

export function text(value: string): Uint8Array {
  const encoded = utf8(value, MAX_TEXT_BYTES);
  const [bytes, view] = message(1, 5 + encoded.length);
  view.setUint32(1, encoded.length);
  bytes.set(encoded, 5);
  return bytes;
}

export function touch(action: number, pointerId: bigint, at: Point, screen: Size): Uint8Array {
  const [bytes, view] = message(2, 32);
  bytes[1] = action;
  view.setBigUint64(2, pointerId);
  writePosition(view, 10, at, screen);
  view.setUint16(22, action === Action.Up ? 0 : 0xffff); // pressure
  return bytes;
}

export function scroll(at: Point, screen: Size, h: number, v: number): Uint8Array {
  const [bytes, view] = message(3, 21);
  // [-16, 16] as 16-bit signed fixed point
  const fixed = (value: number) => Math.min(Math.trunc(Math.min(Math.max(value / 16, -1), 1) * 0x8000), 0x7fff);
  writePosition(view, 1, at, screen);
  view.setInt16(13, fixed(h));
  view.setInt16(15, fixed(v));
  return bytes;
}

/** Moves a touch or scroll message to the same relative place on a screen of another size. */
export function retarget(message: Uint8Array, screen: Size): Uint8Array {
  const offset = { 2: 10, 3: 1 }[message[0]];
  if (offset === undefined) return message;
  const bytes = message.slice();
  const view = new DataView(bytes.buffer);
  const scale = (at: number, size: number, target: number) => (view.getInt32(at) / view.getUint16(size)) * target;
  const at = {
    x: scale(offset, offset + 8, screen.width),
    y: scale(offset + 4, offset + 10, screen.height),
  };
  writePosition(view, offset, at, screen);
  return bytes;
}

export function setClipboard(value: string, paste: boolean): Uint8Array {
  const encoded = utf8(value, MAX_CLIPBOARD_BYTES);
  const [bytes, view] = message(9, 14 + encoded.length);
  bytes[9] = Number(paste);
  view.setUint32(10, encoded.length);
  bytes.set(encoded, 14);
  return bytes;
}

/** Turns the phone's own display on or off. Mirroring goes on, and the server turns it on again at the end. */
export const setDisplayPower = (on: boolean) => Uint8Array.of(10, Number(on));
export const rotateDevice = () => Uint8Array.of(11);
export const resetVideo = () => Uint8Array.of(17);

export type VideoPacket =
  | { kind: 'session'; width: number; height: number }
  | { kind: 'config'; data: Uint8Array<ArrayBuffer> }
  | { kind: 'frame'; key: boolean; pts: number; data: Uint8Array<ArrayBuffer> };

/** Parses exactly one packet: a 12-byte header and its payload. */
export function parseVideoPacket(buffer: ArrayBuffer): VideoPacket {
  if (buffer.byteLength < 12) throw new Error('Video packet is too short');
  const view = new DataView(buffer);
  const flags = view.getUint8(0);
  if (flags & 0x80) return { kind: 'session', width: view.getUint32(4), height: view.getUint32(8) };

  const data = new Uint8Array(buffer, 12);
  if (view.getUint32(8) !== data.length) throw new Error('Video packet size mismatch');
  if (flags & 0x40) return { kind: 'config', data };
  const pts = Number(view.getBigUint64(0) & 0x1fff_ffff_ffff_ffffn);
  return { kind: 'frame', key: (flags & 0x20) !== 0, pts, data };
}

/** Builds the WebCodecs codec string from the SPS of an Annex B config packet. */
export function avcCodec(config: Uint8Array): string {
  for (let i = 0; i + 6 < config.length; i++) {
    const isStartCode = config[i] === 0 && config[i + 1] === 0 && config[i + 2] === 1;
    if (isStartCode && (config[i + 3] & 0x1f) === 7) {
      const profile = [...config.subarray(i + 4, i + 7)];
      return `avc1.${profile.map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  }
  throw new Error('No SPS in the H.264 config packet');
}
