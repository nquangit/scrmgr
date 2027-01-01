import { Channel, invoke } from '@tauri-apps/api/core';

/** Calls a backend command that runs a program, and passes the program's output on as it arrives. */
export function runCommand(name: string, args: Record<string, unknown>, onText: (text: string) => void) {
  const decoder = new TextDecoder();
  let id: number | undefined;
  let stopping = false;
  let ended = false;
  let start!: () => void;
  let finish!: () => void;
  /** Settles once the program runs. If it cannot, only `done` tells. */
  const started = new Promise<void>((resolve) => { start = resolve; });
  const drained = new Promise<void>((resolve) => { finish = resolve; });
  // First the id to stop it with, then the output, then an empty message.
  const output = new Channel<ArrayBuffer | number>((message) => {
    if (typeof message === 'number') {
      id = message;
      start();
      if (stopping) void stop();
    } else if (message.byteLength) {
      onText(decoder.decode(message, { stream: true }));
    } else {
      onText(decoder.decode());
      finish();
    }
  });
  async function stop() {
    stopping = true;
    if (id !== undefined && !ended) await invoke('stop_command', { id });
  }
  async function send(text: string) {
    if (id !== undefined && !ended) await invoke('send_input', { id, text });
  }
  /** The exit code, or null if it was stopped. */
  const done = (async () => {
    try {
      return await invoke<number | null>(name, { ...args, output });
    } finally {
      ended = true;
      await drained;
    }
  })();
  return { stop, send, started, done };
}

export const runAdb = (serial: string | undefined, line: string, onText: (text: string) => void) =>
  runCommand('run_adb', { serial: serial ?? null, line }, onText);
