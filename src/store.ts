// Settings and known devices, kept in the webview's local storage.

export interface SavedDevice {
  model: string;
  wifi: boolean;
  quality?: string;
  /** See `Device.id`. */
  id?: string;
  /** The number the phone is shown with. */
  mark?: number;
}

interface Config {
  layout: string;
  /** Where Burp listens, as seen from this computer. */
  proxy: string;
  /** Folders of Frida projects, the last used first. */
  projects: string[];
  /** Runs projects in the app, in a terminal (`cmd`, `powershell`, `pwsh`), or only copies the command (`copy`). */
  runIn: string;
  /** Height of the project output, in percent of the page next to it. */
  outputSize: number;
  /** Its width, in the same way, when it is beside the screens. */
  outputWidth: number;
  /** Below the screens even if the window is wide enough to put it beside them. */
  outputBelow: boolean;
  /** Running a project again on a phone removes its earlier output. */
  clearOutput: boolean;
  /** Show the screens on the project page. */
  projectScreens: boolean;
  /** Show the choices of a project, not only its run button. */
  projectControls: boolean;
  projectSettings: Record<string, { script?: string; package?: string; attach?: boolean; device?: Record<string, boolean> }>;
  /** Serials of the phones last picked on the project page. */
  projectDevices: string[];
  /** The part of the Frida tab last picked. */
  fridaSection: string;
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
  outputSize: 45,
  outputWidth: 50,
  outputBelow: false,
  clearOutput: false,
  projectScreens: true,
  projectControls: true,
  projectSettings: {},
  projectDevices: [],
  fridaSection: 'server',
  keepAwake: false,
  clipboard: true,
  devices: {},
  ...JSON.parse(localStorage.getItem(KEY) ?? '{}'),
};

export const save = () => localStorage.setItem(KEY, JSON.stringify(config));
