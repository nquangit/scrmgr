import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Broadcast } from './broadcast.ts';
import { Action, FINGER_ID, keycode, touch } from './protocol.ts';

const size = { width: 100, height: 200 };
const at = (action: number) => touch(action, FINGER_ID, { x: 1, y: 2 }, size);

function receiver() {
  const received: string[] = [];
  return { received, receive: (m: Uint8Array) => void received.push(m[0] === 2 ? `touch ${m[1]}` : 'key') };
}

test('repeats input only while enabled', () => {
  const broadcast = new Broadcast();
  const peer = receiver();
  broadcast.send(keycode(0, 3), [peer]);
  broadcast.send(at(Action.Down), [peer]);
  assert.deepEqual(peer.received, []);
  broadcast.enabled = true;
  broadcast.send(at(Action.Move), [peer]); // the gesture began before the mode was on
  broadcast.send(keycode(0, 3), [peer]);
  assert.deepEqual(peer.received, ['key']);
});

test('finishes a gesture on the devices where it began', () => {
  const broadcast = new Broadcast();
  const [first, later] = [receiver(), receiver()];
  broadcast.enabled = true;
  broadcast.send(at(Action.Down), [first]);
  broadcast.enabled = false;
  broadcast.send(at(Action.Move), [first, later]);
  broadcast.send(at(Action.Up), [first, later]);
  broadcast.send(at(Action.Up), [first, later]);
  assert.deepEqual(first.received, ['touch 0', 'touch 2', 'touch 1']);
  assert.deepEqual(later.received, []);
});
