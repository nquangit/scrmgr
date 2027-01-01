export function usesDevice(name: string, command: string) {
  return name === 'dev' || name.startsWith('dev:') || /(?<![\w@.-])frida(?![\w@.-])/.test(command);
}

export const fridaMatches = (name: string, version: string) => name.startsWith(`frida-server-${version}-`);

export function blocked({ running, version, installed, skipServer }: {
  running: string[];
  version: string | null;
  installed: boolean;
  skipServer: boolean;
}): { kind: 'server' | 'app'; message: string } | undefined {
  if (!skipServer) {
    if (!running.length) return { kind: 'server', message: 'frida-server chưa chạy' };
    const mismatch = version && running.find((name) => !fridaMatches(name, version));
    if (mismatch) {
      const server = /^frida-server-([\d.]+)(?:-|$)/.exec(mismatch)?.[1] ?? mismatch;
      return { kind: 'server', message: `Đang chạy ${server}, máy tính dùng ${version}` };
    }
  }
  if (!installed) return { kind: 'app', message: 'Chưa cài app này' };
}

interface ProjectApp {
  package: string;
  name?: string;
  user: boolean;
  pids: number[];
}

export function mergeApps(lists: ProjectApp[][]) {
  const merged = new Map<string, { package: string; name?: string; user: boolean; devices: number; running: boolean }>();
  for (const apps of lists) {
    const seen = new Set<string>();
    for (const app of apps) {
      const entry = merged.get(app.package) ?? { package: app.package, user: false, devices: 0, running: false };
      if (app.name && !entry.name) entry.name = app.name;
      entry.user ||= app.user;
      entry.running ||= app.pids.length > 0;
      if (!seen.has(app.package)) entry.devices++;
      seen.add(app.package);
      merged.set(app.package, entry);
    }
  }
  return [...merged.values()].sort((a, b) => Number(Boolean(b.name)) - Number(Boolean(a.name))
    || (a.name ?? a.package).localeCompare(b.name ?? b.package, 'vi') || a.package.localeCompare(b.package));
}
