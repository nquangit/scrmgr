import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceStateSerial, mergeConnections, retainDeviceSelection, type Device } from './devices.ts';

const device = (serial: string, id?: string, state = 'device'): Device =>
  ({ serial, id, state, model: 'Test Phone', wifi: serial.includes(':') });
const serials = (devices: Device[]) => mergeConnections(devices).map((d) => [d.serial, ...(d.others ?? []).map((o) => o.serial)].join('+'));

test('merges USB and Wi-Fi connections of one phone', () => {
  assert.deepEqual(serials([device('10.0.0.2:5555', 'a'), device('usb1', 'a'), device('usb2', 'b')]), ['usb1+10.0.0.2:5555', 'usb2']);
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
