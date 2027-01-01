export interface Device {
  serial: string;
  state: string;
  model: string;
  wifi: boolean;
  /** The phone's own serial number, the same over every connection. Unknown until it has been read. */
  id?: string | null;
}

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

/** Lists a phone connected over both USB and Wi-Fi once. USB comes first, as it is faster and steadier. */
export function mergeConnections(devices: Device[]): MergedDevice[] {
  const key = (d: Device) => (d.state === 'device' && d.id ? `${d.id}\n${d.model}` : undefined);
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
