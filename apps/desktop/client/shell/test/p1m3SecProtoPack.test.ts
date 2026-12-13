import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  netFetch: vi.fn(async () => new Response('png-bytes', { status: 200 })),
  getPath: vi.fn((_name?: string) => ''),
  mockDb: null as unknown,
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.5.0-test',
    getPath: (name: string) => mocks.getPath(name),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  dialog: {
    showOpenDialog: mocks.showOpenDialog,
    showSaveDialog: mocks.showSaveDialog,
  },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mocks.handlers.set(ch, fn);
    }),
    removeHandler: vi.fn((ch: string) => {
      mocks.handlers.delete(ch);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  net: {
    isOnline: () => false,
    fetch: mocks.netFetch,
  },
  session: {
    fromPartition: () => ({ fetch: vi.fn() }),
  },
  shell: {
    openExternal: vi.fn(),
    openPath: vi.fn(),
    showItemInFolder: vi.fn(),
    trashItem: vi.fn(),
  },
}));

vi.mock('../main/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db')>();
  return {
    ...actual,
    getDb: () => mocks.mockDb,
    closeDb: vi.fn(),
  };
});

import { openManagedSqliteDatabase } from '../main/db/index';
import {
  allowWritableProjectRoot,
  clearTransientFileGrants,
  consumeTransientFileGrantForPath,
  getReadableStaticRoots,
  getRevealableRoots,
  getWritableProjectRoots,
  revokePath,
} from '../main/ipc/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { fetchClosureFile } from '../main/orisonFileProtocol';
import { startObservability, stopObservability } from '../main/observability/runtime';
import afterPackSlim from '../build/afterPackSlim.mjs';
import { parseLsTreeBlobs } from '../../../../../scripts/publish-public.mjs';

function makeMainEvent(url = 'file:///C:/app/index.html', senderId = 77) {
  const mainFrame = { url, isDestroyed: () => false };
  const sender = {
    id: senderId,
    mainFrame,
    isDestroyed: () => false,
    getURL: () => url,
    send: vi.fn(),
  };
  return {
    event: { sender, senderFrame: mainFrame },
    window: { isDestroyed: () => false, webContents: sender },
  };
}

describe('P1 Micro Batch 3 security, observability, packaging & script hardening', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.handlers.clear();
    clearTransientFileGrants();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'p1m3-sec-proto-'));
    mocks.getPath.mockReturnValue(path.join(tmpDir, 'userData'));
    mkdirSync(path.join(tmpDir, 'userData'), { recursive: true });
  });

  afterEach(() => {
    stopObservability();
    clearTransientFileGrants();
    if (mocks.mockDb && typeof (mocks.mockDb as { close?: () => void }).close === 'function') {
      try {
        (mocks.mockDb as { close: () => void }).close();
      } catch {
        /* ignore */
      }
      mocks.mockDb = null;
    }
    rmBestEffort(tmpDir);
  });

  it('project:pick-cover-image issues a transient grant without permanently leaking readableStaticRoots', async () => {
    registerProjectIpc();
    const pickHandler = mocks.handlers.get('project:pick-cover-image')!;
    const externalCover = path.join(tmpDir, 'picked-cover.png');
    writeFileSync(externalCover, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [externalCover] });

    const beforeReadable = getReadableStaticRoots();
    const beforeWritable = getWritableProjectRoots();
    const beforeRevealable = getRevealableRoots();
    const { event } = makeMainEvent('file:///C:/app/index.html', 88);

    const picked = await pickHandler(event);
    expect(picked).toBe(path.resolve(externalCover));
    expect(getReadableStaticRoots()).toEqual(beforeReadable);
    expect(getWritableProjectRoots()).toEqual(beforeWritable);
    expect(getRevealableRoots()).toEqual(beforeRevealable);

    // Preview via closure-file protocol succeeds via transient cover-image grant
    const url = `orison-file:///${path.resolve(externalCover).replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const previewRes = await fetchClosureFile(url);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toBe('image/png');

    // copy-cover-image path grant consumption still works for the same sender
    expect(
      consumeTransientFileGrantForPath(externalCover, { senderId: 88, purpose: 'cover-image' }),
    ).toBe(true);
  });

  it('observability:command select-files and export-draft never call allowPath/revokePath or revoke real project roots', async () => {
    const dbPath = path.join(tmpDir, 'obs.sqlite');
    mocks.mockDb = openManagedSqliteDatabase(dbPath);
    const { event, window } = makeMainEvent('file:///C:/app/index.html', 91);
    startObservability(() => window as never, 'file:///C:/app/index.html');

    const cmdHandler = mocks.handlers.get('observability:command')!;
    const realProjectDir = path.join(tmpDir, 'real-project');
    mkdirSync(realProjectDir, { recursive: true });
    const projectLog = path.join(realProjectDir, 'diag.txt');
    writeFileSync(projectLog, 'project diagnostic log', 'utf8');
    allowWritableProjectRoot(realProjectDir);

    try {
      const writableBefore = getWritableProjectRoots();
      const externalLog = path.join(tmpDir, 'external-diag.txt');
      writeFileSync(externalLog, 'external diagnostic log', 'utf8');

      // 1. select-files on both a project file and an external file never mutates writableProjectRoots
      // and never revokes the real project root or leaks external paths into readableStaticRoots
      mocks.showOpenDialog.mockResolvedValueOnce({
        canceled: false,
        filePaths: [projectLog, externalLog],
      });
      const staged = (await cmdHandler(event, { type: 'select-files', kind: 'text' })) as {
        ok: boolean;
        snapshot?: { stagedAttachments: Array<{ attachmentId: string }> };
      };
      expect(staged.ok).toBe(true);
      expect(getWritableProjectRoots()).toEqual(writableBefore);
      expect(getReadableStaticRoots()).not.toContain(path.resolve(externalLog));
      expect(getRevealableRoots()).not.toContain(path.resolve(externalLog));

      // 2. prepare a draft and export-draft via assertExternalSaveDialogPath
      const prepared = (await cmdHandler(event, {
        type: 'prepare-report',
        attachmentIds: [],
        includeSafeEvents: false,
      })) as { ok: boolean; draft?: { draftId: string } };
      expect(prepared.ok).toBe(true);
      const draftId = prepared.draft!.draftId;

      // Rejects .git path via assertExternalSaveDialogPath
      const gitTarget = path.join(realProjectDir, '.git', 'leak.json');
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: gitTarget });
      const blocked = (await cmdHandler(event, { type: 'export-draft', draftId })) as {
        ok: boolean;
      };
      expect(blocked.ok).toBe(false);
      expect(existsSync(gitTarget)).toBe(false);

      // Succeeds for legitimate external .json without mutating any global root set
      const exportPath = path.join(tmpDir, 'exported-diag.json');
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: exportPath });
      const exported = (await cmdHandler(event, { type: 'export-draft', draftId })) as {
        ok: boolean;
        exported?: boolean;
      };
      expect(exported.ok).toBe(true);
      expect(exported.exported).toBe(true);
      expect(existsSync(exportPath)).toBe(true);
      expect(readFileSync(exportPath, 'utf8')).toContain('"report"');
      expect(getWritableProjectRoots()).toEqual(writableBefore);
      expect(getReadableStaticRoots()).not.toContain(path.resolve(exportPath));
    } finally {
      revokePath(realProjectDir);
    }
  });

  it('afterPackSlim also prunes foreign platform/arch binaries in resources/local-embedding/runtime/node_modules/onnxruntime-node/bin', async () => {
    const appOutDir = path.join(tmpDir, 'win-unpacked');
    const mk = (rel: string) => {
      const full = path.join(appOutDir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, 'bin');
      return full;
    };
    const keepWinX64 = mk(
      'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll',
    );
    const dropWinArm64 = mk(
      'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/win32/arm64/onnxruntime.dll',
    );
    const dropDarwin = mk(
      'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.dylib',
    );
    const dropLinux = mk(
      'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so',
    );
    mk('resources/visual-kb/visual-dictionary.sqlite');

    await afterPackSlim({ appOutDir, electronPlatformName: 'win32', arch: 1 });

    expect(existsSync(keepWinX64)).toBe(true);
    expect(existsSync(dropWinArm64)).toBe(false);
    expect(existsSync(dropDarwin)).toBe(false);
    expect(existsSync(dropLinux)).toBe(false);
  });

  it('afterPackSlim prunes foreign onnxruntime-node and @img/sharp binaries on Linux x64 and arm64 while preserving Linux .so/.node', async () => {
    for (const [archId, archName, otherArch] of [
      [1, 'x64', 'arm64'],
      [3, 'arm64', 'x64'],
    ] as const) {
      const appOutDir = path.join(tmpDir, `linux-${archName}-unpacked`);
      const mk = (rel: string) => {
        const full = path.join(appOutDir, rel);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, 'bin');
        return full;
      };
      const keepOrtSo = mk(
        `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${archName}/libonnxruntime.so.1`,
      );
      const keepOrtNode = mk(
        `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${archName}/onnxruntime_binding.node`,
      );
      const dropOrtOther = mk(
        `resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/linux/${otherArch}/libonnxruntime.so`,
      );
      const dropOrtWin = mk(
        'resources/local-embedding/runtime/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll',
      );
      const keepSharp = mk(
        `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${archName}/lib/sharp.node`,
      );
      const keepSharpMusl = mk(
        `resources/local-embedding/runtime/node_modules/@img/sharp-linuxmusl-${archName}/lib/sharp.node`,
      );
      const keepVips = mk(
        `resources/local-embedding/runtime/node_modules/@img/sharp-libvips-linux-${archName}/lib/libvips-cpp.so.8`,
      );
      const keepColour = mk('resources/local-embedding/runtime/node_modules/@img/colour/index.js');
      const dropSharpWin = mk(
        'resources/local-embedding/runtime/node_modules/@img/sharp-win32-x64/lib/sharp.node',
      );
      const dropSharpOther = mk(
        `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${otherArch}/lib/sharp.node`,
      );
      const dropVipsDarwin = mk(
        'resources/local-embedding/runtime/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.dylib',
      );
      mk('resources/visual-kb/visual-dictionary.sqlite');

      await afterPackSlim({ appOutDir, electronPlatformName: 'linux', arch: archId });

      expect(existsSync(keepOrtSo)).toBe(true);
      expect(existsSync(keepOrtNode)).toBe(true);
      expect(existsSync(dropOrtOther)).toBe(false);
      expect(existsSync(dropOrtWin)).toBe(false);
      expect(existsSync(keepSharp)).toBe(true);
      expect(existsSync(keepSharpMusl)).toBe(true);
      expect(existsSync(keepVips)).toBe(true);
      expect(existsSync(keepColour)).toBe(true);
      expect(existsSync(dropSharpWin)).toBe(false);
      expect(existsSync(dropSharpOther)).toBe(false);
      expect(existsSync(dropVipsDarwin)).toBe(false);
    }
  });

  it('publish-public parseLsTreeBlobs parses NUL-delimited ls-tree output with spaces and Unicode paths in one batch', () => {
    const sample = [
      '100644 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tREADME.md',
      '100644 blob bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tdocs/guides/时间线 指南.md',
      '100755 blob cccccccccccccccccccccccccccccccccccccccc\tscripts/publish-public.mjs',
      '',
    ].join('\0');
    const map = parseLsTreeBlobs(sample, true);
    expect(map.size).toBe(3);
    expect(map.get('README.md')).toBe('a'.repeat(40));
    expect(map.get('docs/guides/时间线 指南.md')).toBe('b'.repeat(40));
    expect(map.get('scripts/publish-public.mjs')).toBe('c'.repeat(40));
  });
});
