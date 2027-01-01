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
