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
  /** Where Burp listens, as seen from this computer. */
  proxy: string;
  /** Folders of Frida projects, the last used first. */
  projects: string[];
  /** Runs projects in the app, in a terminal (`cmd`, `powershell`, `pwsh`), or only copies the command (`copy`). */
  runIn: string;
  projectSettings: Record<string, { script?: string; package?: string; device?: Record<string, boolean> }>;
  /** Keep phones from locking while their screen is open here. */
  keepAwake: boolean;
  /** Copy the phone's clipboard to this computer. */
  clipboard: boolean;
  devices: Record<string, SavedDevice>;
}

const KEY = 'config';

export const config: Config = {
  layout: 'auto',
  proxy: '127.0.0.1:8080',
  projects: [],
  runIn: 'app',
  projectSettings: {},
  keepAwake: false,
  clipboard: true,
  devices: {},
  ...JSON.parse(localStorage.getItem(KEY) ?? '{}'),
};

export const save = () => localStorage.setItem(KEY, JSON.stringify(config));
