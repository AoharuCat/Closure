// Independent plain-Node fixtures have no Electron UI, crypto or network host.
// None of these can issue native authority; unexpected use fails the child.
const unavailable = (name: string): never => {
  throw new Error(`Electron capability unavailable in Node filesystem fixture: ${name}`);
};
const refused = (name: string) => new Proxy({}, { get: () => unavailable(name) });
export const app = { isPackaged: false, getPath: () => unavailable('app.getPath') };
export const BrowserWindow = { getAllWindows: () => [], getFocusedWindow: () => null };
export const session = refused('session');
export const safeStorage = refused('safeStorage');
export const clipboard = refused('clipboard');
export const nativeImage = refused('nativeImage');
export const nativeTheme = refused('nativeTheme');
export const ipcMain = refused('ipcMain');
export const dialog = refused('dialog');
export const shell = refused('shell');
export const Menu = refused('Menu');
export const net = refused('net');
export const ClipboardItem = () => unavailable('ClipboardItem');
