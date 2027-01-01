export interface AnsiStyle {
  color?: string;
  background?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

// A colour or text style, a cursor or screen command, a title or link, or a short command.
const sequence = /\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[=>78cDEHMNOZ])/g;
const unfinished = /\x1b(?:\[[0-?]{0,100}[ -/]*|\][^\x07\x1b]{0,1000}\x1b?|[()])?$/;

/** The colour after a 38 or 48, and how many codes it takes. */
function extended([mode, ...values]: number[]): [string | undefined, number] {
  if (mode === 2) return [`rgb(${values.slice(0, 3).map((value) => value || 0).join(' ')})`, 4];
  if (mode !== 5) return [undefined, 0];
  const index = values[0] || 0;
  if (index < 16) return [`var(--ansi-${index})`, 2];
  const level = (step: number) => step && 55 + step * 40;
  const cube = index - 16;
  const [r, g, b] = index > 231 ? Array<number>(3).fill(8 + (index - 232) * 10)
    : [Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6].map(level);
  return [`rgb(${r} ${g} ${b})`, 2];
}

function applyCodes(previous: AnsiStyle, parameters: string) {
  let style = { ...previous };
  const codes = parameters.split(';').map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) style = {};
    else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = true;
    else if (code === 7) style.inverse = true;
    else if (code === 22) style.bold = style.dim = undefined;
    else if (code === 23) style.italic = undefined;
    else if (code === 24) style.underline = undefined;
    else if (code === 27) style.inverse = undefined;
    else if (code === 38 || code === 48) {
      const [color, used] = extended(codes.slice(i + 1));
      style[code === 38 ? 'color' : 'background'] = color;
      i += used;
    } else if (code === 39) style.color = undefined;
    else if (code === 49) style.background = undefined;
    else if (code >= 30 && code <= 37) style.color = `var(--ansi-${code - 30})`;
    else if (code >= 40 && code <= 47) style.background = `var(--ansi-${code - 40})`;
    else if (code >= 90 && code <= 97) style.color = `var(--ansi-${code - 82})`;
    else if (code >= 100 && code <= 107) style.background = `var(--ansi-${code - 92})`;
  }
  return style;
}

/** Splits terminal output into styled text. Output may be cut anywhere, so it keeps what is unfinished. */
export function ansiReader() {
  let style: AnsiStyle = {};
  let rest = '';
  return (value: string) => {
    const parts: { text: string; style: AnsiStyle }[] = [];
    const input = rest + value;
    let end = 0;
    const add = (text: string) => { if (text) parts.push({ text, style }); };
    for (const match of input.matchAll(sequence)) {
      add(input.slice(end, match.index));
      end = match.index + match[0].length;
      if (match[2] === 'm') style = applyCodes(style, match[1]);
    }
    const tail = input.slice(end);
    rest = unfinished.exec(tail)?.[0] ?? '';
    add(tail.slice(0, tail.length - rest.length));
    return parts;
  };
}
