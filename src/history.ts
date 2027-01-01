/** Lines typed before, as in a shell. */
export const inputHistory = () => ({ history: [] as string[], position: 0, draft: '' });

type InputHistory = ReturnType<typeof inputHistory>;

export function rememberLine(state: InputHistory, line: string) {
  if (line && state.history.at(-1) !== line) state.history.push(line);
  state.position = state.history.length;
  state.draft = '';
}

/** Puts an earlier or later line in the input on the arrow keys. */
export function recallLine(state: InputHistory, input: HTMLInputElement, event: KeyboardEvent) {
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
}
