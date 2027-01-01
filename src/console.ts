import { runAdb } from './adb.ts';
import { outputText, outputView } from './output.ts';
import { rememberedTarget, stateForTarget, targetChanges, type ToolDevice } from './tools.ts';

const panel = document.querySelector<HTMLElement>('#tab-adb')!;
const output = panel.querySelector<HTMLPreElement>('#adb-output')!;
const form = panel.querySelector('form')!;
const input = form.querySelector('input')!;
const run = form.querySelector<HTMLButtonElement>('#adb-run')!;
const stop = form.querySelector<HTMLButtonElement>('#adb-stop')!;

function consoleState() {
  return {
    ...outputText(),
    command: undefined as ReturnType<typeof runAdb> | undefined, stopping: false,
    history: [] as string[], position: 0, draft: '', input: '',
  };
}

type ConsoleState = ReturnType<typeof consoleState>;
const states = new Map<string, { device: ToolDevice; state: ConsoleState }>();
const host = consoleState();
let state = host;
const view = outputView(output, state);
const { append, appendLine } = view;
export const restoreAdbScroll = view.restoreScroll;

panel.querySelector<HTMLButtonElement>('#adb-clear')!.onclick = view.clear;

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
  state.input = input.value;
  state = next;
  input.value = state.input;
  updateControls();
  view.show(state);
});
