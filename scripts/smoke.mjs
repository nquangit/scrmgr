// Starts the built app with two fake phones and uses it through the Chrome DevTools Protocol.
// node scripts/smoke.mjs [path of scrcpy-manager.exe]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
const exe = resolve(process.argv[2] ?? join(root, 'src-tauri/target/release/scrcpy-manager.exe'));
const [WIDTH, HEIGHT] = [288, 640];

async function until(check, what, seconds = 15) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Waited ${seconds} s: ${what}`);
}

/** Speaks the protocol of scrcpy-server: the first connection is the video, the second one takes input. */
async function startPhone() {
  const phone = { frames: [], config: Buffer.alloc(0), input: [], videos: [] };
  let next = 'video';
  const server = createServer((socket) => {
    socket.on('error', () => {});
    if (next === 'control') {
      next = 'video';
      socket.on('data', (data) => phone.input.push(...data));
      return;
    }
    next = 'control';
    phone.videos.push(socket);
    const header = (pts, size, flags) => {
      const bytes = Buffer.alloc(12);
      bytes.writeBigUInt64BE(BigInt(pts) | flags);
      bytes.writeUInt32BE(size, 8);
      return bytes;
    };
    const session = Buffer.alloc(12);
    session[0] = 0x80;
    session.writeUInt32BE(WIDTH, 4);
    session.writeUInt32BE(HEIGHT, 8);
    socket.write(Buffer.concat([Buffer.alloc(1), Buffer.from('Test Phone'.padEnd(64, '\0')), Buffer.from('h264'), session,
      header(0, phone.config.length, 1n << 62n), phone.config]));
    let index = 0;
    const timer = setInterval(() => {
      const { key, data } = phone.frames[index % phone.frames.length];
      socket.write(Buffer.concat([header(index++ * 33_333, data.length, key ? 1n << 61n : 0n), data]));
    }, 33);
    socket.on('close', () => clearInterval(timer));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  phone.port = server.address().port;
  phone.close = () => {
    for (const socket of phone.videos) socket.destroy();
    server.close();
  };
  return phone;
}

async function connectPage(port) {
  const target = await until(async () => {
    const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json(), () => []);
    return targets.find((t) => t.type === 'page' && t.url.includes('tauri.localhost'));
  }, 'the window of the app. In an elevated terminal it cannot be reached, see ci.yml', 30);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, failed) => { socket.onopen = done; socket.onerror = failed; });
  const page = { errors: [], close: () => socket.close() };
  const waiting = new Map();
  socket.onmessage = ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data);
    if (method === 'Runtime.exceptionThrown') page.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (!waiting.has(id)) return;
    const [done, failed] = waiting.get(id);
    waiting.delete(id);
    if (error) failed(new Error(error.message));
    else done(result);
  };
  let last = 0;
  page.send = (method, params = {}) => new Promise((done, failed) => {
    waiting.set(++last, [done, failed]);
    socket.send(JSON.stringify({ id: last, method, params }));
  });
  /** Runs the body of an async function in the page. */
  page.evaluate = async (body) => {
    const { result, exceptionDetails } = await page.send('Runtime.evaluate', {
      expression: `(async () => { const $ = (s) => document.querySelector(s); ${body} })()`, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  await page.send('Runtime.enable');
  return page;
}

/** Two seconds of H.264 that change all the time, made by the app's own browser. */
async function encodeVideo(page, phone) {
  const packets = await page.evaluate(`
    const packets = [];
    const encoder = new VideoEncoder({ error: (e) => { throw e; }, output(chunk) {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push({ key: chunk.type === 'key', data: [...data] });
    } });
    encoder.configure({ codec: 'avc1.42001f', width: ${WIDTH}, height: ${HEIGHT}, bitrate: 500000, avc: { format: 'annexb' } });
    const canvas = new OffscreenCanvas(${WIDTH}, ${HEIGHT});
    const context = canvas.getContext('2d');
    for (let i = 0; i < 60; i++) {
      context.fillStyle = 'hsl(' + i * 6 + ' 80% 60%)';
      context.fillRect(0, 0, ${WIDTH}, ${HEIGHT});
      const frame = new VideoFrame(canvas, { timestamp: i * 33333 });
      encoder.encode(frame, { keyFrame: i === 0 });
      frame.close();
    }
    await encoder.flush();
    return packets;`);
  // The phone sends SPS and PPS apart from the key frame that they belong to.
  const first = Buffer.from(packets[0].data);
  let start = 0;
  for (let i = 0; i < first.length - 3; i++) {
    if (first.readUIntBE(i, 3) === 1 && (first[i + 3] & 31) === 5) {
      start = first[i - 1] === 0 ? i - 1 : i;
      break;
    }
  }
  assert.ok(start > 0, 'no SPS and PPS in the encoded video');
  phone.config = first.subarray(0, start);
  phone.frames = packets.map(({ key, data }, i) => ({ key, data: i ? Buffer.from(data) : first.subarray(start) }));
}

/** The button on a notice about a phone. Others, such as the one about a new version, do not count. */
const noticeButton = (label) => `[...document.querySelectorAll('.notice button')].find((button) => button.textContent === '${label}')`;

const freePort = () => new Promise((done) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});

const steps = {
  async 'lists both phones'({ page }) {
    await until(() => page.evaluate(`return document.querySelectorAll('#devices-ready > li').length === 2`), 'two phones in the list');
  },
  async 'clears the output of a project, also by itself when it runs again'({ page, directory }) {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ scripts: { hello: 'echo smoke-output' } }));
    // The folder dialog cannot be used from here, so the page starts again with a remembered project.
    await page.evaluate(`
      const folder = ${JSON.stringify(directory)};
      localStorage.setItem('config', JSON.stringify({ projects: [folder], fridaSection: 'project', projectSettings: { [folder]: { script: 'hello', device: { hello: false } } } }));
      window.old = true;
      setTimeout(() => location.reload());`);
    await until(() => page.evaluate(`return !window.old && document.querySelectorAll('#devices-ready > li').length === 2`).catch(() => false), 'the page to start again');
    await page.evaluate(`$('[data-tab="frida"]').click();`);
    const run = async (runs) => {
      await until(() => page.evaluate(`return $('#project-run').getAttribute('aria-disabled') === 'false'`), 'the run button');
      await page.evaluate(`$('#project-run').click();`);
      await until(() => page.evaluate(`return $('#project-stop').hidden && $('#project-output').textContent.split('(đã kết thúc').length === ${runs + 1}`), `the output of ${runs} runs`);
    };
    await run(1);
    await run(2);
    await page.evaluate(`$('#project-clear').click();`);
    assert.equal(await page.evaluate(`return $('#project-output').childElementCount`), 0);
    await run(1);
    await page.evaluate(`$('#project-auto-clear input').click();`);
    await run(1);
    assert.ok(await page.evaluate(`return JSON.parse(localStorage.getItem('config')).clearOutput`), 'the choice is not saved');
  },
  async 'opens every tab'({ page }) {
    const shown = await page.evaluate(`return [...document.querySelectorAll('[data-tab]')].map((button) => {
      button.click();
      return $('#tab-' + button.dataset.tab).checkVisibility();
    });`);
    assert.deepEqual(shown, Array(6).fill(true));
  },
  async 'keeps answering while a log runs, then stops it'({ page }) {
    await page.evaluate(`$('[data-tab="log"]').click(); $('#log-toggle').click();`);
    await until(() => page.evaluate(`return $('#log-output').childElementCount > 5`), 'lines in the log');
    const took = await page.evaluate(`const start = performance.now(); await window.__TAURI_INTERNALS__.invoke('list_devices'); return performance.now() - start;`);
    assert.ok(took < 3000, `the device list took ${took} ms`);
    await page.evaluate(`$('#log-toggle').click();`);
    await until(() => page.evaluate(`return $('#log-toggle').textContent === 'Bắt đầu'`), 'the log to stop');
  },
  async 'shows a screen and sends touches to it'({ page, phone }) {
    await encodeVideo(page, phone);
    await page.evaluate(`$('[data-tab="devices"]').click(); $('#devices-ready .device-open').click();`);
    await until(() => page.evaluate(`
      const canvas = $('.screen canvas');
      if (canvas?.width !== ${WIDTH} || canvas.height !== ${HEIGHT} || !canvas.checkVisibility()) return false;
      return canvas.getContext('2d').getImageData(10, 10, 1, 1).data.slice(0, 3).some((value) => value > 40);`), 'a picture on the screen');
    const { x, y } = await page.evaluate(`const { x, y, width, height } = $('.screen canvas').getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 };`);
    phone.input.length = 0;
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await until(() => phone.input.length >= 64, 'the touch to reach the phone');
    assert.equal(phone.input[0], 2, 'not a touch message');
  },
  async 'records a screen, also from another tab'({ page }) {
    const button = (name) => `[...document.querySelectorAll('.screen button')].find((item) => item.title === '${name}')`;
    await page.evaluate(`${button('Quay video')}.click();`);
    await until(() => page.evaluate(`return !${button('Dừng quay video')}.hidden`), 'the recording to start');
    await page.evaluate(`$('[data-tab="adb"]').click();`);
    await sleep(2500);
    await page.evaluate(`$('[data-tab="screens"]').click();`);
    await page.evaluate(`${button('Dừng quay video')}.click();`);
    const path = await until(() => page.evaluate(`return /Đã lưu video vào (.+\\.mp4)/.exec($('#notices').textContent)?.[1]`), 'the video to be saved');
    const video = readFileSync(path);
    rmSync(path);
    // A picture that stands still takes far less.
    assert.ok(video.length > 10_000 && video.toString('latin1', 4, 8) === 'ftyp' && video.includes('moof'), 'not a fragmented MP4');
  },
  async 'says that a screen was cut off, and opens it again'({ page, phone }) {
    phone.videos.at(-1).destroy();
    const again = noticeButton('Mở lại');
    await until(() => page.evaluate(`return !$('.screen') && Boolean(${again})`), 'the notice');
    await page.evaluate(`${again}.click();`);
    await until(() => page.evaluate(`return Boolean($('.screen canvas'))`), 'the screen to come back');
  },
  async 'closes a screen without a notice'({ page }) {
    await page.evaluate(`$('.screen [aria-label="Đóng màn hình"]').click();`);
    await until(() => page.evaluate(`return !$('.screen')`), 'the screen to close');
    assert.ok(await page.evaluate(`return !${noticeButton('Mở lại')}`));
  },
  async 'restores a proxy that lost its way back'({ page, directory }) {
    await until(() => page.evaluate(`return Boolean(${noticeButton('Nối lại')})`), 'the notice');
    await page.evaluate(`${noticeButton('Nối lại')}.click();`);
    await until(() => existsSync(join(directory, 'proxy-serial2.reverse')), 'adb to carry the port again');
    await until(() => page.evaluate(`return !${noticeButton('Nối lại')}`), 'the notice to go');
  },
  async 'turns the proxy off when it is closed'({ page, app, directory }) {
    // Without /F it only asks the window to close.
    execFileSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' });
    await until(() => page.evaluate(`return $('dialog .primary')?.textContent === 'Tắt proxy rồi đóng'`), 'the question');
    await page.evaluate(`setTimeout(() => $('dialog .primary').click());`);
    await until(() => app.exitCode !== null, 'the app to close');
    assert.equal(app.exitCode, 0);
    assert.equal(readFileSync(join(directory, 'proxy-serial2'), 'utf8'), ':0');
  },
};

const directory = mkdtempSync(join(tmpdir(), 'scrcpy-manager-smoke-'));
const phone = await startPhone();
let app;
let page;
try {
  assert.ok(existsSync(exe), `${exe} does not exist. Run "npx tauri build --no-bundle" first.`);
  cpSync(join(root, 'src-tauri/resources'), directory, { recursive: true });
  cpSync(exe, join(directory, 'scrcpy-manager.exe'));
  const proxy = createServer().listen(0, '127.0.0.1').unref();
  await until(() => proxy.address(), 'a port for the proxy');
  writeFileSync(join(directory, 'proxy-serial2'), `127.0.0.1:${proxy.address().port}`);
  execFileSync('rustc', [join(root, 'scripts/fake-adb.rs'), '-o', join(directory, 'adb.exe')], { stdio: 'inherit', cwd: directory });
  const port = process.env.SMOKE_PORT ?? await freePort();
  app = spawn(join(directory, 'scrcpy-manager.exe'), {
    stdio: 'ignore',
    env: {
      ...process.env,
      FAKE_PHONE_PORT: String(phone.port),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      // Keeps the settings of an installed copy out of this.
      WEBVIEW2_USER_DATA_FOLDER: join(directory, 'webview'),
    },
  });
  const exited = new Promise((_, failed) => app.once('exit', () => failed(new Error('The app closed by itself. If Scrcpy Manager is open, close it and try again.'))));
  exited.catch(() => {});
  page = await Promise.race([connectPage(port), exited]);
  for (const [name, step] of Object.entries(steps)) {
    await Promise.race([step({ page, phone, app, directory }), name.includes('closed') ? undefined : exited].filter(Boolean));
    assert.deepEqual(page.errors, [], 'errors in the page');
    console.log(`ok   ${name}`);
  }
} catch (error) {
  console.error(`FAIL ${error.stack}`);
  process.exitCode = 1;
} finally {
  page?.close();
  phone.close();
  if (app && app.exitCode === null) {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(app.pid)], { stdio: 'ignore' });
    } catch { /* it has just closed */ }
  }
  // The browser of the app takes a moment to let go of its files.
  await until(() => {
    try {
      rmSync(directory, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }, `${directory} to be deleted`);
}
