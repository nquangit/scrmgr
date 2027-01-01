import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as p from './protocol.ts';

// Layouts follow vendor/scrcpy/app/tests/test_control_msg_serialize.c.
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const screen = { width: 1080, height: 1920 };
const position = '00000104' + '00000402' + '0438' + '0780';

test('keycode', () => {
  assert.equal(hex(p.keycode(p.Action.Up, 66, 0x41)), '00' + '01' + '00000042' + '00000000' + '00000041');
});

test('text is length-prefixed and cut at a character boundary', () => {
  assert.equal(hex(p.text('hello')), '01' + '00000005' + '68656c6c6f');
  const long = p.text('a' + 'é'.repeat(200));
  assert.equal(long.length, 5 + 299);
  assert.equal(new DataView(long.buffer).getUint32(1), 299);
});

test('touch', () => {
  const at = { x: 260.4, y: 1026 };
  assert.equal(hex(p.touch(p.Action.Down, p.FINGER_ID, at, screen)),
    '02' + '00' + 'fffffffffffffffe' + position + 'ffff' + '00000000' + '00000000');
  assert.equal(hex(p.touch(p.Action.Up, 5n, { x: -3, y: 5000 }, screen)),
    '02' + '01' + '0000000000000005' + '00000000' + '0000077f' + '0438' + '0780' + '0000' + '00000000' + '00000000');
});

test('scroll', () => {
  assert.equal(hex(p.scroll({ x: 260, y: 1026 }, screen, 16, -16)), '03' + position + '7fff' + '8000' + '00000000');
  assert.equal(hex(p.scroll({ x: 260, y: 1026 }, screen, 0, 1)), '03' + position + '0000' + '0800' + '00000000');
});

test('clipboard and single-byte messages', () => {
  assert.equal(hex(p.setClipboard('hé', true)), '09' + '0000000000000000' + '01' + '00000003' + '68c3a9');
  assert.equal(hex(p.rotateDevice()), '0b');
  assert.equal(hex(p.resetVideo()), '11');
});

const packet = (bytes: string) => new Uint8Array(Buffer.from(bytes, 'hex')).buffer;

test('video packets', () => {
  assert.deepEqual(p.parseVideoPacket(packet('80000000' + '00000500' + '00000280')),
    { kind: 'session', width: 1280, height: 640 });
  assert.deepEqual(p.parseVideoPacket(packet('4000000000000000' + '00000002' + 'aabb')),
    { kind: 'config', data: Uint8Array.of(0xaa, 0xbb) });
  assert.deepEqual(p.parseVideoPacket(packet('2000000000000009' + '00000001' + 'cc')),
    { kind: 'frame', key: true, pts: 9, data: Uint8Array.of(0xcc) });
  assert.deepEqual(p.parseVideoPacket(packet('0000000100000000' + '00000001' + 'cc')),
    { kind: 'frame', key: false, pts: 2 ** 32, data: Uint8Array.of(0xcc) });
  assert.throws(() => p.parseVideoPacket(packet('00')));
  assert.throws(() => p.parseVideoPacket(packet('0000000000000009' + '00000005' + 'cc')));
});

test('codec string comes from the SPS', () => {
  const pps = '00000001' + '68ce3c80';
  assert.equal(p.avcCodec(new Uint8Array(packet('00000001' + '6742c01f8c' + pps))), 'avc1.42c01f');
  assert.equal(p.avcCodec(new Uint8Array(packet('000001' + '67640029ac'))), 'avc1.640029');
  assert.throws(() => p.avcCodec(new Uint8Array(packet(pps))));
});
