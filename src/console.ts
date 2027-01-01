import { runAdb } from './adb.ts';
import { rememberedTarget, stateForTarget, targetChanges, type ToolDevice } from './tools.ts';

const panel = document.querySelector<HTMLElement>('#tab-adb')!;
const output = panel.querySelector<HTMLPreElement>('#adb-output')!;
const form = panel.querySelector('form')!;
const input = form.querySelector('input')!;
const run = form.querySelector<HTMLButtonElement>('#adb-run')!;
const stop = form.querySelector<HTMLButtonElement>('#adb-stop')!;
const limit = 200_000;

function consoleState() {
  return {
    text: document.createTextNode(''), pending: '', frame: 0, follow: true, scrollTop: 0,
    command: undefined as ReturnType<typeof runAdb> | undefined, stopping: false,
    history: [] as string[], position: 0, draft: '', input: '',
  };
}

type ConsoleState = ReturnType<typeof consoleState>;
const states = new Map<string, { device: ToolDevice; state: ConsoleState }>();
const host = consoleState();
let state = host;
output.append(state.text);

function saveScroll() {
  if (!output.clientHeight) return;
  state.scrollTop = output.scrollTop;
  state.follow = output.scrollHeight - output.clientHeight - state.scrollTop <= 2;
}

output.onscroll = saveScroll;

export function restoreAdbScroll() {
  if (output.clientHeight) output.scrollTop = state.follow ? output.scrollHeight : state.scrollTop;
}

function append(selected: ConsoleState, value: string) {
  selected.pending = (selected.pending + value).slice(-limit);
  if (selected.frame) return;
  selected.frame = requestAnimationFrame(() => {
    selected.frame = 0;
    if (selected === state) saveScroll();
    const { text, pending } = selected;
    text.deleteData(0, Math.max(0, text.length + pending.length - limit));
    text.appendData(pending);
    selected.pending = '';
    if (selected === state) restoreAdbScroll();
  });
}

function appendLine(selected: ConsoleState, line: string) {
  const tail = selected.pending || selected.text.data;
  append(selected, (tail && !tail.endsWith('\n') ? '\n' : '') + line + '\n');
}

panel.querySelector<HTMLButtonElement>('#adb-clear')!.onclick = () => {
  state.pending = state.text.data = '';
  state.follow = true;
  state.scrollTop = 0;
};

input.onkeydown = (event) => {
  const { history, position } = state;
  if (event.key === 'ArrowUp' && position > 0) {
    if (position === history.length) state.draft = input.value;
    input.value = history[--state.position];
  } else if (event.key === 'ArrowDown' && position < history.length) {
    input.value = history[++state.position] ?? state.draft;
  } else {
    return;
  }
  event.preventDefault();
};

function updateControls() {
  run.hidden = Boolean(state.command);
  stop.hidden = !state.command;
  stop.disabled = state.stopping;
}

stop.onclick = async () => {
  const selected = state;
  const command = selected.command;
  if (!command) return;
  stop.disabled = selected.stopping = true;
  try {
    await command.stop();
  } catch (error) {
    appendLine(selected, String(error));
    if (selected.command !== command) return;
    selected.stopping = false;
    if (selected === state) updateControls();
  }
};

form.onsubmit = async (event) => {
  event.preventDefault();
  const selected = state;
  const line = input.value.trim();
  if (selected.command || !line) return;
  const { history } = selected;
  const device = rememberedTarget();
  if (history.at(-1) !== line) history.push(line);
  selected.position = history.length;
  input.value = selected.draft = '';
  appendLine(selected, `${device?.model ?? 'Máy tính'}$ adb ${line.replace(/^adb(?:\.exe)?(?=\s|$)\s*/i, '')}`.trimEnd());
  const command = selected.command = runAdb(device?.serial, line, (value) => append(selected, value));
  updateControls();
  try {
    const code = await command.done;
    if (code === null) appendLine(selected, '(đã dừng)');
    else if (code !== 0) appendLine(selected, `(mã thoát ${code})`);
  } catch (error) {
    appendLine(selected, String(error));
  } finally {
    selected.command = undefined;
    selected.stopping = false;
    if (selected === state) {
      const focused = document.activeElement;
      updateControls();
      if (output.clientHeight && (focused === stop || focused === document.body)) input.focus({ preventScroll: true });
    }
  }
};

targetChanges.addEventListener('change', () => {
  const next = stateForTarget(states, consoleState) ?? host;
  if (next === state) return;
  saveScroll();
  state.input = input.value;
  state = next;
  input.value = state.input;
  output.replaceChildren(state.text);
  updateControls();
  restoreAdbScroll();
});
