import { ansiReader, type AnsiStyle } from './ansi.ts';

const limit = 200_000;

/** Output of commands. It keeps growing while another one is shown. */
export function outputText() {
  return {
    root: document.createElement('span'), read: ansiReader(), style: undefined as AnsiStyle | undefined, length: 0,
    pending: '', frame: 0, follow: true, scrollTop: 0,
  };
}

export type OutputText = ReturnType<typeof outputText>;

function styledSpan({ color, background, bold, dim, italic, underline, inverse }: AnsiStyle) {
  const span = document.createElement('span');
  const { style } = span;
  style.color = (inverse ? background ?? 'var(--panel)' : color) ?? '';
  style.background = (inverse ? color ?? 'var(--text)' : background) ?? '';
  style.fontWeight = bold ? 'bold' : '';
  style.opacity = dim ? '0.65' : '';
  style.fontStyle = italic ? 'italic' : '';
  style.textDecoration = underline ? 'underline' : '';
  span.append('');
  return span;
}

function write(selected: OutputText, value: string) {
  const { root } = selected;
  for (const { text, style } of selected.read(value)) {
    if (selected.style !== style || !root.lastChild) {
      root.append(styledSpan(style));
      selected.style = style;
    }
    (root.lastChild!.firstChild as Text).appendData(text);
    selected.length += text.length;
  }
  while (selected.length > limit) {
    const first = root.firstChild!.firstChild as Text;
    const count = Math.min(first.length, selected.length - limit);
    if (count === first.length) root.firstChild!.remove();
    else first.deleteData(0, count);
    selected.length -= count;
  }
}

/** Shows one output at a time and follows its end, unless the user has scrolled up. */
export function outputView(output: HTMLElement, shown: OutputText) {
  output.append(shown.root);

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
      const { pending } = selected;
      selected.pending = '';
      write(selected, pending);
      if (selected === shown) restoreScroll();
    });
  }

  return {
    append,
    restoreScroll,
    /** A line from the app itself, so it does not take over the colour of the output before it. */
    appendLine(selected: OutputText, line: string) {
      const tail = selected.pending || (selected.root.lastChild?.textContent ?? '');
      append(selected, `\x1b[0m${tail && !tail.endsWith('\n') ? '\n' : ''}${line}\n`);
    },
    clear() {
      shown.root.replaceChildren();
      shown.pending = '';
      shown.length = 0;
      shown.follow = true;
      shown.scrollTop = 0;
    },
    show(next: OutputText) {
      if (next === shown) return;
      saveScroll();
      shown = next;
      output.replaceChildren(next.root);
      restoreScroll();
    },
  };
}
