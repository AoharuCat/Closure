/**
 * Round 7 Regression Test Suite:
 * - Item 2: deepInquiryIpc single-segment ID + containment & symlink guard against path-traversal rm -rf
 * - Item 3: Disk visual-export-bindings.json fallback SQLite authority filtering (preflight / build-bundle / pdf / direct)
 * - Item 4: assetImport & upsertVisualAsset SHA-256 cross-rail dedup prevention for adult_only assets
 * - Item 5: DerivedIndexBus early effectiveModelSig resolution for L1 derived_index_chunks vector reuse
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEEP_INQUIRY_CHANNELS,
  MANUSCRIPT_EXPORT_LIMITS,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';
import {
  MANUSCRIPT_EXPORT_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';

const testEnv = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  initialHomeDir: '',
  capturedHtmls: [] as string[],
  mockProdModelSig: null as string | null,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  testEnv.initialHomeDir = fsMod.mkdtempSync(pathMod.join(actual.tmpdir(), 'closure-r7-home-'));
  const isolatedHomedir = () => testEnv.homeDir || testEnv.initialHomeDir;
  return {
    ...actual,
    homedir: isolatedHomedir,
    default: { ...actual, homedir: isolatedHomedir },
  };
});

vi.mock('../main/graphRag/threeWayProductionBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/graphRag/threeWayProductionBridge')>();
  return {
    ...actual,
    resolveProductionThreeWayEmbedder: vi.fn(async (projectId: string) => {
      if (testEnv.mockProdModelSig) {
        return {
          modelSig: testEnv.mockProdModelSig,
          embedDocuments: async (texts: readonly string[]) =>
            texts.map((t) => [t.length, 1, 0.5, 0.25]),
          embedQuery: async (text: string) => [text.length, 1, 0.5, 0.25],
        };
      }
      return actual.resolveProductionThreeWayEmbedder(projectId);
    }),
  };
});

const ipcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'home' && testEnv.homeDir) return testEnv.homeDir;
      if (name === 'userData' && testEnv.userDataDir) return testEnv.userDataDir;
      return path.join(testEnv.userDataDir || os.tmpdir(), `closure-r7-${name}`);
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: Object.assign(
    function MockBrowserWindow() {
      return {
        loadFile: vi.fn(async (filePath: string) => {
          testEnv.capturedHtmls.push(fs.readFileSync(filePath, 'utf8'));
        }),
        loadURL: vi.fn(async (url: string) => {
          testEnv.capturedHtmls.push(decodeURIComponent(url));
        }),
        isDestroyed: () => false,
        destroy: vi.fn(),
        webContents: {
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          printToPDF: vi.fn(async () => Buffer.from('%PDF-1.7-r7-mock')),
        },
      };
    },
    {
      getAllWindows: vi.fn(() => []),
      fromWebContents: vi.fn(() => undefined),
    },
  ),
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  shell: { trashItem: vi.fn(async () => undefined) },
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

vi.mock('../main/core/nativeProjectAuthority', () => ({
  authorizedNativeProject: vi.fn((_event: IpcMainInvokeEvent, projectPath: string) => projectPath),
}));

import { closeAllDbs } from '../main/db/index';
import { DerivedIndexBus } from '../main/db/derivedIndexBus';
import { openProjectSqliteDatabase } from '../main/db/projectDatabase';
import { ensureProject } from '../main/db/projectRepository';
import { SharedEmbeddingCache } from '../main/db/sharedEmbeddingCache';
import {
  listAllVisualAssetUses,
  softDeleteVisualAsset,
  upsertVisualAsset,
} from '../main/db/visualRegistryRepository';
import {
  resolveManuscriptVisualBundle,
  type BuildManuscriptVisualExportResult,
} from '../main/fs/manuscriptExportVisuals';
import { encodeRawPixelsToPng } from '../main/imageStudio/visualPixelCodec';
import {
  DEEP_INQUIRY_DELETE_CHANNELS,
  deleteDeepInquiryRun,
  deleteDeepReadingSession,
  registerDeepInquiryIpc,
  unregisterDeepInquiryIpc,
} from '../main/ipc/deepInquiryIpc';
import { registerManuscriptExportIpc } from '../main/ipc/manuscriptExportIpc';
import { allowPath, initProjectsRoot } from '../main/core/pathGuard';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

function makeMainFrameEvent(senderId = 9701): IpcMainInvokeEvent {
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

function createDiskProject(
  root: string,
  tag: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
): { projectId: string; dir: string } {
  const dir = path.join(root, 'Closure', `proj-${tag}`);
  fs.mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.closure'), { recursive: true });
  allowPath(dir);
  const rec = ensureProject({
    name: `R7作品-${tag}`,
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  });
  fs.writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  id: work-${rec.projectId}\n  project_id: "${rec.projectId}"\n  name: "R7作品-${tag}"\n  type: novel\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf8',
  );
  return { projectId: rec.projectId, dir };
}

function buildSnapshotFixture(params: {
  projectId: string;
  projectPath: string;
  chapters: Array<{ id: string; title: string; body: string }>;
}): ManuscriptExportSnapshot {
  const work = {
    namespace: 'project' as const,
    registryId: params.projectId,
    workId: `work-${params.projectId}`,
  };
  const docHash = 'b'.repeat(64);
  const chList = params.chapters.map((ch, idx) => {
    const fileHash = createHash('sha256').update(ch.body).digest('hex');
    return {
      id: ch.id,
      title: ch.title,
      sortOrder: idx,
      body: ch.body,
      sections: [
        {
          id: `${ch.id}-main`,
          sortOrder: 0,
          contentFile: `chapters/${ch.id}.md`,
          content: ch.body,
          proof: {
            relativePath: `chapters/${ch.id}.md`,
            absolutePath: path.join(params.projectPath, 'chapters', `${ch.id}.md`),
            realPath: path.join(params.projectPath, 'chapters', `${ch.id}.md`),
            byteLength: Buffer.byteLength(ch.body, 'utf8'),
            sha256: fileHash,
            sourceRef: {
              work,
              domain: 'chapter-file' as const,
              sourceId: ch.id,
              clock: 'chapter-file-sha' as const,
              revision: fileHash,
              contentHash: fileHash,
              locator: { kind: 'chapter-file' as const, key: `chapters/${ch.id}.md` },
            },
          },
        },
      ],
    };
  });
  const totalBytes = chList.reduce((acc, c) => acc + Buffer.byteLength(c.body, 'utf8'), 0);
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000097',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath: params.projectPath,
    realProjectPath: params.projectPath,
    work,
    project: { name: 'R7快照测试书', type: 'novel', version: 1 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: path.join(params.projectPath, 'project.yaml'),
      realPath: path.join(params.projectPath, 'project.yaml'),
      byteLength: 64,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '1',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: chList,
    totalManuscriptBytes: totalBytes,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'c'.repeat(64),
  });
}

describe('Round 7 Shell & Lockfile Security/Reliability Fixes', () => {
  let tempRoot = '';
  let disposeVisual: (() => void) | null = null;
  const pngBytes = encodeRawPixelsToPng(Buffer.alloc(8 * 8 * 3, 160), 8, 8, 2);

  beforeEach(() => {
    ipcHandlers.clear();
    testEnv.capturedHtmls = [];
    testEnv.mockProdModelSig = null;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-r7-shell-'));
    testEnv.homeDir = path.join(tempRoot, 'home');
    testEnv.userDataDir = path.join(tempRoot, 'userData');
    fs.mkdirSync(testEnv.homeDir, { recursive: true });
    fs.mkdirSync(testEnv.userDataDir, { recursive: true });
    initProjectsRoot(tempRoot);
  });

  afterEach(() => {
    disposeVisual?.();
    disposeVisual = null;
    unregisterDeepInquiryIpc();
    try {
      closeAllDbs();
    } catch {
      // ignore
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  afterAll(() => {
    try {
      closeAllDbs();
    } catch {
      // ignore
    }
    if (testEnv.initialHomeDir) {
      fs.rmSync(testEnv.initialHomeDir, { recursive: true, force: true });
    }
  });

  it('Item 2: deepInquiryIpc rejects path-traversal IDs and symlinks without touching chapters or project files', async () => {
    const { dir: projDir } = createDiskProject(tempRoot, 'inq-guard', 'public_serialized');
    const chapterFile = path.join(projDir, 'chapters', 'ch-001.md');
    fs.writeFileSync(chapterFile, '珍贵正文，绝不可被删除。', 'utf8');
    const safeRunDir = path.join(projDir, '.closure', 'inquiry', 'runs', 'inq-a1b2c3d4-e5f');
    const safeReadDir = path.join(projDir, '.closure', 'inquiry', 'reading', 'read-12345678abcd');
    fs.mkdirSync(safeRunDir, { recursive: true });
    fs.mkdirSync(safeReadDir, { recursive: true });
    fs.writeFileSync(path.join(safeRunDir, 'report.md'), 'ok', 'utf8');
    fs.writeFileSync(path.join(safeReadDir, 'HIGHLIGHTS.md'), 'ok', 'utf8');

    registerDeepInquiryIpc();
    const ev = makeMainFrameEvent(9702);
    const deleteRunIpc = ipcHandlers.get(DEEP_INQUIRY_DELETE_CHANNELS.deleteRun)!;
    const deleteSessionIpc = ipcHandlers.get(DEEP_INQUIRY_DELETE_CHANNELS.deleteReadingSession)!;
    const getRunDetailIpc = ipcHandlers.get(DEEP_INQUIRY_CHANNELS.getRunDetail)!;
    const getReadingDetailIpc = ipcHandlers.get(DEEP_INQUIRY_CHANNELS.getReadingDetail)!;

    const badIds = [
      '../../../chapters',
      '../../..',
      '.',
      '..',
      'a/b',
      'a\\b',
      'inq\0evil',
      '../runs',
    ];
    for (const badId of badIds) {
      await expect(deleteDeepInquiryRun(projDir, badId)).rejects.toThrow(/DEEP_INQUIRY_INVALID_ID/);
      await expect(deleteDeepReadingSession(projDir, badId)).rejects.toThrow(
        /DEEP_INQUIRY_INVALID_ID/,
      );
      await expect(deleteRunIpc(ev, { projectPath: projDir, runId: badId })).rejects.toThrow();
      await expect(
        deleteSessionIpc(ev, { projectPath: projDir, sessionId: badId }),
      ).rejects.toThrow();
      await expect(getRunDetailIpc(ev, { projectPath: projDir, runId: badId })).rejects.toThrow();
      await expect(
        getReadingDetailIpc(ev, { projectPath: projDir, sessionId: badId }),
      ).rejects.toThrow();
    }

    // Symlink/junction placed at `.closure/inquiry/runs/inq-symlink -> chapters` MUST be refused without touching chapters!
    const symRunLink = path.join(projDir, '.closure', 'inquiry', 'runs', 'inq-symlink');
    let linkCreated = false;
    try {
      fs.symlinkSync(
        path.join(projDir, 'chapters'),
        symRunLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      linkCreated = true;
    } catch {
      // Ignore if OS lacks symlink/junction support
    }
    if (linkCreated) {
      await expect(deleteDeepInquiryRun(projDir, 'inq-symlink')).rejects.toThrow(
        /DEEP_INQUIRY_SYMLINK_FORBIDDEN/,
      );
      expect(fs.existsSync(chapterFile)).toBe(true);
      expect(fs.readFileSync(chapterFile, 'utf8')).toBe('珍贵正文，绝不可被删除。');
      fs.unlinkSync(symRunLink);
    }

    // Bucket root symlink/junction `.closure/inquiry/artifacts -> chapters` MUST also be refused!
    const symBucketLink = path.join(projDir, '.closure', 'inquiry', 'artifacts');
    let bucketLinkCreated = false;
    try {
      fs.symlinkSync(
        path.join(projDir, 'chapters'),
        symBucketLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      bucketLinkCreated = true;
    } catch {
      // ignore
    }
    if (bucketLinkCreated) {
      await expect(deleteDeepInquiryRun(projDir, 'inq-a1b2c3d4-e5f')).rejects.toThrow(
        /DEEP_INQUIRY_SYMLINK_FORBIDDEN/,
      );
      expect(fs.existsSync(chapterFile)).toBe(true);
      fs.unlinkSync(symBucketLink);
    }

    // Legitimate single-segment IDs delete cleanly while preserving chapters
    const delRunRes = await deleteDeepInquiryRun(projDir, 'inq-a1b2c3d4-e5f');
    expect(delRunRes.ok).toBe(true);
    expect(delRunRes.deleted).toBe(true);
    expect(fs.existsSync(safeRunDir)).toBe(false);

    const delReadRes = await deleteDeepReadingSession(projDir, 'read-12345678abcd');
    expect(delReadRes.ok).toBe(true);
    expect(delReadRes.deleted).toBe(true);
    expect(fs.existsSync(safeReadDir)).toBe(false);

    expect(fs.existsSync(chapterFile)).toBe(true);
    expect(fs.readFileSync(chapterFile, 'utf8')).toBe('珍贵正文，绝不可被删除。');
  });

  it('Item 3: disk visual-export-bindings.json fallback enforces SQLite authority across preflight, build-bundle, pdf snapshot, and direct resolve', async () => {
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'disk-bind-pub',
      'public_serialized',
    );
    const { projectId: hybId, dir: hybDir } = createDiskProject(
      tempRoot,
      'disk-bind-hyb',
      'dual_track_hybrid',
    );

    for (const [pid, dir] of [
      [pubId, pubDir],
      [hybId, hybDir],
    ] as const) {
      fs.writeFileSync(path.join(dir, 'assets', 'images', 'clean.png'), pngBytes);
      fs.writeFileSync(path.join(dir, 'assets', 'images', 'deleted.png'), pngBytes);
      fs.writeFileSync(path.join(dir, 'assets', 'images', 'adult.png'), pngBytes);

      const cleanAsset = upsertVisualAsset({
        projectId: pid,
        sha256: createHash('sha256').update(`${pid}-clean`).digest('hex'),
        relativePath: 'assets/images/clean.png',
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        width: 8,
        height: 8,
        ratingScope: 'general',
      }).asset;
      const delAsset = upsertVisualAsset({
        projectId: pid,
        sha256: createHash('sha256').update(`${pid}-del`).digest('hex'),
        relativePath: 'assets/images/deleted.png',
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        width: 8,
        height: 8,
        ratingScope: 'general',
      }).asset;
      softDeleteVisualAsset(pid, delAsset.assetId);
      const adultAsset = upsertVisualAsset({
        projectId: pid,
        sha256: createHash('sha256').update(`${pid}-adult`).digest('hex'),
        relativePath: 'assets/images/adult.png',
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        width: 8,
        height: 8,
        ratingScope: 'adult_only',
      }).asset;

      // Spoofed disk bindings JSON claiming adultOnly: false for both soft-deleted & adult_only assets!
      fs.writeFileSync(
        path.join(dir, '.closure', 'visual-export-bindings.json'),
        JSON.stringify({
          cover: {
            assetId: delAsset.assetId,
            relativePath: 'assets/images/deleted.png',
            adultOnly: false,
            caption: '软删封面',
          },
          chapterIllustrations: [
            {
              chapterId: 'ch-1',
              asset: {
                assetId: cleanAsset.assetId,
                relativePath: 'assets/images/clean.png',
                adultOnly: false,
                caption: '合法公开插图',
              },
            },
            {
              chapterId: 'ch-1',
              asset: {
                assetId: adultAsset.assetId,
                relativePath: 'assets/images/adult.png',
                adultOnly: false,
                caption: '伪装成人插图',
              },
            },
            {
              chapterId: 'ch-1',
              asset: {
                assetId: delAsset.assetId,
                relativePath: 'assets/images/deleted.png',
                adultOnly: false,
                caption: '软删插图',
              },
            },
          ],
          characterGallery: [
            {
              cardId: 'char-1',
              name: '角色A',
              asset: {
                assetId: adultAsset.assetId,
                relativePath: 'assets/images/adult.png',
                adultOnly: false,
                caption: '成人角色立绘',
              },
            },
          ],
          atlasInserts: [
            {
              mapId: 'map-1',
              mapTitle: '地图A',
              asset: {
                assetId: delAsset.assetId,
                relativePath: 'assets/images/deleted.png',
                adultOnly: false,
                caption: '软删地图',
              },
            },
          ],
        }),
        'utf8',
      );
    }

    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
    registerManuscriptExportIpc();
    const preflightIpc = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualPreflight)!;
    const buildBundleIpc = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)!;
    const pdfIpc = ipcHandlers.get(MANUSCRIPT_EXPORT_CHANNELS.pdf)!;
    const ev = makeMainFrameEvent(9703);
    const chapters = [{ id: 'ch-1', title: '第一章', body: '公开正文段落。' }];

    // 1. visual-export:preflight with bindings omitted -> falls back to disk JSON, filtered by SQLite authority
    const preflightRes = (await preflightIpc(ev, {
      projectId: pubId,
      projectPath: pubDir,
      chapters,
      visualOptions: {
        includeCover: true,
        includeChapterIllustrations: true,
        includeCharacterGallery: true,
        includeAtlasInserts: true,
        publicOnlyRedaction: false,
      },
    })) as {
      hasCover: boolean;
      chapterIllustrationCount: number;
      characterGalleryCount: number;
      atlasInsertCount: number;
      issues: Array<{ code: string }>;
    };
    expect(preflightRes.hasCover).toBe(false);
    expect(preflightRes.chapterIllustrationCount).toBe(1);
    expect(preflightRes.characterGalleryCount).toBe(0);
    expect(preflightRes.atlasInsertCount).toBe(0);
    expect(preflightRes.issues.some((i) => i.code === 'adult_rail_asset_blocked')).toBe(true);

    // 2. visual-export:build-bundle with bindings omitted -> only clean general image embedded
    const bundleRes = (await buildBundleIpc(ev, {
      projectId: pubId,
      projectPath: pubDir,
      title: '磁盘绑定回退测试',
      format: 'pdf',
      chapters,
      visualOptions: {
        includeCover: true,
        includeChapterIllustrations: true,
        includeCharacterGallery: true,
        includeAtlasInserts: true,
        publicOnlyRedaction: false,
      },
    })) as BuildManuscriptVisualExportResult;
    expect(bundleRes.embeddedAssetCount).toBe(1);
    expect(bundleRes.html).toContain('合法公开插图');
    expect(bundleRes.html).not.toContain('伪装成人插图');
    expect(bundleRes.html).not.toContain('软删插图');
    expect(bundleRes.html).not.toContain('成人角色立绘');

    // 3. manuscript-export:pdf snapshot branch with visualBindings omitted -> disk fallback filtered
    const pdfOut = path.join(pubDir, 'exports', 'disk-bind.pdf');
    const pdfRes = (await pdfIpc(ev, {
      outputPath: pdfOut,
      snapshot: buildSnapshotFixture({ projectId: pubId, projectPath: pubDir, chapters }),
      exportScope: 'full_archive',
      visualOptions: {
        includeCover: true,
        includeChapterIllustrations: true,
        includeCharacterGallery: true,
        includeAtlasInserts: true,
        publicOnlyRedaction: false,
      },
    })) as { ok: boolean };
    expect(pdfRes.ok).toBe(true);
    const pdfHtml = testEnv.capturedHtmls[testEnv.capturedHtmls.length - 1] ?? '';
    expect(pdfHtml).toContain('合法公开插图');
    expect(pdfHtml).not.toContain('伪装成人插图');
    expect(pdfHtml).not.toContain('软删插图');
    expect(pdfHtml).not.toContain('软删封面');

    // 4. Direct resolveManuscriptVisualBundle omitting BOTH bindings AND visualPathAuthority -> auto-resolves SQLite authority
    const directRes = resolveManuscriptVisualBundle({
      projectPath: pubDir,
      chapters,
      visualOptions: {
        includeCover: true,
        includeChapterIllustrations: true,
        includeCharacterGallery: true,
        includeAtlasInserts: true,
        publicOnlyRedaction: false,
      },
    });
    expect(directRes.bundle.cover).toBeNull();
    expect(directRes.bundle.chapterIllustrations.length).toBe(1);
    expect(directRes.bundle.chapterIllustrations[0]?.asset.relativePath).toBe(
      'assets/images/clean.png',
    );
    expect(directRes.bundle.characterGallery.length).toBe(0);
    expect(directRes.bundle.atlasInserts.length).toBe(0);

    // 5. Authorized dual_track_hybrid full_archive allows adult_only disk binding while STILL blocking soft-deleted
    const hybArchive = (await buildBundleIpc(ev, {
      projectId: hybId,
      projectPath: hybDir,
      title: '双轨完整存档',
      format: 'pdf',
      exportScope: 'full_archive',
      chapters,
      visualOptions: {
        includeCover: true,
        includeChapterIllustrations: true,
        includeCharacterGallery: true,
        includeAtlasInserts: true,
      },
    })) as BuildManuscriptVisualExportResult;
    expect(hybArchive.visualBundle.cover).toBeNull();
    expect(hybArchive.visualBundle.chapterIllustrations.length).toBe(2);
    expect(hybArchive.visualBundle.characterGallery.length).toBe(1);
    expect(hybArchive.visualBundle.atlasInserts.length).toBe(0);
  });

  it('Item 3b (Reviewer P1): blocks ./, //, a/../b, in-project symlinks, and malformed disk JSON without crashing', async () => {
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'p1-norm-pub',
      'public_serialized',
    );
    fs.writeFileSync(path.join(pubDir, 'assets', 'images', 'clean.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, 'assets', 'images', 'adult.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, 'assets', 'images', 'deleted.png'), pngBytes);

    upsertVisualAsset({
      projectId: pubId,
      sha256: createHash('sha256').update('p1-adult').digest('hex'),
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'adult_only',
    });
    const delAsset = upsertVisualAsset({
      projectId: pubId,
      sha256: createHash('sha256').update('p1-del').digest('hex'),
      relativePath: 'assets/images/deleted.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(pubId, delAsset.assetId);

    // Create an in-project directory junction/symlink aliasing assets/images -> assets/alias-images
    const aliasDir = path.join(pubDir, 'assets', 'alias-images');
    let aliasCreated = false;
    try {
      fs.symlinkSync(
        path.join(pubDir, 'assets', 'images'),
        aliasDir,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      aliasCreated = true;
    } catch {
      // skip if OS lacks symlink/junction support
    }

    // Malformed disk bindings JSON with ./, //, a/../b, symlink alias, null volumes, and non-string relativePath
    fs.writeFileSync(
      path.join(pubDir, '.closure', 'visual-export-bindings.json'),
      JSON.stringify({
        cover: {
          assetId: 'project-cover',
          relativePath: './assets/images/adult.png',
          adultOnly: false,
          caption: '点斜杠成人封面',
        },
        volumes: [
          null,
          {
            volumeId: 'v1',
            volumeTitle: '卷一',
            cover: { assetId: 'bad-vol', relativePath: 12345 },
          },
          {
            volumeId: 'v2',
            volumeTitle: '卷二',
            cover: {
              assetId: 'del-vol',
              relativePath: 'assets//images/deleted.png',
              adultOnly: false,
            },
          },
        ],
        chapterIllustrations: [
          null,
          { chapterId: 'ch-1', asset: { assetId: 'bad-rel', relativePath: null } },
          {
            chapterId: 'ch-1',
            asset: {
              assetId: 'dotdot-adult',
              relativePath: 'assets/images/../images/adult.png',
              adultOnly: false,
              caption: '点点成人图',
            },
          },
          {
            chapterId: 'ch-1',
            asset: {
              assetId: 'clean-dot',
              relativePath: './assets//images/clean.png',
              adultOnly: false,
              caption: '合法规范化图',
            },
          },
          ...(aliasCreated
            ? [
                {
                  chapterId: 'ch-1',
                  asset: {
                    assetId: 'sym-adult',
                    relativePath: 'assets/alias-images/adult.png',
                    adultOnly: false,
                    caption: '软链成人图',
                  },
                },
              ]
            : []),
        ],
      }),
      'utf8',
    );

    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
    const buildBundleIpc = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)!;
    const ev = makeMainFrameEvent(9708);
    const chapters = [{ id: 'ch-1', title: '第一章', body: '正文。' }];

    // 1. IPC path (enforceAuthoritativeExportVisualBindings -> resolveManuscriptVisualBundle)
    const ipcRes = (await buildBundleIpc(ev, {
      projectId: pubId,
      projectPath: pubDir,
      title: 'P1路径规范化导出',
      format: 'pdf',
      chapters,
      visualOptions: {
        includeCover: true,
        includeVolumeCovers: true,
        includeChapterIllustrations: true,
        publicOnlyRedaction: false,
      },
    })) as BuildManuscriptVisualExportResult;
    expect(ipcRes.embeddedAssetCount).toBe(1);
    expect(ipcRes.html).toContain('合法规范化图');
    expect(ipcRes.html).not.toContain('点斜杠成人封面');
    expect(ipcRes.html).not.toContain('点点成人图');
    expect(ipcRes.html).not.toContain('软链成人图');

    // 2. Direct resolveManuscriptVisualBundle path (bypassing enforceAuthoritativeExportVisualBindings)
    const directRes = resolveManuscriptVisualBundle({
      projectPath: pubDir,
      chapters,
      visualOptions: {
        includeCover: true,
        includeVolumeCovers: true,
        includeChapterIllustrations: true,
        publicOnlyRedaction: false,
      },
    });
    expect(directRes.bundle.cover).toBeNull();
    expect(directRes.bundle.volumeCovers).toHaveLength(0);
    expect(directRes.bundle.chapterIllustrations).toHaveLength(1);
    expect(directRes.bundle.chapterIllustrations[0]?.asset.relativePath).toBe(
      'assets/images/clean.png',
    );

    if (aliasCreated) {
      fs.unlinkSync(aliasDir);
    }
  });

  it('Item 4: assetImport and upsertVisualAsset block SHA-256 cross-rail dedup/downgrade of adult_only assets while keeping same-rail dedup', async () => {
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'sha-dedup-pub',
      'public_serialized',
    );
    const { projectId: r18Id, dir: r18Dir } = createDiskProject(
      tempRoot,
      'sha-dedup-r18',
      'adult_native_r18',
    );

    const sharedAdultSha = createHash('sha256').update('secret-adult-bytes').digest('hex');
    const sharedGeneralSha = createHash('sha256').update('clean-general-bytes').digest('hex');

    // Seed an existing adult_only asset in public_serialized (e.g. legacy/switched book)
    upsertVisualAsset({
      projectId: pubId,
      sha256: sharedAdultSha,
      relativePath: 'assets/images/legacy-r18.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    });

    // Direct repository upsert with ratingScope: 'general' & same SHA-256 MUST fail closed
    // (both deduplicateBySha256: true AND deduplicateBySha256: false!)
    expect(() =>
      upsertVisualAsset({
        projectId: pubId,
        sha256: sharedAdultSha,
        relativePath: 'assets/images/laundered-clean.png',
        mimeType: 'image/png',
        byteLength: 128,
        width: 64,
        height: 64,
        ratingScope: 'general',
      }),
    ).toThrow(/VISUAL_ASSET_CROSS_RAIL_DEDUP_FORBIDDEN/);
    expect(() =>
      upsertVisualAsset({
        projectId: pubId,
        sha256: sharedAdultSha,
        relativePath: 'assets/images/laundered-nodedup.png',
        mimeType: 'image/png',
        byteLength: 128,
        width: 64,
        height: 64,
        ratingScope: 'general',
        deduplicateBySha256: false,
      }),
    ).toThrow(/VISUAL_ASSET_CROSS_RAIL_DEDUP_FORBIDDEN/);

    // Soft-deleted adult_only SHA-256 MUST ALSO be blocked from cross-rail laundering (dedup true OR false)
    const softDelAdultSha = createHash('sha256').update('soft-deleted-adult-bytes').digest('hex');
    const softDelAdult = upsertVisualAsset({
      projectId: pubId,
      sha256: softDelAdultSha,
      relativePath: 'assets/images/softdel-r18.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    }).asset;
    softDeleteVisualAsset(pubId, softDelAdult.assetId);
    for (const deduplicateBySha256 of [true, false]) {
      expect(() =>
        upsertVisualAsset({
          projectId: pubId,
          sha256: softDelAdultSha,
          relativePath: `assets/images/launder-softdel-${String(deduplicateBySha256)}.png`,
          mimeType: 'image/png',
          byteLength: 128,
          width: 64,
          height: 64,
          ratingScope: 'general',
          deduplicateBySha256,
        }),
      ).toThrow(/VISUAL_ASSET_CROSS_RAIL_DEDUP_FORBIDDEN/);
    }

    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
    const importHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetImport)!;
    const ev = makeMainFrameEvent(9704);

    // IPC assetImport on !allowBookAdult project with same SHA-256 + new path + bindUse MUST fail closed & create zero uses
    await expect(
      importHandler(ev, {
        projectId: pubId,
        projectPath: pubDir,
        sha256: sharedAdultSha,
        relativePath: 'assets/images/brand-new-cover.png',
        mimeType: 'image/png',
        byteLength: 128,
        width: 64,
        height: 64,
        ratingScope: 'general',
        bindUse: {
          target: { kind: 'project-cover', subjectId: 'book', slot: 'cover' },
        },
      }),
    ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);
    expect(listAllVisualAssetUses(pubId)).toHaveLength(0);

    // Legitimate same-rail (general -> general) dedup on public_serialized still works!
    const gen1 = (await importHandler(ev, {
      projectId: pubId,
      projectPath: pubDir,
      sha256: sharedGeneralSha,
      relativePath: 'assets/images/gen-1.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 64,
      height: 64,
      ratingScope: 'general',
    })) as { asset: { assetId: string; rail: string }; deduplicated: boolean };
    expect(gen1.deduplicated).toBe(false);
    expect(gen1.asset.rail).toBe('general');

    const gen2 = (await importHandler(ev, {
      projectId: pubId,
      projectPath: pubDir,
      sha256: sharedGeneralSha,
      relativePath: 'assets/images/gen-2.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 64,
      height: 64,
      ratingScope: 'general',
    })) as { asset: { assetId: string; rail: string }; deduplicated: boolean };
    expect(gen2.deduplicated).toBe(true);
    expect(gen2.asset.assetId).toBe(gen1.asset.assetId);

    // Legitimate same-rail (adult_only -> adult_only) dedup on adult_native_r18 still works and never downgrades!
    const r18First = (await importHandler(ev, {
      projectId: r18Id,
      projectPath: r18Dir,
      sha256: sharedAdultSha,
      relativePath: 'assets/images/r18-1.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    })) as { asset: { assetId: string; rail: string }; deduplicated: boolean };
    expect(r18First.deduplicated).toBe(false);
    expect(r18First.asset.rail).toBe('adult_only');

    const r18Dup = (await importHandler(ev, {
      projectId: r18Id,
      projectPath: r18Dir,
      sha256: sharedAdultSha,
      relativePath: 'assets/images/r18-2.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 64,
      height: 64,
      ratingScope: 'general',
    })) as { asset: { assetId: string; rail: string }; deduplicated: boolean };
    expect(r18Dup.deduplicated).toBe(true);
    expect(r18Dup.asset.assetId).toBe(r18First.asset.assetId);
    expect(r18Dup.asset.rail).toBe('adult_only');
  });

  it('Item 5: DerivedIndexBus resolves effectiveModelSig before L1 reuse query so default batches hit derived_index_chunks', async () => {
    const { projectId, dir: projDir } = createDiskProject(tempRoot, 'bus-l1', 'public_serialized');
    const chPath = path.join(projDir, 'chapters', 'ch-001.md');
    fs.writeFileSync(
      chPath,
      '第一段：江湖夜雨。\n\n第二段：十年孤灯。\n\n第三段：剑鸣山谷。',
      'utf8',
    );

    testEnv.mockProdModelSig = 'prod-bge-m3:4:v1';
    const embeddedTextsLog: string[][] = [];
    const cache = new SharedEmbeddingCache({ maxMemoryEntries: 64 });

    const bus = new DerivedIndexBus({
      batchWindowMs: 5,
      embeddingCache: cache,
      embedTexts: async ({ texts, modelSig }) => {
        expect(modelSig).toBe('prod-bge-m3:4:v1');
        embeddedTextsLog.push([...texts]);
        return texts.map((t) => [t.length, 1, 0.5, 0.25]);
      },
    });

    try {
      // Run 1 (default modelSig omitted): computes all 3 chunks under resolved prod modelSig
      bus.publish({ projectDir: projDir, projectId, scope: 'all', revision: 1 });
      const snap1 = await bus.waitForIdle(projDir, { includeGraph: true });
      expect(snap1).not.toBeNull();
      expect(snap1!.modelSig).toBe('prod-bge-m3:4:v1');
      expect(snap1!.computedChunkVectors).toBe(3);
      expect(snap1!.reusedChunkVectors).toBe(0);
      expect(embeddedTextsLog).toHaveLength(1);
      expect(embeddedTextsLog[0]).toHaveLength(3);

      // Wipe BOTH L2 SharedEmbeddingCache RAM & SQLite `embedding_cache` so ONLY L1 `derived_index_chunks` can satisfy reuse!
      cache.clear();
      const projDb = openProjectSqliteDatabase(projDir);
      projDb.prepare('DELETE FROM embedding_cache').run();

      // Modify only paragraph 2; paragraphs 1 & 3 MUST hit L1 derived_index_chunks!
      fs.writeFileSync(
        chPath,
        '第一段：江湖夜雨。\n\n第二段：春风得意马蹄疾。\n\n第三段：剑鸣山谷。',
        'utf8',
      );
      bus.publish({ projectDir: projDir, projectId, scope: 'all', revision: 2 });
      const snap2 = await bus.waitForIdle(projDir, { includeGraph: true });
      expect(snap2).not.toBeNull();
      expect(snap2!.modelSig).toBe('prod-bge-m3:4:v1');
      expect(snap2!.reusedChunkVectors).toBe(2);
      expect(snap2!.computedChunkVectors).toBe(1);
      expect(embeddedTextsLog).toHaveLength(2);
      expect(embeddedTextsLog[1]).toHaveLength(1);

      // Wipe L2 again and re-publish unchanged file: 100% L1 hit, 0 embedTexts calls, modelSig preserved!
      cache.clear();
      projDb.prepare('DELETE FROM embedding_cache').run();
      bus.publish({ projectDir: projDir, projectId, scope: 'all', revision: 3 });
      const snap3 = await bus.waitForIdle(projDir, { includeGraph: true });
      expect(snap3).not.toBeNull();
      expect(snap3!.modelSig).toBe('prod-bge-m3:4:v1');
      expect(snap3!.reusedChunkVectors).toBe(3);
      expect(snap3!.computedChunkVectors).toBe(0);
      expect(embeddedTextsLog).toHaveLength(2);
    } finally {
      await bus.dispose();
    }
  });
});
