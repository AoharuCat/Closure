/**
 * Round 17 Micro P2 #3 — Main-Process Authoritative `visual-publish:run`
 * `force_blur` & `publicOnlyRedaction` / dual-track filtering regression suite.
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSyntheticPngWithTextChunks } from '@closure/shared-contracts/server';
import { VISUAL_STUDIO_IPC_CHANNELS } from '@closure/shared-contracts/contracts/channels';

const testEnv = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  initialHomeDir: '',
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  testEnv.initialHomeDir = fsMod.mkdtempSync(
    pathMod.join(actual.tmpdir(), 'closure-r17-pub-home-'),
  );
  const isolatedHomedir = () => testEnv.homeDir || testEnv.initialHomeDir;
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
      if (name === 'home' && testEnv.homeDir) return testEnv.homeDir;
      if (name === 'userData' && testEnv.userDataDir) return testEnv.userDataDir;
      return path.join(testEnv.userDataDir || os.tmpdir(), `closure-r17-${name}`);
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => undefined),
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

import { closeAllDbs } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { upsertVisualAsset } from '@closure/storage-engine/db/visualRegistryRepository';
import { allowPath, initProjectsRoot, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import type { RunVisualPublishPipelineResult } from '@closure/media-research/imageStudio/visualPublishService';
import { rmBestEffort } from './rmBestEffort';

function makeMainFrameEvent(senderId = 17001): IpcMainInvokeEvent {
  const frame = { url: 'file:///private-renderer/index.html', isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), {
    id: senderId,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function makePngBytes(tag: string): Buffer {
  return Buffer.from(
    buildSyntheticPngWithTextChunks(16, 16, [{ kind: 'tEXt', keyword: 'Description', text: tag }]),
  );
}

describe('Round 17 Micro P2 #3 — visual-publish:run authoritative force_blur filtering', () => {
  let tempRoot = '';
  let disposeVisual: (() => void) | null = null;
  const allowedDirs: string[] = [];

  function createProjectWithAssets(
    tag: string,
    profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  ) {
    const dir = path.join(tempRoot, 'Closure', `proj-${tag}`);
    fs.mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
    allowPath(dir);
    allowedDirs.push(dir);

    const rec = ensureProject({
      name: `R17测试-${tag}`,
      type: 'novel',
      localFingerprint: dir,
      path: dir,
    });
    fs.writeFileSync(
      path.join(dir, 'project.yaml'),
      `meta:\n  id: work-${rec.projectId}\n  project_id: "${rec.projectId}"\n  name: "R17测试-${tag}"\n  type: novel\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: profile }),
      'utf8',
    );

    const addAsset = (
      name: string,
      opts: {
        ratingScope?: 'general' | 'adult_only';
        blurOverride?: 'auto' | 'force_blur' | 'force_clear';
      } = {},
    ) => {
      const rel = `assets/images/${name}.png`;
      const abs = path.join(dir, rel);
      const bytes = makePngBytes(`${tag}:${name}`);
      fs.writeFileSync(abs, bytes);
      return upsertVisualAsset({
        assetId: `${tag}-${name}`,
        projectId: rec.projectId,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        relativePath: rel,
        mimeType: 'image/png',
        byteLength: bytes.byteLength,
        width: 16,
        height: 16,
        originKind: 'generated',
        ratingScope: opts.ratingScope ?? 'general',
        blurOverride: opts.blurOverride ?? 'auto',
      }).asset;
    };

    const normalAuto = addAsset('normal-auto', { ratingScope: 'general', blurOverride: 'auto' });
    const normalClear = addAsset('normal-clear', {
      ratingScope: 'general',
      blurOverride: 'force_clear',
    });
    const spoilerBlur = addAsset('spoiler-blur', {
      ratingScope: 'general',
      blurOverride: 'force_blur',
    });
    const adultAuto = addAsset('adult-auto', { ratingScope: 'adult_only', blurOverride: 'auto' });
    const adultBlur = addAsset('adult-blur', {
      ratingScope: 'adult_only',
      blurOverride: 'force_blur',
    });

    return {
      projectId: rec.projectId,
      dir,
      normalAuto,
      normalClear,
      spoilerBlur,
      adultAuto,
      adultBlur,
    };
  }

  beforeEach(() => {
    ipcHandlers.clear();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-r17-pub-'));
    testEnv.homeDir = path.join(tempRoot, 'home');
    testEnv.userDataDir = path.join(tempRoot, 'userData');
    fs.mkdirSync(testEnv.homeDir, { recursive: true });
    fs.mkdirSync(testEnv.userDataDir, { recursive: true });
    initProjectsRoot(tempRoot);
    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
  });

  afterEach(() => {
    disposeVisual?.();
    disposeVisual = null;
    for (const dir of allowedDirs.splice(0)) {
      revokePath(dir);
    }
    try {
      closeAllDbs();
    } catch {
      // ignore
    }
    rmBestEffort(tempRoot);
  });

  afterAll(() => {
    try {
      closeAllDbs();
    } catch {
      // ignore
    }
    if (testEnv.initialHomeDir) {
      rmBestEffort(testEnv.initialHomeDir);
    }
  });

  it('excludes force_blur assets on public_serialized even when renderer spoofs sourceAssetIds & archive/redaction flags, and still blocks adult_only', async () => {
    const { projectId, dir, normalAuto, normalClear, spoilerBlur, adultBlur } =
      createProjectWithAssets('pub', 'public_serialized');
    const publishRun = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;
    const ev = makeMainFrameEvent(17010);

    // 1. wipe_all_for_public_release with spoofed publicOnlyRedaction=false / excludeForceBlur=false
    const outDirWipe = path.join(dir, 'exports', 'visuals-wipe');
    const resWipe = (await publishRun(ev, {
      projectPath: dir,
      bookTitle: '公开书',
      exportScope: 'full_archive',
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: {
        jobId: 'r17-pub-wipe',
        projectId,
        sourceAssetIds: [normalAuto.assetId, normalClear.assetId, spoilerBlur.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'wipe_all_for_public_release',
        outputFormat: 'png',
        renameSegments: [{ kind: 'book_title' }, { kind: 'sequence', padWidth: 3 }],
        outputDir: outDirWipe,
      },
    })) as RunVisualPublishPipelineResult;

    expect(resWipe.artifacts.map((a) => a.sourceAssetId)).toEqual([
      normalAuto.assetId,
      normalClear.assetId,
    ]);
    expect(resWipe.artifacts.some((a) => a.sourceAssetId === spoilerBlur.assetId)).toBe(false);
    expect(fs.readdirSync(outDirWipe).filter((f) => f.endsWith('.png'))).toHaveLength(2);

    // 2. restore_original_for_archive on public_serialized (!allowAdult) STILL excludes force_blur
    const outDirRestore = path.join(dir, 'exports', 'visuals-restore');
    const resRestore = (await publishRun(ev, {
      projectPath: dir,
      bookTitle: '公开书',
      exportScope: 'full_archive',
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: {
        jobId: 'r17-pub-restore',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'restore_original_for_archive',
        outputFormat: 'png',
        renameSegments: [{ kind: 'book_title' }, { kind: 'sequence', padWidth: 3 }],
        outputDir: outDirRestore,
      },
    })) as RunVisualPublishPipelineResult;

    expect(resRestore.artifacts.map((a) => a.sourceAssetId)).toEqual([normalAuto.assetId]);
    expect(fs.readdirSync(outDirRestore).filter((f) => f.endsWith('.png'))).toHaveLength(1);

    // 3. Only force_blur asset submitted -> rejected with empty eligible assets error and zero disk output
    const outDirEmpty = path.join(dir, 'exports', 'visuals-only-blur');
    await expect(
      publishRun(ev, {
        projectPath: dir,
        request: {
          jobId: 'r17-pub-only-blur',
          projectId,
          sourceAssetIds: [spoilerBlur.assetId],
          useHardlinkStaging: true,
          detachBeforeWrite: true,
          metadataPolicy: 'wipe_all_for_public_release',
          outputFormat: 'png',
          renameSegments: [{ kind: 'sequence', padWidth: 3 }],
          outputDir: outDirEmpty,
        },
      }),
    ).rejects.toThrow(/没有可发布|公开隐藏/);
    expect(fs.existsSync(outDirEmpty)).toBe(false);

    // 4. adult_only asset (even with force_blur) on public_serialized -> still hard-rejected for adult_only track
    await expect(
      publishRun(ev, {
        projectPath: dir,
        request: {
          jobId: 'r17-pub-adult-blur',
          projectId,
          sourceAssetIds: [adultBlur.assetId],
          useHardlinkStaging: true,
          detachBeforeWrite: true,
          metadataPolicy: 'wipe_all_for_public_release',
          outputFormat: 'png',
          renameSegments: [{ kind: 'sequence', padWidth: 3 }],
          outputDir: path.join(dir, 'exports', 'visuals-adult-deny'),
        },
      }),
    ).rejects.toThrow(/adult_only/i);
  });

  it('adult_native_r18 excludes force_blur & adult_only on wipe_all_for_public_release / publicOnlyRedaction=true, and retains them on private restore_original_for_archive', async () => {
    const { projectId, dir, normalAuto, spoilerBlur, adultAuto } = createProjectWithAssets(
      'r18',
      'adult_native_r18',
    );
    const publishRun = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;
    const ev = makeMainFrameEvent(17011);

    // 1. wipe_all_for_public_release (even with spoofed publicOnlyRedaction=false) -> excludes force_blur & adult_only
    const outWipe = path.join(dir, 'exports', 'r18-public-wipe');
    const resWipe = (await publishRun(ev, {
      projectPath: dir,
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: {
        jobId: 'r17-r18-wipe',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId, adultAuto.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'wipe_all_for_public_release',
        outputFormat: 'png',
        renameSegments: [{ kind: 'sequence', padWidth: 3 }],
        outputDir: outWipe,
      },
    })) as RunVisualPublishPipelineResult;
    expect(resWipe.artifacts.map((a) => a.sourceAssetId)).toEqual([normalAuto.assetId]);

    // 2. restore_original_for_archive with publicOnlyRedaction=true -> excludes force_blur & adult_only
    const outRedacted = path.join(dir, 'exports', 'r18-redacted');
    const resRedacted = (await publishRun(ev, {
      projectPath: dir,
      publicOnlyRedaction: true,
      request: {
        jobId: 'r17-r18-redacted',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId, adultAuto.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'restore_original_for_archive',
        outputFormat: 'png',
        renameSegments: [{ kind: 'sequence', padWidth: 3 }],
        outputDir: outRedacted,
      },
    })) as RunVisualPublishPipelineResult;
    expect(resRedacted.artifacts.map((a) => a.sourceAssetId)).toEqual([normalAuto.assetId]);

    // 3. restore_original_for_archive (private full archive) -> retains normal, force_blur, AND adult_only!
    const outArchive = path.join(dir, 'exports', 'r18-private-archive');
    const resArchive = (await publishRun(ev, {
      projectPath: dir,
      exportScope: 'full_archive',
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: {
        jobId: 'r17-r18-archive',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId, adultAuto.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'restore_original_for_archive',
        outputFormat: 'png',
        renameSegments: [{ kind: 'sequence', padWidth: 3 }],
        outputDir: outArchive,
      },
    })) as RunVisualPublishPipelineResult;
    expect(resArchive.artifacts.map((a) => a.sourceAssetId)).toEqual([
      normalAuto.assetId,
      spoilerBlur.assetId,
      adultAuto.assetId,
    ]);
    expect(fs.readdirSync(outArchive).filter((f) => f.endsWith('.png'))).toHaveLength(3);
  });

  it('dual_track_hybrid defaults Fail-Closed to exclude force_blur & block adult_only, and retains both ONLY on explicit full_archive + restore_original_for_archive', async () => {
    const { projectId, dir, normalAuto, spoilerBlur, adultAuto } = createProjectWithAssets(
      'hyb',
      'dual_track_hybrid',
    );
    const publishRun = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;
    const ev = makeMainFrameEvent(17012);

    // 1. Omitted exportScope (Fail-Closed public_only) even with restore_original_for_archive -> excludes force_blur
    const outDefault = path.join(dir, 'exports', 'hyb-default');
    const resDefault = (await publishRun(ev, {
      projectPath: dir,
      request: {
        jobId: 'r17-hyb-default',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'restore_original_for_archive',
        outputFormat: 'png',
        renameSegments: [{ kind: 'sequence', padWidth: 3 }],
        outputDir: outDefault,
      },
    })) as RunVisualPublishPipelineResult;
    expect(resDefault.artifacts.map((a) => a.sourceAssetId)).toEqual([normalAuto.assetId]);

    // 2. Omitted exportScope with adult_only asset -> Fail-Closed throws adult_only error
    await expect(
      publishRun(ev, {
        projectPath: dir,
        request: {
          jobId: 'r17-hyb-default-adult',
          projectId,
          sourceAssetIds: [adultAuto.assetId],
          useHardlinkStaging: true,
          detachBeforeWrite: true,
          metadataPolicy: 'restore_original_for_archive',
          outputFormat: 'png',
          renameSegments: [{ kind: 'sequence', padWidth: 3 }],
          outputDir: path.join(dir, 'exports', 'hyb-default-adult'),
        },
      }),
    ).rejects.toThrow(/adult_only/i);

    // 3. Explicit full_archive + wipe_all_for_public_release -> public release excludes force_blur & adult_only
    const outFullWipe = path.join(dir, 'exports', 'hyb-full-wipe');
    const resFullWipe = (await publishRun(ev, {
      projectPath: dir,
      exportScope: 'full_archive',
      request: {
        jobId: 'r17-hyb-full-wipe',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId, adultAuto.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'wipe_all_for_public_release',
        outputFormat: 'png',
        renameSegments: [{ kind: 'sequence', padWidth: 3 }],
        outputDir: outFullWipe,
      },
    })) as RunVisualPublishPipelineResult;
    expect(resFullWipe.artifacts.map((a) => a.sourceAssetId)).toEqual([normalAuto.assetId]);

    // 4. Explicit full_archive + restore_original_for_archive -> retains normal, force_blur, AND adult_only
    const outFullArchive = path.join(dir, 'exports', 'hyb-full-archive');
    const resFullArchive = (await publishRun(ev, {
      projectPath: dir,
      exportScope: 'full_archive',
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: {
        jobId: 'r17-hyb-full-archive',
        projectId,
        sourceAssetIds: [normalAuto.assetId, spoilerBlur.assetId, adultAuto.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'restore_original_for_archive',
        outputFormat: 'png',
        renameSegments: [{ kind: 'sequence', padWidth: 3 }],
        outputDir: outFullArchive,
      },
    })) as RunVisualPublishPipelineResult;
    expect(resFullArchive.artifacts.map((a) => a.sourceAssetId)).toEqual([
      normalAuto.assetId,
      spoilerBlur.assetId,
      adultAuto.assetId,
    ]);
    expect(fs.readdirSync(outFullArchive).filter((f) => f.endsWith('.png'))).toHaveLength(3);
  });
});
