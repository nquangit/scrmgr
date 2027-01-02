import { invoke } from '@tauri-apps/api/core';

/** With `avc3` the video follows the phone when it rotates. With `avc1` it keeps its first size. */
const TYPE = 'video/mp4;codecs=avc3.640033';

export interface Recording {
  stop(): void;
  /** Where the file is, once recording has ended. */
  saved: Promise<string>;
}

/** Saves what is drawn on `canvas` to the Downloads folder, a second at a time, so a crash loses little. */
export async function startRecording(canvas: HTMLCanvasElement, bitRate: number): Promise<Recording> {
  const stream = canvas.captureStream();
  const recorder = new MediaRecorder(stream, { mimeType: TYPE, videoBitsPerSecond: bitRate });
  const now = new Date();
  const time = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const id = await invoke<number>('start_recording', { time });
  const stop = () => { if (recorder.state !== 'inactive') recorder.stop(); };

  let failure: unknown;
  let writes = Promise.resolve();
  recorder.ondataavailable = ({ data }) => {
    writes = writes.then(async () => {
      if (failure || !data.size) return;
      const body = new Uint8Array(4 + data.size);
      new DataView(body.buffer).setUint32(0, id);
      body.set(new Uint8Array(await data.arrayBuffer()), 4);
      await invoke('write_recording', body);
    }).catch((error) => {
      failure = error;
      stop();
    });
  };
  recorder.onerror = (event) => { failure = (event as ErrorEvent).error ?? 'Không mã hoá được video'; };
  const saved = new Promise((resolve) => { recorder.onstop = resolve; }).then(async () => {
    clearInterval(timer);
    for (const track of stream.getTracks()) track.stop();
    await writes;
    const path = await invoke<string>('finish_recording', { id });
    if (failure) throw `${failure}\nPhần đã quay nằm ở ${path}`;
    return path;
  });
  recorder.start(1000);
  // A phone sends nothing while its screen stands still, and that time would be missing from the video.
  const repeat = () => canvas.getContext('2d')!.drawImage(canvas, 0, 0);
  repeat();
  const timer = setInterval(repeat, 200);
  return { stop, saved };
}
