import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { getAppPath: () => '' },
  ipcMain: {
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));

vi.mock('../main/ipc/nativeMainFrame', () => ({
  requireCurrentMainFrame: (event: { senderFrame?: unknown; sender?: { mainFrame?: unknown } }) => {
    if (!event?.senderFrame || event.senderFrame !== event.sender?.mainFrame) {
      throw new Error('untrusted-frame');
    }
  },
}));

import {
  CREDITS_INVENTORY_ID,
  CREDITS_READ_ELECTRON_NOTICE_CHANNEL,
  MAX_CREDITS_INVENTORY_BYTES,
  readOpenSourceCreditsInventory,
  registerCreditsIpc,
  resolveOpenSourceCreditsJsonPath,
} from '../main/ipc/creditsIpc';

const tempDirs: string[] = [];
afterEach(() => {
  handlers.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('creditsIpc on-disk openSourceCredits.json inventory', () => {
  it('resolves and reads openSourceCredits.json from disk without bundling it in renderer JS', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-credits-ipc-'));
    tempDirs.push(dir);
    const jsonPath = path.join(dir, 'openSourceCredits.json');
    const payload = JSON.stringify({
      schemaVersion: 1,
      packages: [{ id: 'storyforge@4.0.9', name: 'StoryForge' }],
    });
    writeFileSync(jsonPath, payload, 'utf8');

    expect(resolveOpenSourceCreditsJsonPath(jsonPath)).toBe(jsonPath);
    expect(resolveOpenSourceCreditsJsonPath(path.join(dir, 'missing.json'))).toBeNull();

    const result = await readOpenSourceCreditsInventory({ creditsJsonPath: jsonPath });
    expect(result).toEqual({
      ok: true,
      id: CREDITS_INVENTORY_ID,
      notices: [{ title: 'openSourceCredits.json', text: payload }],
    });

    const missing = await readOpenSourceCreditsInventory({
      creditsJsonPath: path.join(dir, 'missing.json'),
    });
    expect(missing).toEqual({
      ok: false,
      id: CREDITS_INVENTORY_ID,
      code: 'source-unavailable',
    });

    const emptyPath = path.join(dir, 'empty.json');
    writeFileSync(emptyPath, '', 'utf8');
    expect(await readOpenSourceCreditsInventory({ creditsJsonPath: emptyPath })).toEqual({
      ok: false,
      id: CREDITS_INVENTORY_ID,
      code: 'parse-error',
    });

    const oversizedPath = path.join(dir, 'oversized.json');
    writeFileSync(oversizedPath, '', 'utf8');
    truncateSync(oversizedPath, MAX_CREDITS_INVENTORY_BYTES + 1);
    expect(await readOpenSourceCreditsInventory({ creditsJsonPath: oversizedPath })).toEqual({
      ok: false,
      id: CREDITS_INVENTORY_ID,
      code: 'parse-error',
    });
  });

  it('serves CREDITS_INVENTORY_ID over the registered credits channel only to the trusted main frame', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-credits-ipc-handler-'));
    tempDirs.push(dir);
    const jsonPath = path.join(dir, 'openSourceCredits.json');
    const payload = JSON.stringify({ schemaVersion: 1, packages: [] });
    writeFileSync(jsonPath, payload, 'utf8');

    const mainFrame = { url: 'file:///app/dist/renderer/index.html' };
    const webContents = {
      mainFrame,
      isDestroyed: () => false,
      getURL: () => 'file:///app/dist/renderer/index.html',
    };
    const mainWin = { isDestroyed: () => false, webContents };

    registerCreditsIpc({
      getMainWindow: () => mainWin as never,
      rendererDocumentUrl: 'file:///app/dist/renderer/index.html',
      creditsJsonPath: jsonPath,
    });

    const handler = handlers.get(CREDITS_READ_ELECTRON_NOTICE_CHANNEL);
    expect(handler).toBeTypeOf('function');

    // Trusted main frame succeeds
    const res = await handler!(
      { sender: webContents, senderFrame: mainFrame },
      CREDITS_INVENTORY_ID,
    );
    expect(res).toEqual({
      ok: true,
      id: CREDITS_INVENTORY_ID,
      notices: [{ title: 'openSourceCredits.json', text: payload }],
    });

    // Subframe fails closed
    await expect(
      handler!(
        { sender: webContents, senderFrame: { url: 'https://evil.example/' } },
        CREDITS_INVENTORY_ID,
      ),
    ).rejects.toThrow(/untrusted-frame/);
  });
});
