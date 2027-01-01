const limit = 200_000;

/** Output of commands. It keeps growing while another one is shown. */
export function outputText() {
  return { text: document.createTextNode(''), pending: '', frame: 0, follow: true, scrollTop: 0 };
}

export type OutputText = ReturnType<typeof outputText>;

/** Shows one output at a time and follows its end, unless the user has scrolled up. */
export function outputView(output: HTMLElement, shown: OutputText) {
  output.append(shown.text);

  function saveScroll() {
    if (!output.clientHeight) return;
    shown.scrollTop = output.scrollTop;
    shown.follow = output.scrollHeight - output.clientHeight - shown.scrollTop <= 2;
  }
  output.onscroll = saveScroll;

  function restoreScroll() {
    if (output.clientHeight) output.scrollTop = shown.follow ? output.scrollHeight : shown.scrollTop;
  }

  function append(selected: OutputText, value: string) {
    selected.pending = (selected.pending + value).slice(-limit);
    if (selected.frame) return;
    selected.frame = requestAnimationFrame(() => {
      selected.frame = 0;
      if (selected === shown) saveScroll();
      const { text, pending } = selected;
      text.deleteData(0, Math.max(0, text.length + pending.length - limit));
      text.appendData(pending);
      selected.pending = '';
      if (selected === shown) restoreScroll();
    });
  }

  return {
    append,
    restoreScroll,
    appendLine(selected: OutputText, line: string) {
      const tail = selected.pending || selected.text.data;
      append(selected, (tail && !tail.endsWith('\n') ? '\n' : '') + line + '\n');
    },
    clear() {
      shown.pending = shown.text.data = '';
      shown.follow = true;
      shown.scrollTop = 0;
    },
    show(next: OutputText) {
      if (next === shown) return;
      saveScroll();
      shown = next;
      output.replaceChildren(next.text);
      restoreScroll();
    },
  };
}
