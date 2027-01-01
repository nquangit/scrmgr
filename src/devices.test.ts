import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeConnections, type Device } from './devices.ts';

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
