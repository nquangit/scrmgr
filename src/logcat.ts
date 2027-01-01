/** Parses and filters `logcat -v threadtime` output. */

export const levels = ['V', 'D', 'I', 'W', 'E', 'F'] as const;
export type Level = (typeof levels)[number];

export interface LogLine {
  text: string;
  level?: Level;
  pid?: string;
  /** Package of the process that wrote the line, when it is known. */
  package?: string;
}

export interface LogFilter {
  level: Level;
  package: string;
  /** `package` is a whole name, not a part of one. */
  exact: boolean;
  text: string;
}

const LINE = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+ ([VDIWEFA]) (.*)$/;
// "Start proc 9147:com.example.app:push/u0a266 for ..."
const START = /^ActivityManager\s*: Start proc (\d+):([\w.]+)/;

export class LogParser {
  private rest = '';
  private packages = new Map<string, string>();
  private limit: number;
  lines: LogLine[] = [];

  constructor(limit = 20_000) {
    this.limit = limit;
  }

  /** Names processes that started before the log did, also on lines that are already here. */
  setProcesses(apps: { package: string; pids: number[] }[]) {
    for (const app of apps) for (const pid of app.pids) this.packages.set(String(pid), app.package);
    for (const line of this.lines) if (line.pid) line.package ??= this.packages.get(line.pid);
  }

  /** Output arrives in arbitrary pieces. Returns the lines completed by this one. */
  push(chunk: string): LogLine[] {
    const parts = (this.rest + chunk).split('\n');
    this.rest = parts.pop()!;
    const added = parts.map((part) => this.parse(part.replace(/\r+$/, '')));
    this.lines.push(...added);
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit);
    return added;
  }

  private parse(text: string): LogLine {
    const match = LINE.exec(text);
    if (!match) return { text };
    const [, pid, level, message] = match;
    const started = START.exec(message);
    // Restarted apps get a new pid, and pids are reused, so the log itself keeps the names current.
    if (started) this.packages.set(started[1], started[2]);
    return { text, pid, level: level === 'A' ? 'F' : (level as Level), package: this.packages.get(pid) };
  }
}

export function matches(line: LogLine, filter: LogFilter) {
  if (filter.package && (filter.exact ? line.package !== filter.package
    : !line.package?.toLowerCase().includes(filter.package.toLowerCase()))) return false;
  if (line.level ? levels.indexOf(line.level) < levels.indexOf(filter.level) : filter.level !== 'V') return false;
  return line.text.toLowerCase().includes(filter.text.toLowerCase());
}
