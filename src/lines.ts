import type { AnsiStyle } from './ansi.ts';

export interface Part {
  text: string;
  style: AnsiStyle;
}

export interface OutputLine<S> {
  source: S;
  parts: Part[];
  text: string;
}

/**
 * Lines of several outputs, in the order they started. Text without a line end, such as a prompt,
 * stays open for the next text of the same source, so that two sources never share a line.
 */
export class OutputLines<S> {
  lines: OutputLine<S>[] = [];
  private open = new Map<S, OutputLine<S>>();
  private sizes = new Map<S, { lines: number; chars: number }>();
  private maxLines: number;
  private maxChars: number;

  /** The limits hold for each source, so that a busy one does not push out the others. */
  constructor(maxLines = 4000, maxChars = 200_000) {
    this.maxLines = maxLines;
    this.maxChars = maxChars;
  }

  /** Returns the lines that are new or longer, and those given up for them. */
  write(source: S, parts: Iterable<Part>) {
    const changed = new Set<OutputLine<S>>();
    const size = this.sizes.get(source) ?? { lines: 0, chars: 0 };
    this.sizes.set(source, size);
    for (const { text, style } of parts) {
      for (const [i, piece] of text.replaceAll('\r', '').split('\n').entries()) {
        if (i) {
          if (!this.open.has(source)) changed.add(this.start(source, size));
          this.open.delete(source);
        }
        if (!piece) continue;
        const line = this.open.get(source) ?? this.start(source, size);
        const last = line.parts.at(-1);
        if (last?.style === style) last.text += piece;
        else line.parts.push({ text: piece, style });
        line.text += piece;
        size.chars += piece.length;
        changed.add(line);
        if (line.text.length >= this.maxChars) this.open.delete(source);
      }
    }
    const dropped = new Set<OutputLine<S>>();
    for (const line of this.lines) {
      if (size.lines === 1 || (size.lines <= this.maxLines && size.chars <= this.maxChars)) break;
      if (line.source !== source) continue;
      size.lines--;
      size.chars -= line.text.length;
      changed.delete(line);
      dropped.add(line);
    }
    if (dropped.size) this.lines = this.lines.filter((line) => !dropped.has(line));
    return { changed, dropped };
  }

  private start(source: S, size: { lines: number }) {
    const line: OutputLine<S> = { source, parts: [], text: '' };
    this.lines.push(line);
    this.open.set(source, line);
    size.lines++;
    return line;
  }

  isOpen(source: S) {
    return this.open.has(source);
  }

  remove(source: S) {
    const removed = this.lines.filter((line) => line.source === source);
    this.lines = this.lines.filter((line) => line.source !== source);
    this.open.delete(source);
    this.sizes.delete(source);
    return removed;
  }
}
