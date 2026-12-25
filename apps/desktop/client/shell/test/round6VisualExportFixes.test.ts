/**
 * Round 6 Regression Test Suite — Visual Export Dual-Track, Inline Image Authority,
 * Asset Import Path/Anti-Launder/Anti-Resurrect, PDF Snapshot Dual-Track, and Poster Output Guard.
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  testEnv.initialHomeDir = fsMod.mkdtempSync(pathMod.join(actual.tmpdir(), 'closure-r6-home-'));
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
      return path.join(testEnv.userDataDir || os.tmpdir(), `closure-r6-${name}`);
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
          printToPDF: vi.fn(async () => Buffer.from('%PDF-1.7-r6-mock')),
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

vi.mock('../main/core/nativeProjectAuthority', () => ({
  authorizedNativeProject: vi.fn((_event: IpcMainInvokeEvent, projectPath: string) => projectPath),
}));

import { closeAllDbs } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import {
  getVisualAsset,
  restoreVisualAsset,
  softDeleteVisualAsset,
  upsertVisualAsset,
} from '../main/db/visualRegistryRepository';
import {
  isPublicSafeManuscriptExport,
  validateAndAuthorizeInlineMarkdownImage,
} from '../main/fs/manuscriptExportSanitizer';
import {
  buildManuscriptVisualExport,
  buildPrintableHtmlWithVisuals,
  resolveManuscriptVisualBundle,
  type BuildManuscriptVisualExportResult,
} from '../main/fs/manuscriptExportVisuals';
import { loadProjectVisualPathAuthorityMap } from '../main/imageStudio/visualDiskScanAuthority';
import { encodeRawPixelsToPng } from '../main/imageStudio/visualPixelCodec';
import { registerManuscriptExportIpc } from '../main/ipc/manuscriptExportIpc';
import { allowPath, initProjectsRoot } from '../main/core/pathGuard';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

function makeMainFrameEvent(senderId = 9601): IpcMainInvokeEvent {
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
  projectIdOverride?: string,
): { projectId: string; dir: string } {
  const dir = path.join(root, 'Closure', `proj-${tag}`);
  fs.mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  allowPath(dir);
  const rec = ensureProject({
    ...(projectIdOverride ? { projectId: projectIdOverride } : {}),
    name: `R6作品-${tag}`,
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  });
  fs.writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  id: work-${rec.projectId}\n  project_id: "${rec.projectId}"\n  name: "R6作品-${tag}"\n  type: novel\n`,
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
  chapters: Array<{
    id: string;
    title: string;
    body: string;
    chapterKind?: string;
    distributionMode?: string;
  }>;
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
  const parsed = manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000099',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath: params.projectPath,
    realProjectPath: params.projectPath,
    work,
    project: { name: 'R6快照测试书', type: 'novel', version: 1 },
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
  return parsed;
}

describe('Round 6 Visual Export & Security Fixes', () => {
  let tempRoot = '';
  let disposeVisual: (() => void) | null = null;
  const pngBytes = encodeRawPixelsToPng(Buffer.alloc(8 * 8 * 3, 180), 8, 8, 2);

  beforeEach(() => {
    ipcHandlers.clear();
    testEnv.capturedHtmls = [];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-r6-vis-'));
    testEnv.homeDir = path.join(tempRoot, 'home');
    testEnv.userDataDir = path.join(tempRoot, 'userData');
    fs.mkdirSync(testEnv.homeDir, { recursive: true });
    fs.mkdirSync(testEnv.userDataDir, { recursive: true });
    initProjectsRoot(tempRoot);
  });

  afterEach(() => {
    disposeVisual?.();
    disposeVisual = null;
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

  it('Item 1: resolveInlineMarkdownImage blocks .git/.closure/.orison, symlinks, soft-deleted, and unauthorized adult_only inline images', async () => {
    const { projectId, dir: pubDir } = createDiskProject(
      tempRoot,
      'inline-pub',
      'public_serialized',
    );
    fs.mkdirSync(path.join(pubDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(pubDir, '.closure'), { recursive: true });
    fs.writeFileSync(path.join(pubDir, '.git', 'leak.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, '.closure', 'secret.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, 'assets', 'images', 'ok.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, 'assets', 'images', 'deleted.png'), pngBytes);
    fs.writeFileSync(path.join(pubDir, 'assets', 'images', 'adult.png'), pngBytes);

    const outsidePng = path.join(tempRoot, 'outside-secret.png');
    fs.writeFileSync(outsidePng, pngBytes);
    const symlinkPath = path.join(pubDir, 'assets', 'images', 'sym-leak.png');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsidePng, symlinkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Skip symlink creation if OS lacks symlink privilege
    }

    const delAsset = upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update('inline-del').digest('hex'),
      relativePath: 'assets/images/deleted.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(projectId, delAsset.assetId);

    upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update('inline-adult').digest('hex'),
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'adult_only',
    });

    const bodyLines = [
      '正文开始。',
      '![合法插图](assets/images/ok.png)',
      '![Git泄漏](.git/leak.png)',
      '![内部目录](.closure/secret.png)',
      '![已软删](assets/images/deleted.png)',
      '![成人插图](assets/images/adult.png)',
      ...(symlinkCreated ? ['![软链逃逸](assets/images/sym-leak.png)'] : []),
    ];

    const res = await buildManuscriptVisualExport({
      projectPath: pubDir,
      projectId,
      title: '内联图权威校验测试',
      format: 'pdf',
      chapters: [{ id: 'ch-1', title: '第一章', body: bodyLines.join('\n\n') }],
      bindings: {},
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        publicOnlyRedaction: true,
      },
    });

    expect(res.embeddedAssetCount).toBe(1);
    expect(res.html).toContain('合法插图');
    expect(res.html).not.toContain('Git泄漏');
    expect(res.html).not.toContain('内部目录');
    expect(res.html).not.toContain('已软删');
    expect(res.html).not.toContain('成人插图');
    if (symlinkCreated) {
      expect(res.html).not.toContain('软链逃逸');
    }
    expect(res.preflight.redactedHiddenCount).toBeGreaterThanOrEqual(2);
    expect(res.preflight.issues.some((i) => i.code === 'adult_rail_asset_blocked')).toBe(true);
  });

  it('Item 2: dual_track_hybrid defaults Fail-Closed public_only, allows explicit full_archive via IPC, and disk public_serialized overrides spoofed explicit profile', async () => {
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'pub-disk',
      'public_serialized',
    );
    const { projectId: hybId, dir: hybDir } = createDiskProject(
      tempRoot,
      'hyb-disk',
      'dual_track_hybrid',
    );

    // Disk `public_serialized` MUST override caller-spoofed `bookDistributionProfile: 'adult_native_r18'`
    expect(
      isPublicSafeManuscriptExport({
        projectPath: pubDir,
        bookDistributionProfile: 'adult_native_r18',
        exportScope: 'full_archive',
        publicOnlyRedaction: false,
      }),
    ).toBe(true);

    // Disk `dual_track_hybrid` defaults Fail-Closed when exportScope is omitted (even if publicOnlyRedaction=false)
    expect(
      isPublicSafeManuscriptExport({
        projectPath: hybDir,
        publicOnlyRedaction: false,
      }),
    ).toBe(true);
    expect(
      isPublicSafeManuscriptExport({
        projectPath: hybDir,
        exportScope: 'full_archive',
      }),
    ).toBe(false);

    fs.writeFileSync(path.join(hybDir, 'assets', 'images', 'r18-cg.png'), pngBytes);
    const hybAdultAsset = upsertVisualAsset({
      projectId: hybId,
      sha256: createHash('sha256').update('hyb-r18').digest('hex'),
      relativePath: 'assets/images/r18-cg.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'adult_only',
    }).asset;

    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
    const buildBundle = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)!;
    const ev = makeMainFrameEvent(9602);

    const chapters = [
      {
        id: 'ch-1',
        title: '第一章',
        body: '公开正文\n\n<!-- ADULT_ONLY -->\n间章成人段\n<!-- /ADULT_ONLY -->\n\n<!-- AUTHOR_ONLY -->\n作者机密\n<!-- /AUTHOR_ONLY -->\n\n![R18内联图](assets/images/r18-cg.png)',
      },
      {
        id: 'ch-12-5',
        title: '第12.5章 间章',
        chapterKind: 'interlude_bonus',
        distributionMode: 'internal_unlocked',
        body: '间章专属内容',
      },
    ];

    // 1. dual_track_hybrid WITHOUT exportScope -> Fail-Closed public_only
    const hybDefault = (await buildBundle(ev, {
      projectId: hybId,
      projectPath: hybDir,
      title: '双轨书',
      format: 'pdf',
      chapters,
      bindings: {
        chapterIllustrations: [
          {
            chapterId: 'ch-1',
            asset: { assetId: hybAdultAsset.assetId, relativePath: 'assets/images/r18-cg.png' },
          },
        ],
      },
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        publicOnlyRedaction: false,
      },
    })) as BuildManuscriptVisualExportResult;
    expect(hybDefault.html).toContain('公开正文');
    expect(hybDefault.html).not.toContain('间章成人段');
    expect(hybDefault.html).not.toContain('间章专属内容');
    expect(hybDefault.embeddedAssetCount).toBe(0);

    // 2. dual_track_hybrid WITH explicit exportScope: 'full_archive' -> preserves interlude & adult_only assets!
    const hybArchive = (await buildBundle(ev, {
      projectId: hybId,
      projectPath: hybDir,
      title: '双轨书',
      format: 'pdf',
      exportScope: 'full_archive',
      chapters,
      bindings: {
        chapterIllustrations: [
          {
            chapterId: 'ch-1',
            asset: { assetId: hybAdultAsset.assetId, relativePath: 'assets/images/r18-cg.png' },
          },
        ],
      },
      visualOptions: { includeCover: false, includeChapterIllustrations: true },
    })) as BuildManuscriptVisualExportResult;
    expect(hybArchive.html).toContain('公开正文');
    expect(hybArchive.html).toContain('间章成人段');
    expect(hybArchive.html).toContain('间章专属内容');
    expect(hybArchive.html).not.toContain('作者机密');
    expect(hybArchive.embeddedAssetCount).toBe(2);

    // 3. public_serialized WITH spoofed exportScope: 'full_archive' & bookDistributionProfile: 'adult_native_r18' -> still Fail-Closed!
    const pubSpoof = (await buildBundle(ev, {
      projectId: pubId,
      projectPath: pubDir,
      title: '全龄书',
      format: 'pdf',
      exportScope: 'full_archive',
      bookDistributionProfile: 'adult_native_r18',
      chapters,
      bindings: {},
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        publicOnlyRedaction: false,
      },
    })) as BuildManuscriptVisualExportResult;
    expect(pubSpoof.html).toContain('公开正文');
    expect(pubSpoof.html).not.toContain('间章成人段');
    expect(pubSpoof.html).not.toContain('间章专属内容');
  });

  it('Item 3: visual-studio:asset-import enforces relativePath guard, dual-track adult_only guard, and prevents rail laundering & soft-delete resurrection', async () => {
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'import-pub',
      'public_serialized',
    );
    const { projectId: r18Id, dir: r18Dir } = createDiskProject(
      tempRoot,
      'import-r18',
      'adult_native_r18',
    );

    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
    const importHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetImport)!;
    const ev = makeMainFrameEvent(9603);

    const basePayload = {
      projectId: pubId,
      projectPath: pubDir,
      sha256: '1'.repeat(64),
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
    };

    // (a) Invalid relativePaths rejected
    for (const badRel of [
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      '../escape.png',
      '.git/config',
      '.closure/db.png',
      '.orison/old.png',
    ]) {
      await expect(importHandler(ev, { ...basePayload, relativePath: badRel })).rejects.toThrow(
        /VISUAL_ASSET_(?:INVALID|FORBIDDEN)_PATH/,
      );
    }

    // (b) public_serialized forbids writing ratingScope: 'adult_only'
    await expect(
      importHandler(ev, {
        ...basePayload,
        relativePath: 'assets/images/r18.png',
        ratingScope: 'adult_only',
      }),
    ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);

    // (c) R18 project allows adult_only import, and re-import with ratingScope: 'general' CANNOT launder rail to 'general'
    const importedAdult = (await importHandler(ev, {
      projectId: r18Id,
      projectPath: r18Dir,
      sha256: '2'.repeat(64),
      relativePath: 'assets/images/adult-keep.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    })) as { asset: { assetId: string; rail: string } };
    expect(importedAdult.asset.rail).toBe('adult_only');

    // Direct repository upsert with same assetId & ratingScope: 'general' MUST preserve 'adult_only'
    const launderAttempt = upsertVisualAsset({
      assetId: importedAdult.asset.assetId,
      projectId: r18Id,
      sha256: '2'.repeat(64),
      relativePath: 'assets/images/adult-keep.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'general',
      deduplicateBySha256: false,
    });
    expect(launderAttempt.asset.rail).toBe('adult_only');

    // (d) Soft-deleted asset CANNOT be resurrected via upsertVisualAsset OR visual-studio:asset-import
    softDeleteVisualAsset(r18Id, importedAdult.asset.assetId);
    const resurrectDirect = upsertVisualAsset({
      assetId: importedAdult.asset.assetId,
      projectId: r18Id,
      sha256: '2'.repeat(64),
      relativePath: 'assets/images/adult-keep.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      deletedAt: null,
      deduplicateBySha256: false,
    });
    expect(resurrectDirect.asset.deletedAt).not.toBeNull();

    await expect(
      importHandler(ev, {
        assetId: importedAdult.asset.assetId,
        projectId: r18Id,
        projectPath: r18Dir,
        sha256: '2'.repeat(64),
        relativePath: 'assets/images/adult-keep.png',
        mimeType: 'image/png',
        byteLength: 100,
        width: 64,
        height: 64,
        deduplicateBySha256: false,
      }),
    ).rejects.toThrow(/VISUAL_ASSET_SOFT_DELETED_RESURRECT_FORBIDDEN/);

    // Explicit trash restore path remains 100% functional
    expect(restoreVisualAsset(r18Id, importedAdult.asset.assetId)).toBe(true);
    expect(getVisualAsset(r18Id, importedAdult.asset.assetId)?.deletedAt).toBeNull();
  });

  it('Item 4: manuscript-export:pdf snapshot branch enforces main-process dual-track, bindings authority, and inline image authority', async () => {
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'pdf-pub',
      'public_serialized',
    );
    const { projectId: hybId, dir: hybDir } = createDiskProject(
      tempRoot,
      'pdf-hyb',
      'dual_track_hybrid',
    );

    for (const [pid, dir] of [
      [pubId, pubDir],
      [hybId, hybDir],
    ] as const) {
      fs.writeFileSync(path.join(dir, 'assets', 'images', 'ok.png'), pngBytes);
      fs.writeFileSync(path.join(dir, 'assets', 'images', 'adult.png'), pngBytes);
      fs.writeFileSync(path.join(dir, 'assets', 'images', 'del.png'), pngBytes);
      upsertVisualAsset({
        projectId: pid,
        sha256: createHash('sha256').update(`${pid}-adult`).digest('hex'),
        relativePath: 'assets/images/adult.png',
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        width: 8,
        height: 8,
        ratingScope: 'adult_only',
      });
      const del = upsertVisualAsset({
        projectId: pid,
        sha256: createHash('sha256').update(`${pid}-del`).digest('hex'),
        relativePath: 'assets/images/del.png',
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        width: 8,
        height: 8,
        ratingScope: 'general',
      }).asset;
      softDeleteVisualAsset(pid, del.assetId);
    }

    registerManuscriptExportIpc();
    const pdfHandler = ipcHandlers.get(MANUSCRIPT_EXPORT_CHANNELS.pdf)!;
    const ev = makeMainFrameEvent(9604);

    const chapters = [
      {
        id: 'ch-1',
        title: '第一章',
        body: '公开段落\n\n<!-- ADULT_ONLY -->\n成人密文\n<!-- /ADULT_ONLY -->\n\n<!-- AUTHOR_ONLY -->\n作者机密\n<!-- /AUTHOR_ONLY -->\n\n![合法内联](assets/images/ok.png)\n\n![成人内联](assets/images/adult.png)\n\n![软删内联](assets/images/del.png)',
      },
      {
        id: 'ch-2',
        title: '隐藏章',
        body: '---\ndistribution_mode: internal_unlocked\n---\n隐藏章正文',
      },
    ];

    // 1. public_serialized snapshot branch with spoofed exportScope='full_archive' & publicOnlyRedaction=false
    const pubOut = path.join(pubDir, 'exports', 'pub.pdf');
    const pubRes = (await pdfHandler(ev, {
      outputPath: pubOut,
      snapshot: buildSnapshotFixture({ projectId: pubId, projectPath: pubDir, chapters }),
      exportScope: 'full_archive',
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        publicOnlyRedaction: false,
      },
    })) as { ok: boolean };
    expect(pubRes.ok).toBe(true);
    const pubHtml = testEnv.capturedHtmls[testEnv.capturedHtmls.length - 1] ?? '';
    expect(pubHtml).toContain('公开段落');
    expect(pubHtml).toContain('合法内联');
    expect(pubHtml).not.toContain('成人密文');
    expect(pubHtml).not.toContain('作者机密');
    expect(pubHtml).not.toContain('隐藏章正文');
    expect(pubHtml).not.toContain('成人内联');
    expect(pubHtml).not.toContain('软删内联');

    // 2. dual_track_hybrid snapshot branch WITH explicit exportScope='full_archive'
    const hybOut = path.join(hybDir, 'exports', 'hyb-full.pdf');
    const hybRes = (await pdfHandler(ev, {
      outputPath: hybOut,
      snapshot: buildSnapshotFixture({ projectId: hybId, projectPath: hybDir, chapters }),
      exportScope: 'full_archive',
      visualOptions: { includeCover: false, includeChapterIllustrations: true },
    })) as { ok: boolean };
    expect(hybRes.ok).toBe(true);
    const hybHtml = testEnv.capturedHtmls[testEnv.capturedHtmls.length - 1] ?? '';
    expect(hybHtml).toContain('公开段落');
    expect(hybHtml).toContain('成人密文');
    expect(hybHtml).toContain('隐藏章正文');
    expect(hybHtml).toContain('成人内联');
    expect(hybHtml).not.toContain('作者机密');
    expect(hybHtml).not.toContain('软删内联');
  });

  it('Item 5: visual-publish:export-poster enforces extension matching spec.format and blocks protected dirs & files', async () => {
    const { projectId, dir: projectDir } = createDiskProject(
      tempRoot,
      'poster-guard',
      'public_serialized',
    );
    disposeVisual = registerVisualDirectorIpc({
      profileDir: testEnv.userDataDir,
      renderPosterImage: async ({ spec }) => ({
        bytes: pngBytes,
        width: 8,
        height: 8,
        mimeType: spec.format === 'jpeg' ? 'image/jpeg' : 'image/png',
      }),
    });
    const exportPoster = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishExportPoster)!;
    const ev = makeMainFrameEvent(9605);

    const makeSpec = (format: 'png' | 'jpeg') => ({
      posterKind: 'character_dossier_sheet' as const,
      format,
      width: 800,
      height: 600,
      includeAvatars: false,
      publicOnlyRedaction: true,
      metadataPolicy: 'wipe_all_for_public_release' as const,
    });

    // Extension mismatch rejected
    await expect(
      exportPoster(ev, {
        projectId,
        projectPath: projectDir,
        outputPath: path.join(projectDir, 'exports', 'wrong.jpg'),
        spec: makeSpec('png'),
      }),
    ).rejects.toThrow(/扩展名/);

    await expect(
      exportPoster(ev, {
        projectId,
        projectPath: projectDir,
        outputPath: path.join(projectDir, 'exports', 'wrong.png'),
        spec: makeSpec('jpeg'),
      }),
    ).rejects.toThrow(/扩展名/);

    // Protected directories & core files rejected
    for (const badOut of [
      path.join(projectDir, '.git', 'poster.png'),
      path.join(projectDir, '.closure', 'poster.png'),
      path.join(projectDir, '.orison', 'poster.png'),
      path.join(projectDir, 'settings', 'poster.png'),
      path.join(projectDir, 'project.yaml'),
    ]) {
      await expect(
        exportPoster(ev, {
          projectId,
          projectPath: projectDir,
          outputPath: badOut,
          spec: makeSpec('png'),
        }),
      ).rejects.toThrow();
    }

    // Valid custom PNG & JPEG paths succeed
    const okPngOut = path.join(projectDir, 'exports', 'ok-poster.png');
    const okPngRes = (await exportPoster(ev, {
      projectId,
      projectPath: projectDir,
      outputPath: okPngOut,
      spec: makeSpec('png'),
    })) as { ok: boolean; outputPath: string; relativePath?: string };
    expect(okPngRes.ok).toBe(true);
    expect(fs.existsSync(okPngOut)).toBe(true);
    expect(okPngRes.relativePath).toBe('exports/ok-poster.png');

    const okJpgOut = path.join(projectDir, 'exports', 'ok-poster.jpeg');
    const okJpgRes = (await exportPoster(ev, {
      projectId,
      projectPath: projectDir,
      outputPath: okJpgOut,
      spec: makeSpec('jpeg'),
    })) as { ok: boolean; outputPath: string };
    expect(okJpgRes.ok).toBe(true);
    expect(fs.existsSync(okJpgOut)).toBe(true);
  });

  it('Review P1-1: asset-import & loadProjectVisualPathAuthorityMap block Windows case-variant laundering and soft-delete resurrection', async () => {
    const { projectId: r18Id, dir: r18Dir } = createDiskProject(
      tempRoot,
      'case-r18',
      'adult_native_r18',
    );
    const { projectId: pubId, dir: pubDir } = createDiskProject(
      tempRoot,
      'case-pub',
      'public_serialized',
    );

    // Seed adult_only & soft-deleted assets with lowercase paths
    upsertVisualAsset({
      projectId: r18Id,
      sha256: '3'.repeat(64),
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    });
    const softDel = upsertVisualAsset({
      projectId: r18Id,
      sha256: '4'.repeat(64),
      relativePath: 'assets/images/softdel.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(r18Id, softDel.assetId);

    // Seed legacy adult_only row in a public_serialized project
    upsertVisualAsset({
      projectId: pubId,
      sha256: '5'.repeat(64),
      relativePath: 'assets/images/legacy-secret.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    });

    disposeVisual = registerVisualDirectorIpc({ profileDir: testEnv.userDataDir });
    const importHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetImport)!;
    const ev = makeMainFrameEvent(9606);

    // 1. Omitting assetId + uppercase variant `Adult.PNG` + different sha256 MUST inherit `adult_only` (never launder to `general`)
    const reimported = (await importHandler(ev, {
      projectId: r18Id,
      projectPath: r18Dir,
      sha256: '6'.repeat(64),
      relativePath: 'assets/images/Adult.PNG',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'general',
      deduplicateBySha256: false,
    })) as { asset: { rail: string } };
    expect(reimported.asset.rail).toBe('adult_only');

    // 2. Omitting assetId + uppercase variant `SoftDel.PNG` MUST be blocked from resurrecting soft-deleted asset
    await expect(
      importHandler(ev, {
        projectId: r18Id,
        projectPath: r18Dir,
        sha256: '7'.repeat(64),
        relativePath: 'assets/images/SoftDel.PNG',
        mimeType: 'image/png',
        byteLength: 100,
        width: 64,
        height: 64,
        deduplicateBySha256: false,
      }),
    ).rejects.toThrow(/VISUAL_ASSET_SOFT_DELETED_RESURRECT_FORBIDDEN/);

    // 3. Uppercase variant of legacy `adult_only` path in `public_serialized` MUST be blocked even when payload says `general`
    await expect(
      importHandler(ev, {
        projectId: pubId,
        projectPath: pubDir,
        sha256: '8'.repeat(64),
        relativePath: 'assets/images/LEGACY-SECRET.png',
        mimeType: 'image/png',
        byteLength: 100,
        width: 64,
        height: 64,
        ratingScope: 'general',
        deduplicateBySha256: false,
      }),
    ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);

    // 4. Multi-row Fail-Closed merge in loadProjectVisualPathAuthorityMap: soft-deleted + adult_only row beats live general case-variant
    const dupDel = upsertVisualAsset({
      projectId: r18Id,
      sha256: '9'.repeat(64),
      relativePath: 'assets/images/dup.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
      deduplicateBySha256: false,
    }).asset;
    softDeleteVisualAsset(r18Id, dupDel.assetId);
    upsertVisualAsset({
      projectId: r18Id,
      sha256: 'a'.repeat(64),
      relativePath: 'assets/images/Dup.PNG',
      mimeType: 'image/png',
      byteLength: 100,
      width: 64,
      height: 64,
      ratingScope: 'general',
      deduplicateBySha256: false,
    });
    const merged = loadProjectVisualPathAuthorityMap(r18Id).byRelPath.get('assets/images/dup.png');
    expect(merged?.rail).toBe('adult_only');
    expect(merged?.deletedAt).not.toBeNull();
  });

  it('Review P1-2: inline Markdown images Fail-Closed when projectId, inlineAuthority, or allowAdult is omitted', async () => {
    const { projectId, dir: r18Dir } = createDiskProject(
      tempRoot,
      'inline-failclosed',
      'adult_native_r18',
    );
    fs.writeFileSync(path.join(r18Dir, 'assets', 'images', 'ok.png'), pngBytes);
    fs.writeFileSync(path.join(r18Dir, 'assets', 'images', 'adult.png'), pngBytes);
    fs.writeFileSync(path.join(r18Dir, 'assets', 'images', 'deleted.png'), pngBytes);

    upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update('p12-adult').digest('hex'),
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'adult_only',
    });
    const delAsset = upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update('p12-del').digest('hex'),
      relativePath: 'assets/images/deleted.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(projectId, delAsset.assetId);

    // 1. validateAndAuthorizeInlineMarkdownImage with allowAdult omitted (undefined) & publicOnlyRedaction=false MUST Fail-Closed
    const byRelPath = loadProjectVisualPathAuthorityMap(projectId).byRelPath;
    const directCheck = validateAndAuthorizeInlineMarkdownImage({
      projectPath: r18Dir,
      src: 'assets/images/adult.png',
      options: { publicOnlyRedaction: false },
      authority: { byRelPath },
    });
    expect(directCheck.ok).toBe(false);
    if (!directCheck.ok) {
      expect(directCheck.reason).toBe('adult_blocked');
    }

    const chapters = [
      {
        id: 'ch-1',
        title: '第一章',
        body: '正文\n\n![正常图](assets/images/ok.png)\n\n![成人图](assets/images/adult.png)\n\n![软删图](assets/images/deleted.png)',
      },
    ];

    // 2. buildManuscriptVisualExport OMITTING `projectId` still looks up SQLite authority via `projectPath` and blocks soft-deleted (and adult in public_only)
    const noPidPublic = await buildManuscriptVisualExport({
      projectPath: r18Dir,
      title: '省略projectId公开导出',
      format: 'pdf',
      exportScope: 'public_only',
      chapters,
      bindings: {},
      visualOptions: { includeCover: false, includeChapterIllustrations: true },
    });
    expect(noPidPublic.embeddedAssetCount).toBe(1);
    expect(noPidPublic.html).toContain('正常图');
    expect(noPidPublic.html).not.toContain('成人图');
    expect(noPidPublic.html).not.toContain('软删图');

    // 3. Direct buildPrintableHtmlWithVisuals with `resolved.inlineAuthority` stripped & `publicOnlyRedaction: false` MUST auto-lookup byRelPath & default allowAdult=false
    const baseResolved = resolveManuscriptVisualBundle({
      projectPath: r18Dir,
      exportScope: 'full_archive',
      chapters,
      bindings: {},
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        publicOnlyRedaction: false,
      },
    });
    const strippedResolved = {
      bundle: baseResolved.bundle,
      preflight: baseResolved.preflight,
      mediaByAssetId: baseResolved.mediaByAssetId,
      volumeChapterStarts: baseResolved.volumeChapterStarts,
    };
    const directHtml = buildPrintableHtmlWithVisuals({
      projectPath: r18Dir,
      title: '省略inlineAuthority直调',
      chapters,
      resolved: strippedResolved,
      exportScope: 'full_archive',
    });
    expect(directHtml.embeddedAssetCount).toBe(1);
    expect(directHtml.html).toContain('正常图');
    expect(directHtml.html).not.toContain('成人图');
    expect(directHtml.html).not.toContain('软删图');
  });
});
