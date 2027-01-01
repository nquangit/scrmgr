export interface Device {
  serial: string;
  state: string;
  model: string;
  wifi: boolean;
  /** The phone's own serial number, the same over every connection. Unknown until it has been read. */
  id?: string | null;
}

/** The state of a phone that is remembered but not connected. */
export const SAVED = 'saved';

export interface MergedDevice extends Device {
  /** Other connections to the same phone. */
  others?: Device[];
}

export const deviceSerials = ({ serial, others = [] }: Pick<MergedDevice, 'serial' | 'others'>) =>
  [serial, ...others.map((device) => device.serial)];

export function retainDeviceSelection(selected: ReadonlySet<string>, ready: readonly MergedDevice[]) {
  const connections = ready.map(deviceSerials);
  return new Set(connections.filter((serials) => serials.some((serial) => selected.has(serial))).flat());
}

type DeviceIdentity = Pick<Device, 'serial' | 'model' | 'id'>;

export function deviceStateSerial(device: DeviceIdentity, stored: Iterable<DeviceIdentity>, connected: ReadonlySet<string>) {
  let match: string | undefined;
  let ambiguous = false;
  for (const previous of stored) {
    if (previous.serial === device.serial) return previous.serial;
    if (!device.id || previous.id !== device.id || previous.model !== device.model || connected.has(previous.serial)) continue;
    ambiguous ||= match !== undefined;
    match = previous.serial;
  }
  return ambiguous ? undefined : match;
}

/** Lists a phone connected, or remembered, over both USB and Wi-Fi once. USB comes first, as it is faster and steadier. */
export function mergeConnections(devices: Device[]): MergedDevice[] {
  const key = (d: Device) => ((d.state === 'device' || d.state === SAVED) && d.id ? `${d.id}\n${d.model}` : undefined);
  const groups = new Map<string, Device[]>();
  for (const device of devices) {
    const k = key(device);
    if (k) groups.set(k, [...(groups.get(k) ?? []), device]);
  }
  return devices.flatMap((device) => {
    const group = groups.get(key(device) ?? '') ?? [device];
    const wired = group.filter((d) => !d.wifi);
    // Two cables mean two phones: some cheap ones share a serial number.
    if (group.length === 1 || wired.length > 1) return [device];
    const primary = wired[0] ?? group[0];
    return device === primary ? [{ ...device, others: group.filter((d) => d !== primary) }] : [];
  });
}

type Marked = Pick<Device, 'model' | 'wifi'> & { id?: string; mark?: number };

/**
 * Numbers the phones in `ready`, the same over USB and Wi-Fi. A phone keeps its number while it is
 * in `saved`, connected or not. Returns whether a number changed.
 */
export function assignMarks(saved: Record<string, Marked>, ready: readonly string[]) {
  const groups = new Map<string, Marked[]>();
  for (const [serial, device] of Object.entries(saved)) {
    const same = Object.values(saved).filter(({ id, model }) => id && id === device.id && model === device.model);
    // Two cables mean two phones, as in `mergeConnections`.
    const key = same.length && same.filter(({ wifi }) => !wifi).length < 2 ? `${device.id}\n${device.model}` : serial;
    groups.set(key, [...(groups.get(key) ?? []), device]);
  }
  const live = new Set(ready.map((serial) => saved[serial]));
  const used = new Set<number>();
  const waiting: Marked[][] = [];
  let changed = false;
  const give = (group: Marked[], mark: number) => {
    used.add(mark);
    for (const device of group) {
      if (device.mark === mark) continue;
      device.mark = mark;
      changed = true;
    }
  };
  for (const group of groups.values()) {
    const marks = group.flatMap(({ mark }) => mark !== undefined && !used.has(mark) ? [mark] : []);
    if (marks.length) give(group, Math.min(...marks));
    else if (group.some((device) => live.has(device))) waiting.push(group);
  }
  for (const group of waiting) {
    let mark = 1;
    while (used.has(mark)) mark++;
    give(group, mark);
  }
  return changed;
}

/** Gives a phone another number. The phone that had it takes the old one. */
export function swapMark(saved: Record<string, Marked>, serial: string, mark: number) {
  const old = saved[serial].mark;
  for (const device of Object.values(saved)) {
    if (device.mark === old) device.mark = mark;
    else if (device.mark === mark) device.mark = old;
  }
}
