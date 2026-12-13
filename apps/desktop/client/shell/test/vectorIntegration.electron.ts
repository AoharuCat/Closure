import { homedir } from 'node:os';
/** Node functional environment only. No source, storage, native-operation or model authority is replaced. */
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const unavailable = (): never => {
  throw new Error('functional-environment/Electron-UI-or-network-not-admitted');
};
export const ipcMain = {
  handle(channel: string, handler: (...args: unknown[]) => unknown) {
    handlers.set(channel, handler);
  },
  on() {},
  removeHandler(channel: string) {
    handlers.delete(channel);
  },
  removeAllListeners() {},
};
export const testIpcHandler = (channel: string) => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`handler missing:${channel}`);
  return handler;
};
export const app = {
  isPackaged: false,
  getPath: () => homedir(),
  getAppPath: () => process.cwd(),
  getVersion: () => 'functional',
  whenReady: unavailable,
  on() {},
  once() {},
  getName: () => 'functional',
  getLocale: () => 'zh-CN',
  quit: unavailable,
  exit: unavailable,
};
export class BrowserWindow {
  constructor() {
    unavailable();
  }
  static getAllWindows() {
    return [];
  }
  static fromWebContents() {
    return null;
  }
}
export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: unavailable,
  decryptString: unavailable,
};
export const dialog = {
  showOpenDialog: unavailable,
  showSaveDialog: unavailable,
  showMessageBox: unavailable,
};
export const shell = {
  openPath: unavailable,
  openExternal: unavailable,
  showItemInFolder: unavailable,
};
export const net = { fetch: unavailable, request: unavailable };
export const session = { fromPartition: unavailable, defaultSession: undefined };
export const nativeImage = { createFromPath: unavailable, createFromBuffer: unavailable };
export const nativeTheme = {
  shouldUseDarkColors: false,
  themeSource: 'system',
  on() {},
  removeListener() {},
};
export class ClipboardItem {
  constructor() {
    unavailable();
  }
}
export const clipboard = { readText: unavailable, writeText: unavailable };
export const screen = { getAllDisplays: unavailable, getPrimaryDisplay: unavailable };
export const utilityProcess = { fork: unavailable };
export const webContents = { fromId: unavailable, getAllWebContents: () => [] };
export const Menu = { buildFromTemplate: unavailable, setApplicationMenu: unavailable };
export const protocol = { registerSchemesAsPrivileged() {}, handle: unavailable };
export const contextBridge = { exposeInMainWorld: unavailable };
export const ipcRenderer = { invoke: unavailable, on: unavailable };
