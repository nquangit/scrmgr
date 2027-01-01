import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assignMarks, deviceStateSerial, mergeConnections, retainDeviceSelection, swapMark, type Device } from './devices.ts';

const device = (serial: string, id?: string, state = 'device'): Device =>
  ({ serial, id, state, model: 'Test Phone', wifi: serial.includes(':') });
const serials = (devices: Device[]) => mergeConnections(devices).map((d) => [d.serial, ...(d.others ?? []).map((o) => o.serial)].join('+'));

test('merges USB and Wi-Fi connections of one phone', () => {
  assert.deepEqual(serials([device('10.0.0.2:5555', 'a'), device('usb1', 'a'), device('usb2', 'b')]), ['usb1+10.0.0.2:5555', 'usb2']);
});

test('lists a remembered phone once', () => {
  assert.deepEqual(serials([device('usb1', 'a', 'saved'), device('10.0.0.2:5555', 'a', 'saved'), device('10.0.0.3:5555', undefined, 'saved')]),
    ['usb1+10.0.0.2:5555', '10.0.0.3:5555']);
});

test('keeps devices apart unless they are surely the same', () => {
  const cases = [
    [device('usb1', 'same'), device('usb2', 'same'), device('10.0.0.2:5555', 'same')],
    [device('usb1'), device('10.0.0.2:5555')],
    [device('usb1', 'a'), device('10.0.0.2:5555', 'a', 'offline')],
    [device('usb1', 'a'), { ...device('10.0.0.2:5555', 'a'), model: 'Other' }],
  ];
  for (const devices of cases) assert.deepEqual(serials(devices), devices.map((d) => d.serial));
});

test('prefers the exact serial when restoring device state', () => {
  const usb = device('usb-example', 'example');
  const wifi = device('wifi-example:5555', 'example');
  assert.equal(deviceStateSerial(wifi, [usb, wifi], new Set([wifi.serial])), wifi.serial);
});

test('restores state from a disconnected connection to the same phone', () => {
  const usb = device('usb-example', 'example');
  const wifi = device('wifi-example:5555', 'example');
  assert.equal(deviceStateSerial(wifi, [usb], new Set([wifi.serial])), usb.serial);
});

test('ignores live connections and ambiguous or incomplete identities', () => {
  const usb = device('usb-example', 'example');
  const wifi = device('wifi-example:5555', 'example');
  const live = new Set([wifi.serial]);
  assert.equal(deviceStateSerial(wifi, [usb], new Set([usb.serial, wifi.serial])), undefined);
  assert.equal(deviceStateSerial(wifi, [usb, device('other-example', 'example')], live), undefined);
  assert.equal(deviceStateSerial(wifi, [{ ...usb, model: 'Other' }], live), undefined);
  assert.equal(deviceStateSerial({ ...wifi, id: null }, [usb], live), undefined);
});

test('keeps selected connections across a primary change and forgets missing devices', () => {
  const usb = device('example-usb', 'example-shared');
  const wifi = device('example-wifi:5555', 'example-shared');
  const missing = device('example-missing');
  const other = device('example-other', 'example-shared');
  const initial = mergeConnections([usb, wifi, missing]);

  const selected = retainDeviceSelection(new Set([usb.serial, missing.serial]), initial);
  assert.deepEqual(selected, new Set([usb.serial, wifi.serial, missing.serial]));
  const remaining = retainDeviceSelection(selected, [wifi, other]);
  assert.deepEqual(remaining, new Set([wifi.serial]));
  assert.deepEqual(retainDeviceSelection(remaining, [wifi, other, missing]), remaining);
});

test('numbers phones, the same over USB and Wi-Fi', () => {
  const phone = (model: string, wifi = false, id?: string) => ({ model, wifi, id } as { model: string; wifi: boolean; id?: string; mark?: number });
  const saved: Record<string, ReturnType<typeof phone>> = { old: phone('Old'), usb: phone('A', false, 'a'), net: phone('B', true) };
  const marks = () => Object.fromEntries(Object.entries(saved).map(([serial, { mark }]) => [serial, mark]));
  assert.equal(assignMarks(saved, ['usb', 'net']), true);
  assert.deepEqual(marks(), { old: undefined, usb: 1, net: 2 });
  assert.equal(assignMarks(saved, ['usb', 'net']), false);
  // The same phone as `usb`, known once its id has been read.
  saved.net2 = phone('A', true);
  assignMarks(saved, ['net2']);
  assert.equal(saved.net2.mark, 3);
  saved.net2.id = 'a';
  assignMarks(saved, ['net2']);
  assert.equal(saved.net2.mark, 1);
  // A forgotten phone gives its number back.
  delete saved.net;
  assignMarks(saved, ['old']);
  assert.deepEqual(marks(), { old: 2, usb: 1, net2: 1 });
  swapMark(saved, 'net2', 2);
  assert.deepEqual(marks(), { old: 1, usb: 2, net2: 2 });
  // Two cables with one id are two phones.
  saved.usb2 = phone('A', false, 'a');
  assignMarks(saved, ['usb', 'usb2']);
  assert.notEqual(saved.usb2.mark, saved.usb.mark);
});
