import { runAdb } from './adb.ts';
import { connectedTarget } from './tools.ts';

const panel = document.querySelector<HTMLElement>('#tab-adb')!;
const output = panel.querySelector<HTMLPreElement>('#adb-output')!;
const form = panel.querySelector('form')!;
const input = form.querySelector('input')!;
const run = form.querySelector<HTMLButtonElement>('#adb-run')!;
const stop = form.querySelector<HTMLButtonElement>('#adb-stop')!;
const text = output.appendChild(document.createTextNode(''));
const limit = 200_000;
let pending = '';
let frame = 0;
let follow = true;
let scrollTop = 0;
let running = false;

function saveScroll() {
  scrollTop = output.scrollTop;
  follow = output.scrollHeight - output.clientHeight - scrollTop <= 2;
}

output.onscroll = () => {
  if (!panel.hidden) saveScroll();
};

export function restoreAdbScroll() {
  output.scrollTop = follow ? output.scrollHeight : scrollTop;
}

function append(value: string) {
  pending = (pending + value).slice(-limit);
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    if (!panel.hidden) saveScroll();
    text.deleteData(0, Math.max(0, text.length + pending.length - limit));
    text.appendData(pending);
    pending = '';
    if (!panel.hidden) restoreAdbScroll();
  });
}

function appendLine(line: string) {
  const tail = pending || text.data;
  append((tail && !tail.endsWith('\n') ? '\n' : '') + line + '\n');
}

panel.querySelector<HTMLButtonElement>('#adb-clear')!.onclick = () => {
  pending = text.data = '';
  follow = true;
  scrollTop = 0;
};

const history: string[] = [];
let position = 0;
let draft = '';
input.onkeydown = (event) => {
  if (event.key === 'ArrowUp' && position > 0) {
    if (position === history.length) draft = input.value;
    input.value = history[--position];
  } else if (event.key === 'ArrowDown' && position < history.length) {
    position++;
    input.value = history[position] ?? draft;
  } else {
    return;
  }
  event.preventDefault();
};

form.onsubmit = async (event) => {
  event.preventDefault();
  const line = input.value.trim();
  if (running || !line) return;
  if (history.at(-1) !== line) history.push(line);
  position = history.length;
  input.value = draft = '';
  const device = connectedTarget();
  appendLine(`${device?.model ?? 'Máy tính'}$ adb ${line.replace(/^adb(?:\.exe)?(?=\s|$)\s*/i, '')}`.trimEnd());
  running = run.hidden = true;
  stop.hidden = stop.disabled = false;

  const command = runAdb(device?.serial, line, append);
  stop.onclick = async () => {
    stop.disabled = true;
    try {
      await command.stop();
    } catch (error) {
      appendLine(String(error));
      stop.disabled = false;
    }
  };
  try {
    const code = await command.done;
    if (code === null) appendLine('(đã dừng)');
    else if (code !== 0) appendLine(`(mã thoát ${code})`);
  } catch (error) {
    appendLine(String(error));
  } finally {
    stop.onclick = null;
    stop.hidden = true;
    running = run.hidden = false;
    if (!panel.hidden) input.focus({ preventScroll: true });
  }
};
