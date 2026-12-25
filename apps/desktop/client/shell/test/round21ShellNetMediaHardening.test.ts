import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  WriteStream,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Material } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const nodeOs = require('node:os') as typeof import('node:os');
  const nodePath = require('node:path') as typeof import('node:path');
  return fs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), `closure-r21-home-${process.pid}-`));
});
const mockSessionFetch = vi.hoisted(() => vi.fn());

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const scoped = { ...actual, homedir: () => TEST_HOME };
  return { ...scoped, default: scoped };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? path.join(TEST_HOME, 'userData') : TEST_HOME),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  session: {
    defaultSession: { setProxy: vi.fn().mockResolvedValue(undefined) },
    fromPartition: () => ({
      fetch: mockSessionFetch,
      webRequest: {
        onBeforeRequest: vi.fn(),
        onBeforeSendHeaders: vi.fn(),
        onHeadersReceived: vi.fn(),
      },
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      on: vi.fn(),
    }),
  },
  net: { request: vi.fn(), fetch: vi.fn() },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  shell: { openExternal: vi.fn(), trashItem: vi.fn() },
}));

vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { closeDb, getDb } from '../main/db/index';
import * as projectRepositoryMod from '../main/db/projectRepository';
import { ensureProject, getProject } from '../main/db/projectRepository';
import * as materialIndexerMod from '../main/db/materialIndexer';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import { softDeleteVisualAsset, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { withProjectLock } from '../main/fs/projectWriteLock';
import {
  allowPath,
  allowReadableStaticRoot,
  revokePath,
  revokeReadableStaticRoot,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { createAnalyzeImageHandler } from '../main/ipc/toolHandlers/analyzeImageHandlers';
import type { ToolHandler, ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { createSsrfGuardedFetch } from '../main/net/ssrfPinnedTransport';
import { registerMediaToolHandlers } from '../main/research/media/mediaToolHandlers';
import { createTranscriptRevision } from '../main/research/media/transcriptEvidence';
import {
  acquireSourceToMaterials,
  setInquirySearchAcquireAdapterForTests,
  webFetchCleanForInquiry,
} from '../main/runtime/deepInquiry/searchAcquireTools';
import {
  downloadVerifiedArtifactToBuffer,
  downloadVerifiedArtifactToFile,
} from '../main/tools/verifiedArtifactDownloader';
import { rmBestEffort } from './rmBestEffort';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makePng(tag: string): Buffer {
  return Buffer.concat([PNG_MAGIC, Buffer.from(tag, 'utf8')]);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeMediaMaterial(overrides: Partial<Material> = {}): Material {
  const matId = overrides.materialId ?? 'mat-r21-adult-01';
  const transcriptRevisionId = 'sha256:' + '1'.repeat(64);
  return {
    materialId: matId,
    scope: 'project',
    projectId: '21001',
    kind: 'media',
    name: 'restricted-video.mp4',
    format: 'mp4',
    ratingScope: 'adult_only',
    provenance: {
      medium: 'video',
      tier: 'unspecified',
      sourcePath: 'materials/restricted-video.mp4',
      via: 'local-video',
      extractor: 'ffmpeg',
      ingestedAt: '2026-11-27T00:00:00.000Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
      transcriptEvidence: {
        transcriptRevisionId,
        sourceByteHash: 'sha256:' + '2'.repeat(64),
        transcriptHash: 'sha256:' + '3'.repeat(64),
        rawArtifact: `.derived/.media/${matId}/sub.json`,
        mappingArtifact: `.derived/.media/${matId}/sub.map.json`,
      },
    },
    chapters: [],
    chunkSpans: [],
    contentHash: 'sha256:' + 'a'.repeat(64),
    status: 'ready',
    ...overrides,
  };
}

describe('Round 21 — Shell dual-track media/image & network stream hardening', () => {
  const tempRoots: string[] = [];
  const allowedWritable: string[] = [];
  const allowedReadonly: string[] = [];

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(path.join(TEST_HOME, prefix));
    tempRoots.push(dir);
    return dir;
  }

  function allowWritable(dir: string): void {
    allowPath(dir);
    allowedWritable.push(dir);
  }

  function allowReadonly(dir: string): void {
    allowReadableStaticRoot(dir);
    allowedReadonly.push(dir);
  }

  beforeAll(() => {
    mkdirSync(path.join(TEST_HOME, 'userData'), { recursive: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    setInquirySearchAcquireAdapterForTests(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setInquirySearchAcquireAdapterForTests(null);
    while (allowedWritable.length > 0) revokePath(allowedWritable.pop()!);
    while (allowedReadonly.length > 0) revokeReadableStaticRoot(allowedReadonly.pop()!);
  });

  afterAll(() => {
    closeDb();
    rmBestEffort(TEST_HOME);
  });

  // ── 1. [Macro P1-2] mediaToolHandlers.ts: media_observe & media_subtitles dual-track + cross-project isolation ──

  it('[Macro P1-2] blocks adult_only materials (project & global) and cross-project adult_only in media_observe, media_subtitles, and media_transcribe', async () => {
    const allAgesDir = makeDir('r21-media-allages-');
    mkdirSync(path.join(allAgesDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(allAgesDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    allowWritable(allAgesDir);

    const adultGlobalRev = createTranscriptRevision({
      sourceByteHash: 'sha256:' + '2'.repeat(64),
      format: 'srt',
      cues: [{ startMs: 100, endMs: 900, text: '成人轨全局字幕' }],
      notes: [],
      language: 'zh',
    });
    const adultGlobalRawRel = `.derived/.media/mat-a00000000002/${adultGlobalRev.revisionId.slice(7)}/transcript.json`;
    const adultProjectMat = makeMediaMaterial({
      materialId: 'mat-a00000000001',
      scope: 'project',
      projectId: '21001',
      ratingScope: 'adult_only',
    });
    const adultGlobalMat = makeMediaMaterial({
      materialId: 'mat-a00000000002',
      scope: 'global',
      projectId: null,
      kind: 'prose',
      format: 'srt',
      ratingScope: 'adult_only',
      quality: {
        ok: true,
        scanned: false,
        nonUtf8: false,
        parseNotes: [],
        charCount: 7,
        chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
        transcriptEvidence: {
          transcriptRevisionId: adultGlobalRev.revisionId,
          sourceByteHash: adultGlobalRev.sourceByteHash,
          transcriptHash: adultGlobalRev.transcriptHash,
          rawArtifact: adultGlobalRawRel,
          mappingArtifact: `.derived/.media/mat-a00000000002/${adultGlobalRev.revisionId.slice(7)}/mapping.json`,
        },
      },
    });
    const crossProjAdultMat = makeMediaMaterial({
      materialId: 'mat-a00000000003',
      scope: 'project',
      projectId: '99999',
      ratingScope: 'adult_only',
    });
    const crossProjGeneralMat = makeMediaMaterial({
      materialId: 'mat-a00000000004',
      scope: 'project',
      projectId: '99999',
      ratingScope: 'general',
    });
    const materials = new Map<string, Material>([
      [adultProjectMat.materialId, adultProjectMat],
      [adultGlobalMat.materialId, adultGlobalMat],
      [crossProjAdultMat.materialId, crossProjAdultMat],
      [crossProjGeneralMat.materialId, crossProjGeneralMat],
    ]);

    const controller = new AbortController();
    const packageObservation = vi.fn();
    const globalAssert = vi.fn();
    const handlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => handlers.set(id, h),
      () => ({
        projectPath: allAgesDir,
        projectId: '21001',
        parentId: 'parent-r21',
        signal: controller.signal,
        assertCurrent: () => {},
        getMaterial: (id) => materials.get(id) ?? null,
        globalSubtitles: {
          materialsRoot: path.join(allAgesDir, 'global-materials'),
          assertCurrent: globalAssert,
        },
        packageObservation,
      }),
    );

    const ctx = (params: Record<string, unknown>, projectDir = allAgesDir): ToolHandlerContext => ({
      params,
      projectDir,
      sessionId: 'sess-r21',
      abort: controller.signal,
    });

    // All-ages book blocks adult_only project material across media_observe, media_subtitles, media_transcribe
    await expect(
      handlers.get('media_observe')!(
        ctx({
          materialId: adultProjectMat.materialId,
          range: { startMs: 0, endMs: 1000 },
          mode: 'frames',
          timesMs: [0],
        }),
      ),
    ).rejects.toThrow('media-material-dual-track-isolated');
    await expect(
      handlers.get('media_subtitles')!(
        ctx({
          materialId: adultProjectMat.materialId,
          range: { startMs: 0, endMs: 1000 },
          maxCues: 20,
          maxBytes: 100_000,
        }),
      ),
    ).rejects.toThrow('media-material-dual-track-isolated');
    await expect(
      handlers.get('media_transcribe')!(ctx({ materialId: adultProjectMat.materialId })),
    ).rejects.toThrow('media-material-dual-track-isolated');

    // All-ages book blocks global adult_only material on media_subtitles BEFORE touching globalSubtitles owner
    await expect(
      handlers.get('media_subtitles')!(
        ctx({
          materialId: adultGlobalMat.materialId,
          range: { startMs: 0, endMs: 1000 },
          maxCues: 20,
          maxBytes: 100_000,
        }),
      ),
    ).rejects.toThrow('media-material-dual-track-isolated');
    expect(globalAssert).not.toHaveBeenCalled();
    expect(packageObservation).not.toHaveBeenCalled();

    // Adult-native book still rejects cross-project adult_only with 'media-material-dual-track-isolated'
    // and cross-project general with 'media-material-project-mismatch'
    const adultDir = makeDir('r21-media-adult-');
    mkdirSync(path.join(adultDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(adultDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      'utf8',
    );
    const globalRoot = path.join(adultDir, 'global-materials');
    const rawRel = adultGlobalMat.quality.transcriptEvidence!.rawArtifact;
    mkdirSync(path.dirname(path.join(globalRoot, rawRel)), { recursive: true });
    writeFileSync(path.join(globalRoot, rawRel), JSON.stringify(adultGlobalRev), 'utf8');
    allowWritable(adultDir);

    const adultHandlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => adultHandlers.set(id, h),
      () => ({
        projectPath: adultDir,
        projectId: '21001',
        parentId: 'parent-adult',
        signal: controller.signal,
        assertCurrent: () => {},
        getMaterial: (id) => materials.get(id) ?? null,
        globalSubtitles: { materialsRoot: globalRoot, assertCurrent: globalAssert },
        packageObservation,
      }),
    );

    await expect(
      adultHandlers.get('media_observe')!(
        ctx(
          {
            materialId: crossProjAdultMat.materialId,
            range: { startMs: 0, endMs: 1000 },
            mode: 'frames',
            timesMs: [0],
          },
          adultDir,
        ),
      ),
    ).rejects.toThrow('media-material-dual-track-isolated');
    await expect(
      adultHandlers.get('media_subtitles')!(
        ctx(
          {
            materialId: crossProjAdultMat.materialId,
            range: { startMs: 0, endMs: 1000 },
            maxCues: 20,
            maxBytes: 100_000,
          },
          adultDir,
        ),
      ),
    ).rejects.toThrow('media-material-dual-track-isolated');
    await expect(
      adultHandlers.get('media_subtitles')!(
        ctx(
          {
            materialId: crossProjGeneralMat.materialId,
            range: { startMs: 0, endMs: 1000 },
            maxCues: 20,
            maxBytes: 100_000,
          },
          adultDir,
        ),
      ),
    ).rejects.toThrow('media-material-project-mismatch');

    // Authorized adult book CAN read global adult_only subtitles
    const okSub = await adultHandlers.get('media_subtitles')!(
      ctx(
        {
          materialId: adultGlobalMat.materialId,
          range: { startMs: 0, endMs: 1000 },
          maxCues: 20,
          maxBytes: 100_000,
        },
        adultDir,
      ),
    );
    expect(okSub.output).toContain('成人轨全局字幕');
    expect(globalAssert).toHaveBeenCalled();

    // [P2-6] media_transcribe filePath branch: blocks unregistered R18 paths, materials/-relative sourcePath, and Fail-Closed on real DB error
    mkdirSync(path.join(allAgesDir, 'settings', 'r18'), { recursive: true });
    mkdirSync(path.join(allAgesDir, 'materials', 'r18'), { recursive: true });
    mkdirSync(path.join(allAgesDir, 'materials', 'adult-sub'), { recursive: true });
    writeFileSync(path.join(allAgesDir, 'settings', 'r18', 'voice.mp3'), 'FAKE-MP3');
    writeFileSync(path.join(allAgesDir, 'materials', 'r18', 'clip.mp4'), 'FAKE-MP4');
    writeFileSync(path.join(allAgesDir, 'materials', 'adult-sub', 'audio.mp3'), 'FAKE-MP3');

    await expect(
      handlers.get('media_transcribe')!(ctx({ filePath: 'settings/r18/voice.mp3' })),
    ).rejects.toThrow('media-material-dual-track-isolated');
    await expect(
      handlers.get('media_transcribe')!(ctx({ filePath: 'materials/r18/clip.mp4' })),
    ).rejects.toThrow('media-material-dual-track-isolated');

    // Handler without getMaterial uses listMaterialRows: match sourcePath relative to materials/
    const dbHandlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => dbHandlers.set(id, h),
      () => ({
        projectPath: allAgesDir,
        projectId: '21001',
        parentId: 'parent-db',
        signal: controller.signal,
        assertCurrent: () => {},
        packageObservation,
      }),
    );
    const listSpy = vi.spyOn(materialIndexerMod, 'listMaterialRows').mockReturnValueOnce([
      makeMediaMaterial({
        materialId: 'mat-a00000000009',
        projectId: '21001',
        ratingScope: 'adult_only',
        provenance: {
          medium: 'audio',
          tier: 'unspecified',
          sourcePath: 'adult-sub/audio.mp3',
          via: 'direct',
          extractor: 'asr',
          ingestedAt: '2026-11-27T00:00:00.000Z',
          author: null,
          lang: null,
          originDate: null,
          description: null,
          url: null,
        },
      }),
    ]);
    await expect(
      dbHandlers.get('media_transcribe')!(ctx({ filePath: 'materials/adult-sub/audio.mp3' })),
    ).rejects.toThrow('media-material-dual-track-isolated');
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Real DB error (not no-such-table) MUST Fail-Closed
    listSpy.mockImplementationOnce(() => {
      throw new Error('SQLITE_CORRUPT: database disk image is malformed');
    });
    await expect(
      dbHandlers.get('media_transcribe')!(ctx({ filePath: 'materials/adult-sub/audio.mp3' })),
    ).rejects.toThrow('media-material-dual-track-isolated');
    listSpy.mockRestore();
  });

  // ── 2. [Macro P1-3] analyzeImageHandlers.ts: internal metadata + settings/r18 + closure_material + closure_visual_assets (path & SHA-256) ──

  it('[Macro P1-3] analyze_image blocks internal metadata dirs, settings/r18, adult_only materials, and adult_only/force_blur visual assets by path and SHA-256', async () => {
    const projectDir = makeDir('r21-analyze-img-');
    mkdirSync(path.join(projectDir, '.closure'), { recursive: true });
    mkdirSync(path.join(projectDir, '.orison'), { recursive: true });
    mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings', 'r18'), { recursive: true });
    mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
    mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    allowWritable(projectDir);

    ensureProject({
      name: 'R21 Analyze Image',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    const projectId = getProject(projectDir)!.projectId;

    const internalImg = path.join(projectDir, '.closure', 'secret.png');
    const orisonImg = path.join(projectDir, '.orison', 'secret.png');
    const gitImg = path.join(projectDir, '.git', 'pic.png');
    const r18Img = path.join(projectDir, 'settings', 'r18', 'private.png');
    const adultMatImg = path.join(projectDir, 'materials', 'adult-ref.png');
    const adultVisImg = path.join(projectDir, 'assets', 'images', 'adult-vis.png');
    const adultVisCopyImg = path.join(projectDir, 'assets', 'images', 'innocent-copy-of-adult.png');
    const blurVisImg = path.join(projectDir, 'assets', 'images', 'blur-vis.png');
    const blurVisCopyImg = path.join(projectDir, 'assets', 'images', 'innocent-copy-of-blur.png');
    const safeImg = path.join(projectDir, 'assets', 'images', 'safe.png');

    const adultVisBytes = makePng('adult-visual-payload');
    const blurVisBytes = makePng('force-blur-payload');
    const adultMatBytes = makePng('adult-material-payload');

    writeFileSync(internalImg, makePng('internal-closure'));
    writeFileSync(orisonImg, makePng('internal-orison'));
    writeFileSync(gitImg, makePng('internal-git'));
    writeFileSync(r18Img, makePng('r18-settings'));
    writeFileSync(adultMatImg, adultMatBytes);
    writeFileSync(adultVisImg, adultVisBytes);
    writeFileSync(adultVisCopyImg, adultVisBytes);
    writeFileSync(blurVisImg, blurVisBytes);
    writeFileSync(blurVisCopyImg, blurVisBytes);
    writeFileSync(safeImg, makePng('general-safe'));

    // Register adult_only material row in closure_material
    upsertMaterialRow({
      materialId: 'mat-r21-img-adult',
      scope: 'project',
      projectId,
      kind: 'prose',
      name: 'adult-ref.png',
      format: 'txt',
      ratingScope: 'adult_only',
      provenance: {
        medium: 'text',
        tier: 'unspecified',
        sourcePath: 'materials/adult-ref.png',
        via: 'direct',
        extractor: 'text',
        ingestedAt: '2026-11-27T00:00:00.000Z',
        author: null,
        lang: null,
        originDate: null,
        description: null,
        url: null,
      },
      quality: {
        ok: true,
        scanned: false,
        nonUtf8: false,
        parseNotes: [],
        charCount: 0,
        chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
      },
      chapters: [],
      chunkSpans: [],
      contentHash: `sha256:${sha256Hex(adultMatBytes)}`,
      status: 'ready',
    });

    // Register adult_only visual asset (then soft-delete to verify SHA-256 still Fail-Closed blocks copies!)
    const adultUpserted = upsertVisualAsset({
      projectId,
      sha256: sha256Hex(adultVisBytes),
      relativePath: 'assets/images/adult-vis.png',
      mimeType: 'image/png',
      byteLength: adultVisBytes.byteLength,
      width: 64,
      height: 64,
      ratingScope: 'adult_only',
    });
    softDeleteVisualAsset(projectId, adultUpserted.asset.assetId);

    // Register general + force_blur visual asset
    upsertVisualAsset({
      projectId,
      sha256: sha256Hex(blurVisBytes),
      relativePath: 'assets/images/blur-vis.png',
      mimeType: 'image/png',
      byteLength: blurVisBytes.byteLength,
      width: 64,
      height: 64,
      ratingScope: 'general',
      blurOverride: 'force_blur',
    });

    const analyze = vi.fn(async () => ({ mode: 'vision' as const, text: 'safe-analysis' }));
    const handler = createAnalyzeImageHandler({ analyze });
    const call = (imagePath: string) =>
      handler({
        params: { imagePath, prompt: '描述图片' },
        projectDir,
        sessionId: 's-r21',
        abort: new AbortController().signal,
      });

    // 1. Internal project metadata paths MUST throw
    await expect(call('.closure/secret.png')).rejects.toThrow(/internal project metadata path/i);
    await expect(call('.orison/secret.png')).rejects.toThrow(/internal project metadata path/i);
    await expect(call('.git/pic.png')).rejects.toThrow(/internal project metadata path/i);

    // 2. settings/r18/* and broader restricted adult relative paths blocked (P1-4)
    mkdirSync(path.join(projectDir, 'settings', 'lore', 'r18'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'lore', 'r18', 'deep.png'),
      makePng('deep-r18'),
    );
    writeFileSync(path.join(projectDir, 'materials', 'r18.cover.png'), makePng('r18-dot'));
    writeFileSync(
      path.join(projectDir, 'assets', 'images', 'scene_adult_only.png'),
      makePng('adult-marker'),
    );

    const r18Res = await call('settings/r18/private.png');
    expect(r18Res.metadata).toMatchObject({ blocked: true, reason: 'restricted-adult-path' });
    expect((await call('settings/lore/r18/deep.png')).metadata).toMatchObject({
      blocked: true,
      reason: 'restricted-adult-path',
    });
    expect((await call('materials/r18.cover.png')).metadata).toMatchObject({
      blocked: true,
      reason: 'restricted-adult-path',
    });
    expect((await call('assets/images/scene_adult_only.png')).metadata).toMatchObject({
      blocked: true,
      reason: 'restricted-adult-path',
    });

    // 3. Symlink to settings/r18/* (if OS permits creating file symlinks)
    const symlinkPath = path.join(projectDir, 'assets', 'images', 'link-to-r18.png');
    let createdSymlink = false;
    try {
      symlinkSync(r18Img, symlinkPath);
      createdSymlink = true;
    } catch {
      /* Windows without Developer Mode may forbid file symlinks */
    }
    if (createdSymlink) {
      const symRes = await call('assets/images/link-to-r18.png');
      expect(symRes.metadata).toMatchObject({ blocked: true, reason: 'restricted-adult-path' });
    }

    // 3b. [P1-4] lookupProjectIdForAnalyzeImage matches via listProjects localFingerprint + realpath fallback
    const getProjSpy = vi.spyOn(projectRepositoryMod, 'getProject').mockReturnValue(undefined);
    const listProjSpy = vi.spyOn(projectRepositoryMod, 'listProjects').mockReturnValue([
      {
        projectId,
        name: 'FallbackFP',
        type: 'novel',
        localFingerprint: projectDir,
        path: '',
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
        deletedAt: null,
      } as unknown as ReturnType<typeof projectRepositoryMod.listProjects>[number],
    ]);
    const fpAdultRes = await call('assets/images/adult-vis.png');
    expect(fpAdultRes.metadata).toMatchObject({ blocked: true, reason: 'visual-asset-adult-only' });
    getProjSpy.mockRestore();
    listProjSpy.mockRestore();

    // 4. closure_material adult_only blocked
    const matRes = await call('materials/adult-ref.png');
    expect(matRes.metadata).toMatchObject({ blocked: true, reason: 'material-adult-only' });

    // 5. closure_visual_assets adult_only blocked by path AND by SHA-256 copy (even soft-deleted)
    const adultPathRes = await call('assets/images/adult-vis.png');
    expect(adultPathRes.metadata).toMatchObject({
      blocked: true,
      reason: 'visual-asset-adult-only',
    });
    const adultCopyRes = await call('assets/images/innocent-copy-of-adult.png');
    expect(adultCopyRes.metadata).toMatchObject({
      blocked: true,
      reason: 'visual-asset-adult-only-sha256',
    });

    // 6. closure_visual_assets force_blur blocked by path AND by SHA-256 copy
    const blurPathRes = await call('assets/images/blur-vis.png');
    expect(blurPathRes.metadata).toMatchObject({
      blocked: true,
      reason: 'visual-asset-force-blur',
    });
    const blurCopyRes = await call('assets/images/innocent-copy-of-blur.png');
    expect(blurCopyRes.metadata).toMatchObject({
      blocked: true,
      reason: 'visual-asset-force-blur-sha256',
    });

    // None of the blocked images ever reached the vision kernel (no external model / no clipboard / no research-media write)
    expect(analyze).not.toHaveBeenCalled();

    // 7. General safe image succeeds
    const safeRes = await call('assets/images/safe.png');
    expect(safeRes.metadata).toMatchObject({ mode: 'vision' });
    expect(analyze).toHaveBeenCalledTimes(1);

    // 8. Adult-native book allows settings/r18 image
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      'utf8',
    );
    const adultAllowedRes = await call('settings/r18/private.png');
    expect(adultAllowedRes.metadata).toMatchObject({ mode: 'vision' });
    expect(analyze).toHaveBeenCalledTimes(2);
  });

  // ── 3. [Macro P2-1] searchAcquireTools.ts: await SSRF + strictRedirect + sandbox/writable/withProjectLock ──

  it('[Macro P2-1] webFetchCleanForInquiry awaits protocol guard & blocks 302-to-non-http/opaque redirects; acquireSourceToMaterials enforces sandbox, writable path & withProjectLock', async () => {
    vi.stubEnv('CLOSURE_ALLOW_LIVE_NET_IN_TESTS', '1');
    try {
      // 1. Direct non-http(s) URL blocked BEFORE hitting session.fetch
      const blockedSchemeRes = await webFetchCleanForInquiry({ url: 'file:///etc/passwd' });
      expect(blockedSchemeRes.ok).toBe(false);
      expect(mockSessionFetch).not.toHaveBeenCalled();

      // 2. Public URL returning opaque/status-0 redirect is rejected under strictRedirect: true (no fallback to redirect: 'follow')
      mockSessionFetch.mockResolvedValueOnce({
        status: 0,
        ok: false,
        type: 'opaqueredirect',
        headers: new Headers(),
        body: null,
      } as unknown as Response);
      const opaqueRes = await webFetchCleanForInquiry({ url: 'https://93.184.216.34/start' });
      expect(opaqueRes.ok).toBe(false);
      expect(mockSessionFetch).toHaveBeenCalledTimes(1);
      expect(mockSessionFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });

      // 3. Public URL redirecting 302 -> non-http(s) file:// is rejected by netFetch per-hop protocol guard
      mockSessionFetch.mockReset();
      mockSessionFetch.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }),
      );
      const redirectRes = await webFetchCleanForInquiry({ url: 'https://93.184.216.34/hop1' });
      expect(redirectRes.ok).toBe(false);
      expect(mockSessionFetch).toHaveBeenCalledTimes(1);

      // 4. acquireSourceToMaterials rejects 00000 showcase sandbox BEFORE creating directories
      const sandboxRoot = path.join(makeDir('r21-sb-'), SHOWCASE_SANDBOX_SUBDIR);
      mkdirSync(sandboxRoot, { recursive: true });
      allowWritable(sandboxRoot);
      await expect(
        acquireSourceToMaterials({
          projectPath: sandboxRoot,
          title: 'sandbox-doc',
          markdownContent: '# should not write',
        }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);
      expect(existsSync(path.join(sandboxRoot, 'materials', 'acquired'))).toBe(false);

      // 5. acquireSourceToMaterials rejects readonly static root
      const readonlyRoot = makeDir('r21-ro-');
      allowReadonly(readonlyRoot);
      await expect(
        acquireSourceToMaterials({
          projectPath: readonlyRoot,
          title: 'ro-doc',
          markdownContent: '# should not write',
        }),
      ).rejects.toThrow(/Path outside writable scope/);
      expect(existsSync(path.join(readonlyRoot, 'materials', 'acquired'))).toBe(false);

      // 6. acquireSourceToMaterials serializes behind withProjectLock on a valid writable project
      const validRoot = makeDir('r21-ok-');
      allowWritable(validRoot);
      const order: string[] = [];
      let releaseLock!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        void withProjectLock(validRoot, async () => {
          order.push('lock-acquired');
          resolve();
          await new Promise<void>((r) => {
            releaseLock = r;
          });
          order.push('lock-released');
        });
      });
      await lockEntered;

      const acquirePromise = acquireSourceToMaterials({
        projectPath: validRoot,
        title: 'locked-source',
        markdownContent: 'Serialized content body.',
      }).then((res) => {
        order.push('acquire-done');
        return res;
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(existsSync(path.join(validRoot, 'materials', 'acquired', 'locked-source.md'))).toBe(
        false,
      );
      releaseLock();
      const res = await acquirePromise;
      expect(res.ok).toBe(true);
      expect(order).toEqual(['lock-acquired', 'lock-released', 'acquire-done']);
      expect(
        readFileSync(path.join(validRoot, 'materials', 'acquired', 'locked-source.md'), 'utf8'),
      ).toContain('Serialized content body.');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // ── 4. [Micro P1-2] ssrfPinnedTransport.ts: protocol-only guard & cross-origin credential strip ──

  it('[Micro P1-2] createSsrfGuardedFetch rejects non-http(s) schemes and strips credentials across cross-origin redirects without private-IP pinning', async () => {
    const seenHeaders: Array<Headers> = [];
    const guardedFetch = createSsrfGuardedFetch({
      baseFetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenHeaders.push(new Headers(init?.headers));
        if (url === 'https://origin-a.example/start') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://origin-b.example/target' },
          });
        }
        return new Response('ok', { status: 200 });
      },
    });

    await expect(guardedFetch('file:///etc/passwd')).rejects.toThrow(/protocol/i);

    const res = await guardedFetch('https://origin-a.example/start', {
      headers: {
        authorization: 'Bearer secret-token',
        cookie: 'session=abc',
        'x-custom': 'keep',
      },
    });
    expect(res.status).toBe(200);
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0]!.get('authorization')).toBe('Bearer secret-token');
    expect(seenHeaders[1]!.get('authorization')).toBeNull();
    expect(seenHeaders[1]!.get('cookie')).toBeNull();
    expect(seenHeaders[1]!.get('x-custom')).toBe('keep');
  });

  // ── 5. [Micro P1-3] verifiedArtifactDownloader.ts: drain listener cleanup, abort/close wake-up, !response.ok cancel ──

  it('[Micro P1-3] verifiedArtifactDownloader cancels response.body on !response.ok and cleans up drain/error/close/abort listeners without leaks or hangs', async () => {
    const outDir = makeDir('r21-dl-');
    const sampleSha = sha256Hex(Buffer.from('unused'));

    // 1. !response.ok cancels response.body in BOTH downloadVerifiedArtifactToBuffer and downloadVerifiedArtifactToFile
    const bufCancelSpy = vi.fn(async () => undefined);
    const badBufResp = {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      headers: new Headers(),
      body: { cancel: bufCancelSpy },
    } as unknown as Response;
    await expect(
      downloadVerifiedArtifactToBuffer({
        url: 'https://example.com/a.bin',
        expectedSha256: sampleSha,
        guard: async () => undefined,
        fetchFn: async () => badBufResp,
      }),
    ).rejects.toThrow(/HTTP 503/);
    expect(bufCancelSpy).toHaveBeenCalledTimes(1);

    const fileCancelSpy = vi.fn(async () => undefined);
    const badFileResp = {
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      headers: new Headers(),
      body: { cancel: fileCancelSpy },
    } as unknown as Response;
    await expect(
      downloadVerifiedArtifactToFile({
        urls: ['https://example.com/a.bin'],
        destPath: path.join(outDir, 'bad.bin'),
        expectedSha256: sampleSha,
        guard: async () => undefined,
        fetchFn: async () => badFileResp,
      }),
    ).rejects.toThrow(/HTTP 502/);
    expect(fileCancelSpy).toHaveBeenCalledTimes(1);

    // 2. Repeated backpressure (> 20 chunks > 16 KiB) produces ZERO MaxListenersExceededWarning
    const warnings: string[] = [];
    const onWarning = (w: Error) => {
      warnings.push(`${w.name}: ${w.message}`);
    };
    process.on('warning', onWarning);
    try {
      const chunkCount = 24;
      const chunkSize = 32 * 1024;
      const chunks = Array.from({ length: chunkCount }, (_, i) => Buffer.alloc(chunkSize, i + 1));
      const fullBuf = Buffer.concat(chunks);
      const expectedSha = sha256Hex(fullBuf);
      let idx = 0;
      const multiStream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (idx < chunks.length) {
            ctrl.enqueue(chunks[idx++]!);
          } else {
            ctrl.close();
          }
        },
      });
      const destFile = path.join(outDir, 'backpressure.bin');
      const ac = new AbortController();
      const result = await downloadVerifiedArtifactToFile({
        urls: ['https://example.com/big.bin'],
        destPath: destFile,
        expectedSha256: expectedSha,
        signal: ac.signal,
        guard: async () => undefined,
        fetchFn: async () => new Response(multiStream, { status: 200 }),
      });
      expect(result.sha256).toBe(expectedSha);
      expect(result.byteLength).toBe(fullBuf.byteLength);
      expect(warnings.some((w) => w.includes('MaxListenersExceededWarning'))).toBe(false);
    } finally {
      process.off('warning', onWarning);
    }

    // 3. Abort while parked on !stream.write(...) settles promptly without hanging and cancels reader
    const capturedStreams: WriteStream[] = [];
    const writeSpy = vi.spyOn(WriteStream.prototype, 'write').mockImplementation(function (
      this: WriteStream,
    ) {
      capturedStreams.push(this);
      return false;
    });
    const abortCancelSpy = vi.fn();
    const abortCtrl = new AbortController();
    const stalledBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Buffer.from('chunk-1'));
      },
      cancel() {
        abortCancelSpy();
      },
    });
    const abortPromise = downloadVerifiedArtifactToFile({
      urls: ['https://example.com/stall-abort.bin'],
      destPath: path.join(outDir, 'stall-abort.bin'),
      expectedSha256: sampleSha,
      signal: abortCtrl.signal,
      guard: async () => undefined,
      fetchFn: async () => new Response(stalledBody, { status: 200 }),
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(capturedStreams.at(-1) ?? null).not.toBeNull();
    abortCtrl.abort(new Error('user-cancelled-mid-drain'));
    await expect(abortPromise).rejects.toThrow(/user-cancelled-mid-drain/);
    expect(abortCancelSpy).toHaveBeenCalledTimes(1);
    expect(capturedStreams.at(-1)!.listenerCount('drain')).toBe(0);

    // 4. Unexpected stream close while parked on !stream.write(...) settles promptly without hanging
    capturedStreams.length = 0;
    const closeCancelSpy = vi.fn();
    const closeBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Buffer.from('chunk-close'));
      },
      cancel() {
        closeCancelSpy();
      },
    });
    const closePromise = downloadVerifiedArtifactToFile({
      urls: ['https://example.com/stall-close.bin'],
      destPath: path.join(outDir, 'stall-close.bin'),
      expectedSha256: sampleSha,
      guard: async () => undefined,
      fetchFn: async () => new Response(closeBody, { status: 200 }),
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(capturedStreams.at(-1) ?? null).not.toBeNull();
    capturedStreams.at(-1)!.emit('close');
    await expect(closePromise).rejects.toThrow(/Write stream closed before drain/);
    expect(closeCancelSpy).toHaveBeenCalledTimes(1);
    expect(capturedStreams.at(-1)!.listenerCount('drain')).toBe(0);

    // 5. [NIT-2] Already writableEnded stream (before close emits) fails fast without hanging
    writeSpy.mockImplementation(function (this: WriteStream) {
      Object.defineProperty(this, 'writableEnded', { value: true, configurable: true });
      return false;
    });
    const endedCancelSpy = vi.fn();
    const endedBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Buffer.from('chunk-ended'));
      },
      cancel() {
        endedCancelSpy();
      },
    });
    await expect(
      downloadVerifiedArtifactToFile({
        urls: ['https://example.com/stall-ended.bin'],
        destPath: path.join(outDir, 'stall-ended.bin'),
        expectedSha256: sampleSha,
        guard: async () => undefined,
        fetchFn: async () => new Response(endedBody, { status: 200 }),
      }),
    ).rejects.toThrow(/Write stream closed before drain/);
    expect(endedCancelSpy).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
  });
});
