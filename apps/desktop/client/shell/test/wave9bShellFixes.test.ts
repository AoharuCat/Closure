/**
 * Wave 9B Shell Regression Tests
 *
 * Covers the 4 shell-side bugs identified in Wave 9B QA (`qa-w9b-full-app-report.md`):
 * 1. BUG-W9B-P2-01: 00000 showcase sandbox missing `assets/images/cover.webp` self-heal & no dangling `coverImage`.
 * 2. BUG-W9B-P2-03: Windows drive-letter casing canonicalization & dedup across `project:create-directory` / `project:list-registered`.
 * 3. BUG-W9B-P2-06: `visual-studio:operation-propose` & `visual-studio:asset-import` strict Zod validation before property access (no bare TypeError).
 * 4. BUG-W9B-P2-07: `atlas:close` idempotent return on `project-unassociated` while preserving untrusted-frame Fail-Closed rejection.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';

const testState = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  initialHomeDir: '',
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  testState.initialHomeDir = fsMod.mkdtempSync(pathMod.join(actual.tmpdir(), 'closure-w9b-home-'));
  const isolatedHomedir = () => testState.homeDir || testState.initialHomeDir;
  return {
    ...actual,
    homedir: isolatedHomedir,
    default: {
      ...actual,
      homedir: isolatedHomedir,
    },
  };
});

const ipcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'home' && testState.homeDir) return testState.homeDir;
      if (name === 'userData' && testState.userDataDir) return testState.userDataDir;
      return path.join(testState.userDataDir || os.tmpdir(), `closure-w9b-test-${name}`);
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  shell: {
    trashItem: vi.fn(async () => undefined),
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
}));

import { VISUAL_STUDIO_IPC_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { VisualPipelineService } from '../main/imageStudio/visualPipelineService';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { registerAtlasWorkspaceIpc } from '../main/atlas/registration';
import {
  closeShowcaseSandbox,
  prepareShowcaseSandbox,
  resolveShowcaseTemplateDir,
} from '../main/ipc/showcaseSandboxIpc';
import { normalizeProjectRegistryPath } from '../main/db/projectRepository';
import { listVisualAssets } from '../main/db/visualRegistryRepository';
import { closeAllDbs, closeDb } from '../main/db/index';

function makeMainFrameEvent(
  senderId = 7001,
  url = 'file:///private-renderer/index.html',
): {
  event: IpcMainInvokeEvent;
  window: BrowserWindow;
} {
  const frame = { url };
  const sender = Object.assign(new EventEmitter(), {
    id: senderId,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => url,
    send: vi.fn(),
  });
  const window = {
    isDestroyed: () => false,
    webContents: sender,
  } as unknown as BrowserWindow;
  const event = {
    sender,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
  return { event, window };
}

describe('Wave 9B Shell Regression Fixes', () => {
  let tempRoot: string;

  beforeEach(() => {
    ipcHandlers.clear();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-w9b-shell-'));
    testState.homeDir = path.join(tempRoot, 'home');
    testState.userDataDir = path.join(tempRoot, 'userData');
    fs.mkdirSync(testState.homeDir, { recursive: true });
    fs.mkdirSync(testState.userDataDir, { recursive: true });
  });

  afterEach(async () => {
    try {
      closeAllDbs();
      closeDb();
    } catch {
      // ignore if already closed
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  afterAll(() => {
    try {
      closeAllDbs();
    } catch {
      // ignore if already closed
    }
    if (testState.initialHomeDir) {
      fs.rmSync(testState.initialHomeDir, { recursive: true, force: true });
    }
  });

  it('BUG-W9B-P2-01: re-seeds showcase sandbox if cover.webp is deleted and omits dangling coverImage when template lacks cover file', async () => {
    const userDataDir = path.join(tempRoot, 'userData-real');
    const opened = await prepareShowcaseSandbox({ userDataDir, reset: true });
    expect(opened.coverImage).toBeDefined();
    expect(fs.existsSync(opened.coverImage!)).toBe(true);

    // Delete cover.webp from seeded sandbox while stamp & git timeline remain intact
    fs.rmSync(opened.coverImage!, { force: true });
    expect(fs.existsSync(opened.coverImage!)).toBe(false);

    // Re-opening detects missing bundled asset and self-heals by re-seeding
    const healed = await prepareShowcaseSandbox({ userDataDir, reset: false });
    expect(healed.coverImage).toBeDefined();
    expect(fs.existsSync(healed.coverImage!)).toBe(true);
    await closeShowcaseSandbox({ userDataDir, removeFiles: true });

    // Custom template without cover.webp on disk (even though project.yaml references assets/images/cover.webp)
    const realTemplateDir = resolveShowcaseTemplateDir();
    const customTemplateDir = path.join(tempRoot, 'custom-showcase-template');
    fs.cpSync(realTemplateDir, customTemplateDir, { recursive: true });
    fs.rmSync(path.join(customTemplateDir, 'assets', 'images', 'cover.webp'), { force: true });

    const userDataNoCover = path.join(tempRoot, 'userData-nocover');
    const openedWithoutCover = await prepareShowcaseSandbox({
      userDataDir: userDataNoCover,
      templateDir: customTemplateDir,
      reset: true,
    });
    expect(openedWithoutCover.coverImage).toBeUndefined();
    await closeShowcaseSandbox({ userDataDir: userDataNoCover, removeFiles: true });
  }, 30_000);

  it('BUG-W9B-P2-03: canonicalizes Windows drive-letter casing to prevent duplicate project keys', () => {
    expect(normalizeProjectRegistryPath('c:\\workspace\\closure\\tmp\\QA-W9B-Synth')).toBe(
      'C:\\workspace\\closure\\tmp\\QA-W9B-Synth',
    );
    expect(normalizeProjectRegistryPath('C:/workspace/closure/tmp/QA-W9B-Synth/')).toBe(
      'C:\\workspace\\closure\\tmp\\QA-W9B-Synth',
    );
    expect(normalizeProjectRegistryPath('c:/workspace/closure/tmp/QA-W9B-Synth')).toBe(
      normalizeProjectRegistryPath('C:\\workspace\\closure\\tmp\\QA-W9B-Synth'),
    );
  });

  it('BUG-W9B-P2-06: visual-studio:operation-propose and visual-studio:asset-import reject missing fields with ZodError instead of bare TypeError', async () => {
    const pipeline = new VisualPipelineService();

    let proposeErr: unknown;
    try {
      // Missing `engine` previously crashed inside `estimateVisualProposalCost` with TypeError (reading 'startsWith')
      pipeline.proposeOperation({ projectId: '00001' } as never);
    } catch (err) {
      proposeErr = err;
    }
    expect(proposeErr).toBeInstanceOf(ZodError);

    registerVisualDirectorIpc({});
    const importHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetImport);
    expect(importHandler).toBeDefined();

    const { event } = makeMainFrameEvent(7002);
    let importErr: unknown;
    try {
      // Missing `sha256` / `relativePath` previously crashed inside `upsertVisualAsset` with TypeError (reading 'trim')
      await importHandler!(event, { projectId: '00001' });
    } catch (err) {
      importErr = err;
    }
    expect(importErr).toBeInstanceOf(ZodError);

    // P1-5: Invalid nested `bindUse: {}` MUST fail Zod validation BEFORE writing any dirty row to `closure_visual_assets`
    let bindUseErr: unknown;
    try {
      await importHandler!(event, {
        projectId: '00001',
        sha256: 'a'.repeat(64),
        relativePath: 'assets/images/test.png',
        mimeType: 'image/png',
        byteLength: 1024,
        width: 512,
        height: 512,
        bindUse: {},
      });
    } catch (err) {
      bindUseErr = err;
    }
    expect(bindUseErr).toBeInstanceOf(ZodError);
    expect(listVisualAssets('00001')).toHaveLength(0);
  });

  it('BUG-W9B-P2-07: atlas:close returns idempotently on project-unassociated while still rejecting untrusted frames', async () => {
    const rendererUrl = 'file:///private-atlas-w9b/index.html';
    const { event, window } = makeMainFrameEvent(7003, rendererUrl);
    const dispose = registerAtlasWorkspaceIpc({
      getMainWindow: () => window,
      rendererDocumentUrl: rendererUrl,
    });
    try {
      const closeHandler = ipcHandlers.get('atlas:close');
      expect(closeHandler).toBeDefined();

      // Trusted main-frame sender closing after project unwatch / switch should resolve cleanly without throwing
      const res = await closeHandler!(event, {
        projectPath: path.join(tempRoot, 'unwatched-project'),
        requestId: randomUUID(),
        sessionId: randomUUID(),
      });
      expect(res).toBeUndefined();

      // Untrusted / mismatched frame must STILL fail-closed
      const untrustedEvent = {
        sender: event.sender,
        senderFrame: { url: 'https://evil.example/frame.html' },
      } as unknown as IpcMainInvokeEvent;
      await expect(
        closeHandler!(untrustedEvent, {
          projectPath: path.join(tempRoot, 'unwatched-project'),
          requestId: randomUUID(),
          sessionId: randomUUID(),
        }),
      ).rejects.toThrow('scene-plan: untrusted-renderer');
    } finally {
      dispose();
    }
  });
});
