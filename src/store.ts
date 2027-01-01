// Settings and known devices, kept in the webview's local storage.

export interface SavedDevice {
  model: string;
  wifi: boolean;
  quality?: string;
  /** See `Device.id`. */
  id?: string;
}

interface Config {
  layout: string;
  devices: Record<string, SavedDevice>;
}

const KEY = 'config';

export const config: Config = {
  layout: 'auto',
  devices: {},
  ...JSON.parse(localStorage.getItem(KEY) ?? '{}'),
};

export const save = () => localStorage.setItem(KEY, JSON.stringify(config));
