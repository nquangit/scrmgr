import { Action } from './protocol.ts';

const TOUCH = 2;

export interface Receiver {
  receive(message: Uint8Array): void;
}

/** Repeats the input given to one screen on the others. */
export class Broadcast {
  enabled = false;
  private touched = new Set<Receiver>();

  send(message: Uint8Array, peers: Receiver[]) {
    if (message[0] !== TOUCH) {
      if (this.enabled) for (const peer of peers) peer.receive(message);
      return;
    }
    if (message[1] === Action.Down && this.enabled) for (const peer of peers) this.touched.add(peer);
    // A gesture ends where it began, even if the mode or the open screens changed halfway.
    // Otherwise a finger would stay down on the other devices.
    for (const peer of this.touched) peer.receive(message);
    if (message[1] === Action.Up) this.touched.clear();
  }
}
