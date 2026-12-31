import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { rmBestEffort } from './rmBestEffort';

const handlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>>(),
);
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel, handler) => handlers.set(channel, handler)) },
  shell: { openPath: vi.fn() },
}));
const roots: string[] = [];
let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  vi.unstubAllEnvs();
  vi.resetModules();
  handlers.clear();
  for (const root of roots.splice(0)) rmBestEffort(root);
});

describe('renderer application error log projection', () => {
  it.each([
    'http://localhost:5173/index.html',
    'file:///C:/Program%20Files/Closure/dist/renderer/index.html',
  ])(
    'retains a fixed event and only app frames from the trusted document %s',
    async (documentUrl) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'closure-renderer-log-'));
      roots.push(root);
      vi.stubEnv('CLOSURE_LOG_DIR', root);
      vi.resetModules();
      const main = await import('@closure/shell-core/logger');
      close = main.closeDesktopLogs;
      const { registerLogIpc } = await import('../main/ipc/logIpc');
      const frame = { url: documentUrl };
      const contents = { mainFrame: frame, isDestroyed: () => false, getURL: () => documentUrl };
      const window = {
        webContents: contents,
        isDestroyed: () => false,
      } as unknown as BrowserWindow;
      const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
      registerLogIpc(() => window, documentUrl);
      const appFile = new URL('assets/index-main.js', documentUrl).href;
      const raw = 'PRIVATE_NOVEL_AND_UNPREFIXED_KEY';
      await handlers.get('log:write')!(event, {
        level: 'error',
        message: raw,
        meta: {
          stack: `TypeError: ${raw}\n    at component (${appFile}?token=${raw}:12:3)\n    at outside (file:///C:/Users/Private/My%20Novel/chapter.js:8:2)`,
          componentStack: `Component ${raw}\n at other (https://outside.invalid/${raw}.js:4:2)`,
          prompt: raw,
          source: raw,
        },
      });
      expect(main.readRecentSafeLogRecords()).toEqual([
        {
          at: expect.any(String),
          source: 'renderer',
          level: 'error',
          event: 'Unhandled renderer error',
          error: {
            type: 'TypeError',
            frames: [{ file: 'renderer/assets/index-main.js', line: 12, column: 3 }],
          },
        },
      ]);
      expect(JSON.stringify(main.readRecentSafeLogRecords())).not.toMatch(
        /PRIVATE|Users|Novel|token|componentStack|prompt|https|file:/,
      );
      await expect(
        handlers.get('log:write')!({ ...event, senderFrame: {} } as IpcMainInvokeEvent, {
          level: 'error',
          message: 'Unhandled renderer error',
        }),
      ).rejects.toThrow('log/untrusted-sender');
    },
  );
});
