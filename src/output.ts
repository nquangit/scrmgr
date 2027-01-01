import { ansiReader, type AnsiStyle } from './ansi.ts';
import { OutputLines, type OutputLine, type Part } from './lines.ts';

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

/** The lines of several commands in one list. It shows those that `matches` accepts and follows the end as above. */
export function linesView<S>(output: HTMLElement, matches: (line: OutputLine<S>) => boolean, badge: (source: S) => HTMLElement) {
  const lines = new OutputLines<S>();
  const rows = new Map<OutputLine<S>, HTMLElement>();
  const waiting = new Set<OutputLine<S>>();
  let frame = 0;
  let follow = true;
  let scrollTop = 0;

  function saveScroll() {
    if (!output.clientHeight) return;
    scrollTop = output.scrollTop;
    follow = output.scrollHeight - output.clientHeight - scrollTop <= 2;
  }
  output.onscroll = saveScroll;

  function restoreScroll() {
    if (output.clientHeight) output.scrollTop = follow ? output.scrollHeight : scrollTop;
  }

  function drop(line: OutputLine<S>) {
    waiting.delete(line);
    rows.get(line)?.remove();
    rows.delete(line);
  }

  function draw() {
    frame = 0;
    for (const line of waiting) {
      let row = rows.get(line);
      if (!row) {
        row = document.createElement('div');
        row.append(badge(line.source), document.createElement('span'));
        rows.set(line, row);
        output.append(row);
      }
      row.lastElementChild!.replaceChildren(...line.parts.map(({ text, style }) => {
        const span = styledSpan(style);
        span.textContent = text;
        return span;
      }));
      row.hidden = !matches(line);
    }
    waiting.clear();
    if (follow) restoreScroll();
  }

  return {
    restoreScroll,
    write(source: S, parts: Part[]) {
      const { changed, dropped } = lines.write(source, parts);
      dropped.forEach(drop);
      for (const line of changed) waiting.add(line);
      frame ||= requestAnimationFrame(draw);
    },
    isOpen: (source: S) => lines.isOpen(source),
    remove: (source: S) => lines.remove(source).forEach(drop),
    /** Call it when `matches` accepts other lines. Shows the end of them. */
    filter() {
      for (const [line, row] of rows) row.hidden = !matches(line);
      follow = true;
      restoreScroll();
    },
  };
}
