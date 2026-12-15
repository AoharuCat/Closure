import path from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatGPTStoreOwnership } from '../main/auth/chatgpt/types';

const seam = vi.hoisted(() => ({
  getPath: vi.fn(),
  realpath: vi.fn(),
  lstat: vi.fn(),
  createRoot: vi.fn(),
  verifyRoot: vi.fn(),
  createService: vi.fn(),
  install: vi.fn(),
  openExternal: vi.fn(),
  close: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: seam.getPath },
  shell: { openExternal: seam.openExternal },
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  realpathSync: Object.assign(seam.realpath, { native: seam.realpath }),
}));
vi.mock('node:fs/promises', () => ({ lstat: seam.lstat }));
vi.mock('../main/auth/chatgpt/privateDirectory', async (original) => ({
  ...(await original<typeof import('../main/auth/chatgpt/privateDirectory')>()),
  createPrivateAuthDirectoryRoot: seam.createRoot,
  securePrivateAuthDirectoryRoot: seam.verifyRoot,
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: seam.warn }) }));
vi.mock('../main/db/index', () => ({ closeDb: () => undefined }));
vi.mock('../main/auth/chatgpt/desktop', () => ({
  createDesktopChatGPTService: seam.createService,
}));
vi.mock('../main/auth/chatgpt/service', () => ({ installDesktopChatGPTService: seam.install }));
import { createProductionChatGPTAuth } from '../main/auth/chatgpt/production';
import { PrivateAuthGuardError } from '../main/auth/chatgpt/privateDirectory';

const parent = path.resolve('fixture-private-profile');
const root = path.join(parent, 'chatgpt-auth');
beforeEach(() => {
  vi.clearAllMocks();
  seam.getPath.mockReturnValue(parent);
  seam.realpath.mockReturnValue(parent);
  seam.createRoot.mockResolvedValue(root);
  seam.verifyRoot.mockResolvedValue(undefined);
  seam.lstat.mockResolvedValue({});
  seam.close.mockResolvedValue(undefined);
  seam.createService.mockReturnValue({ close: seam.close });
});
afterEach(() => vi.restoreAllMocks());
function ownership(): ChatGPTStoreOwnership {
  return seam.createService.mock.calls[0]![0].ownership;
}

describe('ChatGPT production profile wiring', () => {
  it('uses the actual existing instance result and refuses a secondary before any path or store access', async () => {
    const lifecycle = createProductionChatGPTAuth(false);
    expect(() => lifecycle.getService()).toThrow('store-busy');
    expect(seam.getPath).not.toHaveBeenCalled();
    expect(seam.createService).not.toHaveBeenCalled();
    expect(seam.createRoot).not.toHaveBeenCalled();
    await lifecycle.close();
  });

  it('installs one Main service for the selected private userData root and only verifies an existing directory', async () => {
    const lifecycle = createProductionChatGPTAuth(true);
    expect(seam.getPath).toHaveBeenCalledExactlyOnceWith('userData');
    expect(seam.createService.mock.calls[0]![0].directory).toBe(root);
    expect(seam.install).toHaveBeenCalledExactlyOnceWith(lifecycle.getService());
    await ownership().assertPrivateDirectory(root);
    expect(seam.createRoot).not.toHaveBeenCalled();
    expect(seam.verifyRoot).toHaveBeenCalledWith(root, 'root-directory', expect.any(AbortSignal));
  });

  it('creates only the dedicated new child with the shared physical primitive and never another credential root', async () => {
    seam.lstat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    createProductionChatGPTAuth(true);
    await ownership().assertPrivateDirectory(root);
    expect(seam.createRoot).toHaveBeenCalledWith(parent, expect.any(AbortSignal), 'chatgpt-auth');
    await expect(
      ownership().assertPrivateDirectory(path.join(parent, 'codex-dedicated-auth')),
    ).rejects.toThrow('storage-failed');
    expect(seam.createRoot).toHaveBeenCalledTimes(1);
  });

  it('avoids a duplicate physical verification after fresh creation and verifies every later existing-directory access', async () => {
    seam.lstat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    createProductionChatGPTAuth(true);
    const owner = ownership();
    await owner.assertPrivateDirectory(root);
    expect(seam.createRoot).toHaveBeenCalledExactlyOnceWith(
      parent,
      expect.any(AbortSignal),
      'chatgpt-auth',
    );
    expect(seam.verifyRoot).not.toHaveBeenCalled();
    await owner.assertPrivateDirectory(root);
    await owner.assertPrivateDirectory(root);
    expect(seam.createRoot).toHaveBeenCalledTimes(1);
    expect(seam.verifyRoot).toHaveBeenCalledTimes(2);
    expect(
      seam.verifyRoot.mock.calls.every(
        ([actual, stage, signal]) =>
          actual === root && stage === 'root-directory' && signal instanceof AbortSignal,
      ),
    ).toBe(true);
  });

  it('does not turn a permission or validation failure into directory creation or a plaintext fallback', async () => {
    seam.lstat.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    createProductionChatGPTAuth(true);
    await expect(ownership().assertPrivateDirectory(root)).rejects.toThrow('denied');
    expect(seam.createRoot).not.toHaveBeenCalled();
    seam.verifyRoot.mockRejectedValueOnce(new Error('unverified'));
    await expect(ownership().assertPrivateDirectory(root)).rejects.toThrow('unverified');
  });

  it('closes admission immediately and keeps its close promise pending until the Main service drains', async () => {
    let finish!: () => void;
    seam.close.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const lifecycle = createProductionChatGPTAuth(true);
    const pending = lifecycle.close();
    expect(() => lifecycle.getService()).toThrow('store-busy');
    expect(() => ownership().assertExclusive()).toThrow('store-busy');
    expect(lifecycle.close()).toBe(pending);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await pending;
    expect(seam.close).toHaveBeenCalledTimes(1);
  });

  it('reports only the physical helper stage and finite timing while preserving a cold directory failure', async () => {
    const error = new PrivateAuthGuardError('codex-authentication-acl-unverified', {
      stage: 'root-directory',
      reason: 'helper-deadline',
      authCopied: false,
      elapsedMs: 14999,
      timeoutMs: 15000,
      timedOut: true,
    });
    error.message = 'private-path-and-credential-must-not-be-recorded';
    seam.verifyRoot.mockRejectedValueOnce(error);
    createProductionChatGPTAuth(true);
    await expect(ownership().assertPrivateDirectory(root)).rejects.toBe(error);
    expect(seam.warn).toHaveBeenCalledExactlyOnceWith(
      {
        phase: 'store-directory',
        code: 'storage-failed',
        stage: 'root-directory',
        reason: 'helper-deadline',
        elapsedMs: 14999,
        timeoutMs: 15000,
        timedOut: true,
      },
      'ChatGPT private directory check failed',
    );
    expect(JSON.stringify(seam.warn.mock.calls)).not.toContain('private-path');
    expect(seam.createRoot).not.toHaveBeenCalled();
  });

  it('Main installs from the existing lock and joins auth close to the original shared quit barrier', () => {
    // Source-only entry check: importing Main would run forbidden real profile startup.
    const source = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8');
    const coordinator = readFileSync(
      new URL('../main/lifecycle/mainShutdownCoordinator.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('createProductionChatGPTAuth(ordinaryAppInstanceAcquired)');
    expect(source).toMatch(
      /closeChatGPTAuth:\s*async\s*\(\)\s*=>\s*\{\s*await\s+chatGPTAuth\?\.close\(\);\s*\}/,
    );
    expect(source).toContain('shutdownCoordinator.handleWillQuit(event)');
    expect(coordinator).toContain('deps.closeChatGPTAuth()');
    expect(coordinator).toContain(
      'nativeHostQuitBarrier = Promise.allSettled([parserAndLocalDrain, accountDrain])',
    );
    expect(coordinator.indexOf('const accountDrain =')).toBeLessThan(
      coordinator.indexOf(
        'nativeHostQuitBarrier = Promise.allSettled([parserAndLocalDrain, accountDrain])',
      ),
    );
    expect(coordinator).toContain('await nativeHostQuitBarrier');
  });
});
