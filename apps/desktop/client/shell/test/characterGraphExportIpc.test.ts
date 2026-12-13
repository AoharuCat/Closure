import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const boundary = vi.hoisted(() => ({ handle: vi.fn(), dialog: vi.fn(), fromWebContents: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: boundary.handle },
  dialog: { showSaveDialog: boundary.dialog },
  BrowserWindow: { fromWebContents: boundary.fromWebContents },
}));
import { registerCharacterGraphExportIpc } from '../main/ipc/characterGraphExportIpc';
type Handler = (event: IpcMainInvokeEvent, contents: unknown) => Promise<'saved' | 'cancelled'>;
let directory: string;
function event(): IpcMainInvokeEvent {
  const mainFrame = {};
  return {
    sender: { mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as IpcMainInvokeEvent;
}
function handler(): Handler {
  return boundary.handle.mock.calls.find(
    ([channel]) => channel === 'character-graph:save-export',
  )![1] as Handler;
}
beforeEach(() => {
  boundary.handle.mockClear();
  boundary.dialog.mockReset();
  boundary.fromWebContents.mockReturnValue({ isDestroyed: () => false });
  directory = mkdtempSync(path.join(tmpdir(), 'graph-export-'));
  registerCharacterGraphExportIpc();
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});
describe('registered graph JSON save handler', () => {
  it('returns saved only after the actual dialog-selected file is atomically written', async () => {
    const target = path.join(directory, 'selected.json');
    boundary.dialog.mockResolvedValue({ canceled: false, filePath: target });
    expect(await handler()(event(), '{"qualified":"local-scope"}')).toBe('saved');
    expect(readFileSync(target, 'utf8')).toBe('{"qualified":"local-scope"}');
    expect(readdirSync(directory)).toEqual(['selected.json']);
    expect(boundary.dialog.mock.calls[0][1]).toMatchObject({
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
  });
  it('returns cancelled without writing when the user cancels the actual save dialog', async () => {
    boundary.dialog.mockResolvedValue({ canceled: true });
    expect(await handler()(event(), '{}')).toBe('cancelled');
    expect(readdirSync(directory)).toEqual([]);
  });
  it('propagates actual filesystem failure and protects managed project documents', async () => {
    boundary.dialog.mockResolvedValueOnce({
      canceled: false,
      filePath: path.join(directory, 'missing-parent', 'export.json'),
    });
    await expect(handler()(event(), '{}')).rejects.toThrow();
    expect(readdirSync(directory)).toEqual([]);
    boundary.dialog.mockResolvedValueOnce({
      canceled: false,
      filePath: path.join(directory, 'project.yaml'),
    });
    await expect(handler()(event(), '{}')).rejects.toThrow('Managed project document');
    expect(readdirSync(directory)).toEqual([]);
  });
  it('rejects an untrusted subframe before opening a dialog or writing', async () => {
    const untrusted = event();
    Object.defineProperty(untrusted, 'senderFrame', { value: {} });
    await expect(handler()(untrusted, '{}')).rejects.toThrow('untrusted-frame');
    expect(boundary.dialog).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  });
});
