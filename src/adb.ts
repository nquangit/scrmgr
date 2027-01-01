import { Channel, invoke } from '@tauri-apps/api/core';

/** Runs an adb command and passes its output on as it arrives. */
export function runAdb(serial: string | undefined, line: string, onText: (text: string) => void) {
  const decoder = new TextDecoder();
  let id: number | undefined;
  let stopping = false;
  let ended = false;
  let finish!: () => void;
  const drained = new Promise<void>((resolve) => { finish = resolve; });
  // First the id to stop it with, then the output, then an empty message.
  const output = new Channel<ArrayBuffer | number>((message) => {
    if (typeof message === 'number') {
      id = message;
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
    if (id !== undefined && !ended) await invoke('stop_adb', { id });
  }
  /** The exit code, or null if it was stopped. */
  const done = (async () => {
    try {
      return await invoke<number | null>('run_adb', { serial: serial ?? null, line, output });
    } finally {
      ended = true;
      await drained;
    }
  })();
  return { stop, done };
}
