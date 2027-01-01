/**
 * Wave 9B Batch 9B.2 · Unified Visual Registry, Pipeline/Anlas Breaker, On-Demand Tool SHA-256,
 * Publish Pipeline (Hardlink Detach + PNG Metadata Wipe/Restore), SafeDelete 7th Bucket,
 * Polymorphic CharacterGraph Avatars (history/belief anti-spoiler + poster), Packaging Guard,
 * and Image Handler Bypass Abolition Tests.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  VISUAL_STUDIO_IPC_CHANNELS,
  projectDocumentSchema,
  type OptionalLocalVisualToolDescriptor,
} from '@closure/shared-contracts';
import {
  buildSyntheticPngWithTextChunks,
  parsePngTextChunks,
} from '@closure/shared-contracts/server';
import type { GraphNode } from '@closure/shared-contracts/contracts/character-graph';

const external = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => external.home,
    default: { ...actual, homedir: () => external.home },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => external.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 512, height: 512 }),
    }),
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  ensureProject,
  purgeProject,
  purgeProjectDerivedRows,
} from '@closure/storage-engine/db/projectRepository';
import {
  bindVisualAssetUse,
  getVisualAsset,
  getVisualDerivationTree,
  listBacklinksForAsset,
  listUsesForSubject,
  listVisualAssets,
  migrateLegacyProjectVisualAssets,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { previewDeleteImpact } from '../main/ipc/safeDelete/analysisSignals';
import { executeSafeDelete } from '../main/ipc/safeDelete/executeEntityAndAssetDelete';
import { restoreTrashEntry } from '../main/ipc/safeDelete/trashListAndRestore';
import {
  OptionalLocalVisualToolManager,
  VisualPipelineError,
  VisualPipelineService,
  createControlledVisualPipelineExecutor,
  readAutoMosaicsExternalHookConfig,
  saveAutoMosaicsExternalHookConfig,
} from '@closure/media-research/imageStudio/visualPipelineService';
import {
  buildVisualPosterPackMetadata,
  detachBeforeWrite,
  renderPublishFileName,
  restorePngMetadataChunks,
  runVisualPublishPipeline,
  stageAssetForPublish,
  stripPngMetadataChunks,
} from '@closure/media-research/imageStudio/visualPublishService';
import { STUDIO_STATE_RELATIVE } from '@closure/media-research/imageStudio/store';
import { ipcMain } from 'electron';
import {
  buildCharacterGraphPosterMetadata,
  readCharacterGraphAvatars,
  type CharacterGraphAvatarSource,
  type CharacterGraphAvatarStudio,
} from '../main/characterGraph/avatars';
import {
  assessVisualOpportunitiesHandler,
  editImageHandler,
  generateImageHandler,
  proposeVisualGenerationHandler,
} from '../main/ipc/toolHandlers/imageHandlers';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { resetSharedVisualPipelineService } from '@closure/media-research/imageStudio/visualPipelineService';
import { rmBestEffort } from './rmBestEffort';

let projectDir: string;

function sha256(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeSyntheticPng(promptText = '1girl, hanfu, moonlight'): Uint8Array {
  return buildSyntheticPngWithTextChunks(832, 1216, [
    { kind: 'tEXt', keyword: 'Software', text: 'NovelAI' },
    { kind: 'tEXt', keyword: 'Description', text: promptText },
    {
      kind: 'tEXt',
      keyword: 'Comment',
      text: JSON.stringify({ prompt: promptText, steps: 28, scale: 5.5, seed: 42 }),
    },
  ]);
}

beforeEach(() => {
  external.home = fs.mkdtempSync(path.join(os.tmpdir(), 'w9b-visual-reg-home-'));
  fs.mkdirSync(path.join(external.home, '.closure', 'data'), { recursive: true });
  projectDir = path.join(external.home, 'test-novel');
  fs.mkdirSync(projectDir, { recursive: true });
  allowPath(projectDir);
});

afterEach(() => {
  if (projectDir) revokePath(projectDir);
  closeDb();
  resetSqliteVecState();
  vi.restoreAllMocks();
  if (external.home) rmBestEffort(external.home);
});

describe('Wave 9B.2 · Unified Visual Registry (SQLite 3 tables, migration, purge)', () => {
  it('supports SHA-256 deduplication, derivation trees, backlinks, dual-rail isolation, idempotent migration, and full project purge', () => {
    const proj = ensureProject({
      name: 'Visual Test Book',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    const pngA = makeSyntheticPng('character base');
    const shaA = sha256(pngA);
    const pngB = makeSyntheticPng('character inpaint');
    const shaB = sha256(pngB);
    const pngAdult = makeSyntheticPng('private adult rail test');
    const shaAdult = sha256(pngAdult);
    const first = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: shaA,
      relativePath: 'assets/images/hero-base.png',
      mimeType: 'image/png',
      byteLength: pngA.byteLength,
      width: 832,
      height: 1216,
      originKind: 'generated',
    });
    expect(first.deduplicated).toBe(false);

    // Identical SHA-256 deduplicates cleanly
    const dup = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: shaA,
      relativePath: 'assets/images/hero-copy.png',
      mimeType: 'image/png',
      byteLength: pngA.byteLength,
      width: 832,
      height: 1216,
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.asset.assetId).toBe(first.asset.assetId);

    // Child derivation creates derivation tree edge automatically
    const child = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: shaB,
      relativePath: 'assets/images/hero-inpaint.png',
      mimeType: 'image/png',
      byteLength: pngB.byteLength,
      width: 832,
      height: 1216,
      originKind: 'inpaint',
      parentAssetId: first.asset.assetId,
      derivationKind: 'inpaint',
    });
    const tree = getVisualDerivationTree(proj.projectId, child.asset.assetId);
    expect(tree.rootAssetId).toBe(first.asset.assetId);
    expect(tree.ancestors.map((a) => a.assetId)).toEqual([first.asset.assetId]);
    expect(tree.edges).toHaveLength(1);
    expect(tree.edges[0]!.derivationKind).toBe('inpaint');

    // Dual-rail rating_scope fail-closed check
    upsertVisualAsset({
      projectId: proj.projectId,
      sha256: shaAdult,
      relativePath: 'assets/images/adult-private.png',
      mimeType: 'image/png',
      byteLength: pngAdult.byteLength,
      width: 832,
      height: 1216,
      ratingScope: 'adult_only',
    });
    const defaultList = listVisualAssets(proj.projectId);
    expect(defaultList.every((a) => a.rail === 'general')).toBe(true);
    expect(defaultList).toHaveLength(2);
    const adultDeniedList = listVisualAssets(proj.projectId, {
      allowedRail: 'adult_only',
      projectAdultRailEnabled: false,
    });
    expect(adultDeniedList).toHaveLength(2);
    const adultAllowedList = listVisualAssets(proj.projectId, {
      allowedRail: 'adult_only',
      projectAdultRailEnabled: true,
    });
    expect(adultAllowedList).toHaveLength(3);

    // Backlinks
    bindVisualAssetUse({
      projectId: proj.projectId,
      assetId: first.asset.assetId,
      target: { kind: 'character-avatar', subjectId: 'char-hero', slot: 'avatar' },
    });
    expect(listBacklinksForAsset(proj.projectId, first.asset.assetId)).toHaveLength(1);
    expect(listUsesForSubject(proj.projectId, 'char-hero')).toHaveLength(1);

    // Idempotent legacy project migration (Studio workbench.json + Atlas webp + project cover)
    const legacyStudioImgRel = 'assets/images/legacy-studio.png';
    const legacyCoverRel = 'assets/images/legacy-cover.webp';
    fs.mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(projectDir, STUDIO_STATE_RELATIVE)), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'maps', 'assets'), { recursive: true });
    const legacyStudioBytes = Buffer.from('legacy-studio-bytes');
    const legacyCoverBytes = Buffer.from('legacy-cover-webp-bytes');
    const legacyAtlasBytes = Buffer.from('legacy-atlas-webp-bytes');
    fs.writeFileSync(path.join(projectDir, legacyStudioImgRel), legacyStudioBytes);
    fs.writeFileSync(path.join(projectDir, legacyCoverRel), legacyCoverBytes);
    fs.writeFileSync(path.join(projectDir, 'maps', 'assets', 'base.webp'), legacyAtlasBytes);
    fs.writeFileSync(
      path.join(projectDir, STUDIO_STATE_RELATIVE),
      JSON.stringify({
        format: 1,
        media: [
          {
            assetId: 'legacy-asset-1',
            sha256: sha256(legacyStudioBytes),
            relativePath: legacyStudioImgRel,
            mimeType: 'image/png',
            width: 512,
            height: 512,
          },
        ],
        uses: [
          {
            target: { kind: 'character-avatar', subjectId: 'char-legacy', slot: 'avatar' },
            assetId: 'legacy-asset-1',
            revision: 2,
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      JSON.stringify({
        assets: {
          'fileasset-1': { assetId: 'fileasset-1', relativePath: 'assets/base.webp' },
        },
        maps: {
          'map-1': { mapId: 'map-1', baseImageRef: 'fileasset-1' },
        },
      }),
    );

    const mig1 = migrateLegacyProjectVisualAssets({
      projectId: proj.projectId,
      projectPath: projectDir,
      workId: 'work-uuid-1',
      coverImage: legacyCoverRel,
    });
    expect(mig1.migratedAssets).toBe(3);
    expect(mig1.migratedUses).toBe(3);

    // Second run is strictly idempotent (0 new inserts)
    const mig2 = migrateLegacyProjectVisualAssets({
      projectId: proj.projectId,
      projectPath: projectDir,
      workId: 'work-uuid-1',
      coverImage: legacyCoverRel,
    });
    expect(mig2.migratedAssets).toBe(0);
    expect(mig2.migratedUses).toBe(0);

    // Purge project derived rows cleans all 3 visual tables completely
    const purgeRes = purgeProjectDerivedRows(proj.projectId);
    expect(purgeRes.deletedByTable.closure_visual_assets).toBeGreaterThanOrEqual(6);
    expect(purgeRes.deletedByTable.closure_visual_derivations).toBeGreaterThanOrEqual(1);
    expect(purgeRes.deletedByTable.closure_visual_asset_uses).toBeGreaterThanOrEqual(4);
    expect(getVisualAsset(proj.projectId, first.asset.assetId)).toBeNull();

    const db = getDb();
    for (const tbl of [
      'closure_visual_assets',
      'closure_visual_derivations',
      'closure_visual_asset_uses',
    ]) {
      const count = (
        db.prepare(`SELECT COUNT(*) AS c FROM ${tbl} WHERE project_id = ?`).get(proj.projectId) as {
          c: number;
        }
      ).c;
      expect(count).toBe(0);
    }

    // Re-insert and verify full purgeProject also cleans cleanly
    upsertVisualAsset({
      projectId: proj.projectId,
      sha256: shaA,
      relativePath: 'assets/images/hero-base.png',
      mimeType: 'image/png',
      byteLength: pngA.byteLength,
      width: 832,
      height: 1216,
    });
    expect(purgeProject(projectDir)).toBe(true);
    const remaining = (
      db
        .prepare('SELECT COUNT(*) AS c FROM closure_visual_assets WHERE project_id = ?')
        .get(proj.projectId) as { c: number }
    ).c;
    expect(remaining).toBe(0);
  });
});

describe('Wave 9B.2 · VisualPipelineService (authorActionId, stopAnlas hard breaker, unknown non-retry)', () => {
  it('blocks missing/blank authorActionId, trips stopAnlas hard circuit breaker, and never auto-retries unknown outcomes', async () => {
    const service = new VisualPipelineService();
    const proposal = service.proposeOperation({
      projectId: '00001',
      operationKind: 'batch_covers',
      engine: 'novelai_v5_full',
      sourceOrigin: 'agent_tool',
      title: '主角与反派立绘批产',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-hero',
      targetSlot: 'portrait',
      sampleCount: 4,
      maxImages: 10,
      estimatedAnlas: 20,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });
    expect(proposal.authorActionId).toBeNull();
    expect(proposal.opStatus).toBe('awaiting_author_approval');

    // 1. Blank authorActionId must throw immediately with 0 dispatches
    const dispatchSpy = vi.fn();
    await expect(
      service.approveAndRun({
        proposalId: proposal.proposalId,
        authorActionId: '   ',
        executeItem: dispatchSpy,
      }),
    ).rejects.toThrow(VisualPipelineError);
    expect(dispatchSpy).not.toHaveBeenCalled();

    // 2. P1-12 off-by-one-safe stopAnlas hard circuit breaker:
    // balance starts at 120, next item estimated <= 17 -> 120 - 17 >= 100 so item 0 executes (120 -> 105),
    // then before item 1: 105 - 17 = 88 < 100 -> halts BEFORE breaching stopAnlas=100!
    let balance = 120;
    const executedIndices: number[] = [];
    const breakerJob = await service.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'author-act-breaker-1',
      stopAnlas: 100,
      readAnlasBalance: () => balance,
      executeItem: async ({ itemIndex }) => {
        executedIndices.push(itemIndex);
        balance -= 15;
        return {
          status: 'completed',
          assetId: `vis-item-${itemIndex}`,
          spentAnlas: 15,
          remainingAnlas: balance,
        };
      },
    });
    expect(executedIndices).toEqual([0]);
    expect(breakerJob.opStatus).toBe('stopped_by_anlas_limit');
    expect(breakerJob.errorCode).toBe('ANLAS_STOP_LIMIT_REACHED');
    expect(breakerJob.completedItems).toBe(1);
    expect(breakerJob.lastObservedAnlas).toBe(105);

    // 3. `unknown` outcome halts immediately with ZERO auto-retry and blocks pause/resume until explicit reconcile
    const prop2 = service.proposeOperation({
      projectId: '00001',
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '未知异常不重发验证',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-1',
      targetSlot: 'illustration',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 15,
      stopAnlas: 10,
      opusFreeEligible: false,
      width: 1024,
      height: 1024,
    });
    let attempts = 0;
    const unknownJob = await service.approveAndRun({
      proposalId: prop2.proposalId,
      authorActionId: 'author-act-unknown-1',
      initialAnlas: 500,
      executeItem: async () => {
        attempts += 1;
        return {
          status: 'unknown',
          errorMessage: 'upstream socket closed after HTTP request sent',
        };
      },
    });
    expect(attempts).toBe(1); // STRICT: zero auto-retry!
    expect(unknownJob.opStatus).toBe('unknown');
    expect(unknownJob.unknownItems).toBe(1);
    expect(() => service.controlJob({ action: 'pause', jobId: unknownJob.jobId })).toThrow(
      VisualPipelineError,
    );

    const reconciled = service.controlJob({
      action: 'reconcile',
      jobId: unknownJob.jobId,
      resolution: 'failed',
    });
    // Multi-item job (3 items): reconciling item 0 advances cursor to 1 and pauses so resumeJob can continue.
    expect(reconciled.opStatus).toBe('paused');
    expect(reconciled.checkpointCursor).toBe(1);
    expect(reconciled.failedItems).toBe(1);
    expect(reconciled.unknownItems).toBe(0);

    // 4. Missing executeItem callback throws VISUAL_EXECUTOR_NOT_CONFIGURED BEFORE creating a job (never locks in `unknown`)
    const propNoExec = service.proposeOperation({
      projectId: '00001',
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '缺执行器前置拦截验证',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-hero',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 2,
      estimatedAnlas: 0,
      stopAnlas: 50,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });
    const jobsBeforeMissingExec = service.listJobs().length;
    await expect(
      service.approveAndRun({
        proposalId: propNoExec.proposalId,
        authorActionId: 'author-act-no-exec',
      }),
    ).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_EXECUTOR_NOT_CONFIGURED',
    });
    expect(service.listJobs()).toHaveLength(jobsBeforeMissingExec);
    expect(service.getProposal(propNoExec.proposalId)?.opStatus).toBe('awaiting_author_approval');
    service.dispose();
  });
});

describe('Wave 9B.2 · On-Demand Optional Local Tools SHA-256 Downloader & Auto-Mosaics External Hook', () => {
  it('registers all 6 non-bundled tools, enforces SHA-256 verification (pass & fail), and keeps auto_mosaics unbundled', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const meta = manager.getRegistryMeta();
    expect(meta).toHaveLength(6);
    expect(meta.every((m) => m.bundledByDefault === false && m.sha256VerificationRequired)).toBe(
      true,
    );
    expect(OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.map((m) => m.toolId)).toEqual([
      'realesrgan_ncnn_vulkan',
      'waifu2x_caffe',
      'camie_tagger_v2',
      'joytag',
      'wd14_tagger',
      'florence_2',
    ]);

    const toolsRoot = path.join(projectDir, '.tools');
    const zipFixture = new JSZip();
    zipFixture.file('realesrgan-ncnn-vulkan.exe', Buffer.from('MZ-synthetic-realesrgan-win32'));
    zipFixture.file(
      'realesrgan-ncnn-vulkan',
      Buffer.from('#!/bin/sh\necho synthetic-realesrgan-posix\n'),
    );
    const zipBytes = await zipFixture.generateAsync({ type: 'uint8array' });
    const goodPayload = Buffer.allocUnsafe(zipBytes.byteLength);
    goodPayload.set(zipBytes);
    const goodSha = sha256(goodPayload);

    const baseDescriptor: OptionalLocalVisualToolDescriptor = {
      toolId: 'realesrgan_ncnn_vulkan',
      name: 'Real-ESRGAN ncnn-Vulkan',
      category: 'upscaler',
      bundledByDefault: false,
      requiresExplicitUserConfirmation: true,
      license: 'BSD-3-Clause',
      upstreamAuthor: 'xinntao',
      upstreamUrl: 'https://github.com/xinntao/Real-ESRGAN',
      version: '0.2.5.0',
      downloadUrl:
        'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
      sha256: goodSha,
      approxSizeBytes: goodPayload.byteLength,
      supportedPlatforms: ['win32-x64'],
      supportedScales: [2, 3, 4],
      supportsRatingRailSplit: false,
      models: [],
    };

    const trustedManifestOverride = {
      realesrgan_ncnn_vulkan: {
        version: baseDescriptor.version,
        downloadUrl: baseDescriptor.downloadUrl,
        sha256: goodSha,
      },
    };

    // Unconfirmed download must be rejected
    await expect(
      manager.downloadTool(baseDescriptor, {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: false,
        trustedManifestOverride,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            goodPayload.buffer.slice(
              goodPayload.byteOffset,
              goodPayload.byteOffset + goodPayload.byteLength,
            ),
        }),
      }),
    ).rejects.toThrow(/explicitUserConfirmed/);

    // Negative test: SHA-256 mismatch rejects and deletes temp file without installing
    const tamperedBytes = Buffer.from('corrupted-or-tampered-bytes');
    await expect(
      manager.downloadTool(baseDescriptor, {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        trustedManifestOverride,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            tamperedBytes.buffer.slice(
              tamperedBytes.byteOffset,
              tamperedBytes.byteOffset + tamperedBytes.byteLength,
            ),
        }),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(manager.getToolStatus(toolsRoot, 'realesrgan_ncnn_vulkan').installed).toBe(false);

    // Positive test: valid SHA-256 installs cleanly
    const installed = await manager.downloadTool(baseDescriptor, {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          goodPayload.buffer.slice(
            goodPayload.byteOffset,
            goodPayload.byteOffset + goodPayload.byteLength,
          ),
      }),
    });
    expect(installed.installed).toBe(true);
    expect(installed.state).toBe('ready');
    expect(installed.verifiedSha256).toBe(goodSha);

    // auto_mosaics external-only hook config
    const defaultHook = readAutoMosaicsExternalHookConfig(toolsRoot);
    expect(defaultHook.bundled).toBe(false);
    expect(defaultHook.enabled).toBe(false);
    const savedHook = saveAutoMosaicsExternalHookConfig(toolsRoot, {
      enabled: true,
      executablePath: 'C:/custom-external/auto-mosaics.exe',
    });
    expect(savedHook.bundled).toBe(false);
    expect(savedHook.enabled).toBe(true);
    expect(readAutoMosaicsExternalHookConfig(toolsRoot).executablePath).toBe(
      'C:/custom-external/auto-mosaics.exe',
    );
    manager.dispose();
  });
});

describe('Wave 9B.2 · VisualPublishService (Hardlink detachBeforeWrite, PNG Metadata Wipe/Restore, Rename, Poster)', () => {
  it('detaches hardlinked files before write so original library image is never mutated, and wipes/restores PNG chunks', async () => {
    const srcDir = path.join(projectDir, 'assets', 'images');
    const outDir = path.join(projectDir, 'publish-out');
    fs.mkdirSync(srcDir, { recursive: true });

    const originalPng = makeSyntheticPng('secret-novelai-prompt-recipe');
    const srcRel = 'assets/images/original-hero.png';
    const srcAbs = path.join(projectDir, srcRel);
    fs.writeFileSync(srcAbs, originalPng);
    const originalShaBefore = sha256(fs.readFileSync(srcAbs));

    // Direct hardlink + detachBeforeWrite verification
    const directStagePath = path.join(projectDir, 'publish-stage-check.png');
    const staged = stageAssetForPublish(srcAbs, directStagePath, true);
    if (staged.hardlinked) {
      expect(fs.lstatSync(directStagePath).nlink).toBeGreaterThan(1);
      const detach = detachBeforeWrite(directStagePath);
      expect(detach.detached).toBe(true);
      expect(fs.lstatSync(directStagePath).nlink).toBe(1);
      fs.writeFileSync(directStagePath, Buffer.from('mutated-copy'));
      expect(sha256(fs.readFileSync(srcAbs))).toBe(originalShaBefore);
    }

    // Run full publish pipeline with wipe_all_for_public_release
    const proj = ensureProject({
      name: '青云录',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    const asset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: originalShaBefore,
      relativePath: srcRel,
      mimeType: 'image/png',
      byteLength: originalPng.byteLength,
      width: 832,
      height: 1216,
    }).asset;

    const wipedRes = await runVisualPublishPipeline(
      {
        jobId: 'pub-wipe-1',
        projectId: proj.projectId,
        sourceAssetIds: [asset.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'wipe_all_for_public_release',
        writeNullCommentOnWipe: true,
        stripJpegExifAndXmp: true,
        outputFormat: 'png',
        renameSegments: [
          { kind: 'book_title' },
          { kind: 'subject_name' },
          { kind: 'sequence', padWidth: 3 },
        ],
        outputDir: outDir,
      },
      {
        projectPath: projectDir,
        bookTitle: '青云录',
        subjectNameByAssetId: { [asset.assetId]: '林晚照' },
      },
    );

    expect(wipedRes.artifacts).toHaveLength(1);
    expect(wipedRes.artifacts[0]!.outputFileName).toBe('青云录_林晚照_001.png');
    const wipedParsed = parsePngTextChunks(fs.readFileSync(wipedRes.artifacts[0]!.outputPath));
    expect(wipedParsed.isPng).toBe(true);
    expect(wipedParsed.fields.Description).toBeUndefined();
    expect(wipedParsed.fields.Software).toBeUndefined();
    expect(wipedParsed.fields.Comment).toBe(''); // null comment on wipe
    // Original image untouched!
    expect(sha256(fs.readFileSync(srcAbs))).toBe(originalShaBefore);

    // Binary restore after simulated upscale (stripped target restored from original)
    const strippedTarget = stripPngMetadataChunks(originalPng, { writeNullComment: false });
    expect(parsePngTextChunks(strippedTarget).chunks).toHaveLength(0);
    const restored = restorePngMetadataChunks(strippedTarget, originalPng);
    const restoredParsed = parsePngTextChunks(restored);
    expect(restoredParsed.fields.Software).toBe('NovelAI');
    expect(restoredParsed.fields.Description).toBe('secret-novelai-prompt-recipe');

    // Rename template & poster metadata
    const fn = renderPublishFileName(
      [
        { kind: 'literal', value: 'cover' },
        { kind: 'volume_index' },
        { kind: 'sequence', padWidth: 4 },
      ],
      { volumeIndex: 2, sequenceNumber: 7 },
      'png',
    );
    expect(fn).toBe('cover_V2_0007.png');

    const poster = buildVisualPosterPackMetadata({
      projectId: proj.projectId,
      bookTitle: '青云录',
      spec: {
        posterKind: 'character_graph',
        format: 'png',
        width: 2048,
        height: 1440,
        includeAvatars: true,
        includeFactionEmblems: true,
        includeDualTrackLegend: true,
        metadataPolicy: 'wipe_all_for_public_release',
        publicOnlyRedaction: true,
      },
      slots: [
        {
          subjectId: 'char-hero',
          label: '林晚照',
          assetId: asset.assetId,
          relativePath: srcRel,
          sha256: originalShaBefore,
          avatarMode: 'authored',
        },
        {
          subjectId: 'char-secret',
          label: '幕后黑手真身',
          assetId: 'secret-asset',
          relativePath: 'assets/images/secret.png',
          sha256: originalShaBefore,
          avatarMode: 'authored',
          isAuthorOnlySecret: true,
        },
      ],
    });
    expect(poster.avatarSlots).toHaveLength(1);
    expect(poster.redactedSecretCount).toBe(1);

    // Path traversal guard: relativePath escaping projectDir MUST be rejected before read/staging
    await expect(
      runVisualPublishPipeline(
        {
          jobId: 'pub-escape-guard',
          projectId: proj.projectId,
          sourceAssetIds: ['vis-escape-1'],
          useHardlinkStaging: false,
          detachBeforeWrite: true,
          metadataPolicy: 'wipe_all_for_public_release',
          writeNullCommentOnWipe: true,
          stripJpegExifAndXmp: true,
          outputFormat: 'png',
          renameSegments: [{ kind: 'literal', value: 'escape' }],
          outputDir: outDir,
        },
        {
          projectPath: projectDir,
          resolveAsset: () => ({
            ...asset,
            assetId: 'vis-escape-1',
            relativePath: '../../outside-secret.png',
          }),
        },
      ),
    ).rejects.toThrow(/escapes project directory/i);
  });
});

describe('Wave 9B.2 · SafeDelete 7th Bucket (Visual Backlinks Block + Bidirectional Unbind)', () => {
  it('blocks hard-deleting a visual asset referenced in closure_visual_asset_uses and unbinds when deleting a setting_card', async () => {
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('SafeDelete Visual Test'),
      asset_cards: [{ id: 'char-lin', name: '林晚照', type: 'character', status: 'active' }],
    });
    saveProject(projectDir, doc);
    const proj = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });

    const imgBytes = makeSyntheticPng('lin-avatar');
    const asset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: sha256(imgBytes),
      relativePath: 'assets/images/lin-avatar.png',
      mimeType: 'image/png',
      byteLength: imgBytes.byteLength,
      width: 832,
      height: 1216,
    }).asset;
    bindVisualAssetUse({
      projectId: proj.projectId,
      assetId: asset.assetId,
      target: { kind: 'character-avatar', subjectId: 'char-lin', slot: 'avatar' },
    });

    // 1. Preview impact surfaces 7th bucket (`visual_assets`) hard conflict & blockedReason
    const impact = await previewDeleteImpact({
      projectPath: projectDir,
      target: { kind: 'visual_asset', id: asset.assetId },
    });
    expect(impact.hardNarrativeConflicts.some((c) => c.scope === 'visual_assets')).toBe(true);
    expect(impact.blockedReason).toBeTruthy();

    // 2. executeSafeDelete without forceHardConflicts is BLOCKED
    const blocked = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'visual_asset', id: asset.assetId },
    });
    expect(blocked.applied).toBe(false);
    expect(blocked.error).toBeTruthy();
    expect(listBacklinksForAsset(proj.projectId, asset.assetId)).toHaveLength(1);

    // 3. Deleting the setting_card automatically unbinds `closure_visual_asset_uses` (and backs up to Trash)
    const cardDelete = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'setting_card', id: 'char-lin' },
      forceHardConflicts: true,
    });
    expect(cardDelete.ok).toBe(true);
    expect(cardDelete.applied).toBe(true);
    expect(listUsesForSubject(proj.projectId, 'char-lin')).toHaveLength(0);
    expect(listBacklinksForAsset(proj.projectId, asset.assetId)).toHaveLength(0);

    // 4. Restoring from Trash restores the visual backlink cleanly!
    const restored = await restoreTrashEntry({
      projectPath: projectDir,
      opId: cardDelete.opId,
    });
    expect(restored.ok).toBe(true);
    expect(listUsesForSubject(proj.projectId, 'char-lin')).toHaveLength(1);
  });
});

describe('Wave 9B.2 · Polymorphic CharacterGraph Avatars (history stage + belief masquerade anti-spoiler + poster)', () => {
  it('resolves evolutionStage portraits in history mode (blocking future/author_only stages) and masquerade disguises in belief mode without leaking true face', () => {
    const stage1Sha = sha256('stage-1-novice');
    const stage2Sha = sha256('stage-2-awakened-future');
    const maskSha = sha256('mask-wandering-doctor');
    const trueSha = sha256('true-demon-lord');

    const studio: CharacterGraphAvatarStudio = {
      novelId: 'work-1',
      registryId: '00001',
      assertCurrent: () => {},
      readState: () => null,
      decodeImage: () => ({ mimeType: 'image/png', width: 512, height: 512 }),
    };
    const work = { signal: new AbortController().signal, read: <T>(fn: () => T) => fn() };

    const baseNode: GraphNode = {
      id: 'node-spy',
      assetCardId: 'char-spy',
      label: '沈砚',
      type: 'character',
      aliases: [],
      status: 'available',
      locked: false,
      qualificationKey: 'qk-1',
    };

    const spyCard: CharacterGraphAvatarSource['cards'][number] = {
      id: 'char-spy',
      type: 'character',
      name: '沈砚',
      evolutionStages: [
        {
          stageId: 'stage-novice',
          label: '初入江湖',
          status: 'active',
          effectiveFromChapterId: 'ch-1',
          visibility: 'public',
          source: 'author',
        },
        {
          stageId: 'stage-white-hair',
          label: '后期白发战损',
          status: 'active',
          effectiveFromChapterId: 'ch-20',
          visibility: 'public',
          source: 'author',
        },
      ],
      masqueradeIdentities: [
        {
          personaId: 'persona-doctor',
          codename: '游方郎中',
          layer: 'surface_mundane',
          isolationAnchors: [],
          knownByCharacterIds: ['char-ally'],
          status: 'tightly_hidden',
          plannedRevealEpisodeRef: 'ch-30',
        },
      ],
    };

    const bindings = [
      {
        targetKind: 'character-stage-portrait' as const,
        subjectId: 'char-spy',
        slot: 'stage-novice',
        stageId: 'stage-novice',
        assetId: 'vis-stage-1',
        version: 1,
        useRevision: 1,
        relativePath: 'assets/images/stage1.png',
        sha256: stage1Sha,
      },
      {
        targetKind: 'character-stage-portrait' as const,
        subjectId: 'char-spy',
        slot: 'stage-white-hair',
        stageId: 'stage-white-hair',
        assetId: 'vis-stage-2',
        version: 1,
        useRevision: 2,
        relativePath: 'assets/images/stage2.png',
        sha256: stage2Sha,
      },
      {
        targetKind: 'character-disguise-portrait' as const,
        subjectId: 'char-spy',
        slot: 'persona-doctor',
        personaId: 'persona-doctor',
        assetId: 'vis-mask',
        version: 1,
        useRevision: 3,
        relativePath: 'assets/images/mask.png',
        sha256: maskSha,
      },
      {
        targetKind: 'character-avatar' as const,
        subjectId: 'char-spy',
        slot: 'avatar',
        assetId: 'vis-true',
        version: 1,
        useRevision: 4,
        relativePath: 'assets/images/true.png',
        sha256: trueSha,
      },
    ];

    const chapterOrdinalById = { 'ch-1': 1, 'ch-5': 5, 'ch-20': 20, 'ch-30': 30 };

    // 1. History mode at ch-5 -> picks stage-novice, NEVER leaks ch-20 white-hair stage
    const historyEarly = readCharacterGraphAvatars(
      {
        context: {
          projectId: '00001',
          mode: 'history',
          horizonRef: 'h5',
          storyTimeRef: 't5',
          povRef: 'reader',
          sourceRevision: 'r1',
          projectionRevision: 'p1',
          semanticRevision: 1,
        },
        projectPath: projectDir,
        workId: 'work-1',
        cards: [spyCard],
        temporal: {
          storyOrdinal: 5,
          chapterId: 'ch-5',
          chapterOrdinalById,
          visualUses: bindings,
        },
      },
      [baseNode],
      studio,
      work,
    );
    expect(historyEarly.nodes[0]!.avatar?.assetId).toBe('vis-stage-1');
    expect(historyEarly.resolutions?.[0]?.stageId).toBe('stage-novice');

    // 2. Belief mode for uninformed POV (`char-stranger`) at ch-5 -> MUST show disguise portrait, NOT true avatar!
    const beliefBlind = readCharacterGraphAvatars(
      {
        context: {
          projectId: '00001',
          mode: 'belief',
          horizonRef: 'h5',
          storyTimeRef: 't5',
          povRef: 'char-stranger',
          sourceRevision: 'r1',
          projectionRevision: 'p1',
          semanticRevision: 1,
        },
        projectPath: projectDir,
        workId: 'work-1',
        cards: [spyCard],
        temporal: {
          storyOrdinal: 5,
          chapterId: 'ch-5',
          chapterOrdinalById,
          povCharacterId: 'char-stranger',
          visualUses: bindings,
        },
      },
      [baseNode],
      studio,
      work,
    );
    expect(beliefBlind.nodes[0]!.avatar?.assetId).toBe('vis-mask');
    expect(beliefBlind.resolutions?.[0]?.maskedForPov).toBe(true);
    expect(beliefBlind.resolutions?.[0]?.personaId).toBe('persona-doctor');

    // 3. Belief mode for uninformed POV when NO disguise portrait exists -> MUST suppress true avatar completely!
    const beliefNoMask = readCharacterGraphAvatars(
      {
        context: {
          projectId: '00001',
          mode: 'belief',
          horizonRef: 'h5',
          storyTimeRef: 't5',
          povRef: 'char-stranger',
          sourceRevision: 'r1',
          projectionRevision: 'p1',
          semanticRevision: 1,
        },
        projectPath: projectDir,
        workId: 'work-1',
        cards: [spyCard],
        temporal: {
          storyOrdinal: 5,
          chapterId: 'ch-5',
          chapterOrdinalById,
          povCharacterId: 'char-stranger',
          visualUses: bindings.filter((b) => b.targetKind !== 'character-disguise-portrait'),
        },
      },
      [baseNode],
      studio,
      work,
    );
    expect(beliefNoMask.nodes[0]!.avatar).toBeUndefined();
    expect(beliefNoMask.resolutions?.[0]?.sourceKind).toBe('suppressed_spoiler');
    expect(
      beliefNoMask.diagnostics.some((d) => d.code === 'avatar-masquerade-true-form-suppressed'),
    ).toBe(true);

    // 4. Belief mode for informed ally (`char-ally`) -> sees stage/true portrait!
    const beliefInformed = readCharacterGraphAvatars(
      {
        context: {
          projectId: '00001',
          mode: 'belief',
          horizonRef: 'h5',
          storyTimeRef: 't5',
          povRef: 'char-ally',
          sourceRevision: 'r1',
          projectionRevision: 'p1',
          semanticRevision: 1,
        },
        projectPath: projectDir,
        workId: 'work-1',
        cards: [spyCard],
        temporal: {
          storyOrdinal: 5,
          chapterId: 'ch-5',
          chapterOrdinalById,
          povCharacterId: 'char-ally',
          visualUses: bindings,
        },
      },
      [baseNode],
      studio,
      work,
    );
    expect(beliefInformed.nodes[0]!.avatar?.assetId).toBe('vis-stage-1');
    expect(beliefInformed.resolutions?.[0]?.maskedForPov).toBe(false);

    // 5. Poster metadata preserves masked & suppressed counts
    const posterMeta = buildCharacterGraphPosterMetadata({
      projectId: '00001',
      bookTitle: '暗流录',
      context: {
        projectId: '00001',
        mode: 'belief',
        horizonRef: 'h5',
        storyTimeRef: 't5',
        povRef: 'char-stranger',
        sourceRevision: 'r1',
        projectionRevision: 'p1',
        semanticRevision: 1,
      },
      nodes: beliefBlind.nodes,
      resolutions: beliefBlind.resolutions,
      povCharacterId: 'char-stranger',
    });
    expect(posterMeta.maskedCount).toBe(1);
    expect(posterMeta.avatarEntries[0]!.personaId).toBe('persona-doctor');
    expect(BUILTIN_COVER_PLATFORM_SAFE_AREAS).toHaveLength(4);
  });
});

describe('Wave 9B.2 · Packaging Config Guard (resources/visual-kb in extraResources, excluded from asar)', () => {
  it('configures all 4 electron-builder yml files to ship visual-kb outside asar without optional tools', () => {
    const shellRoot = path.resolve(__dirname, '..');
    for (const cfgFile of [
      'electron-builder.yml',
      'electron-builder.lite.yml',
      'electron-builder.portable.yml',
      'electron-builder.portable.lite.yml',
    ]) {
      const content = fs.readFileSync(path.join(shellRoot, cfgFile), 'utf8');
      expect(content, `${cfgFile} must exclude visual-kb from app.asar`).toContain(
        '"!resources/visual-kb/**"',
      );
      expect(content, `${cfgFile} must include visual-kb in extraResources`).toMatch(
        /from:\s*resources\/visual-kb\s*\r?\n\s*to:\s*visual-kb/,
      );
      expect(content).not.toContain('realesrgan');
      expect(content).not.toContain('auto_mosaics');
    }
    expect(Object.keys(VISUAL_STUDIO_IPC_CHANNELS).length).toBeGreaterThanOrEqual(45);
  });
});

describe('Wave 9B.2 · Abolished imageHandlers Bypass + Unified visualDirectorIpc Registration', () => {
  afterEach(() => {
    resetSharedVisualPipelineService();
    vi.clearAllMocks();
  });

  it('permanently removes gpt-image-1 / handleGenerateImage bypass and refuses direct generate/edit calls', async () => {
    const shellMainRoot = path.resolve(__dirname, '..', 'main');
    const imageHandlersSrc = fs.readFileSync(
      path.join(shellMainRoot, 'ipc', 'toolHandlers', 'imageHandlers.ts'),
      'utf8',
    );
    expect(imageHandlersSrc).not.toContain('gpt-image-1');
    expect(imageHandlersSrc).not.toContain('handleGenerateImage');

    // Static guard: ZERO dynamic `await import(` in executable code of all Batch 9B.2 shell main files
    const stripComments = (code: string) =>
      code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
    for (const rel of [
      'packages/storage-engine/src/db/visualRegistryRepository.ts',
      'packages/media-research/src/imageStudio/visualPipelineService.ts',
      'packages/media-research/src/imageStudio/visualPublishService.ts',
      'apps/desktop/client/shell/main/ipc/visualDirectorIpc.ts',
      'apps/desktop/client/shell/main/ipc/toolHandlers/imageHandlers.ts',
    ]) {
      const src = stripComments(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
      expect(src, `${rel} must not contain dynamic await import()`).not.toMatch(
        /await\s+import\s*\(/,
      );
    }

    const abort = new AbortController().signal;
    const genRes = await generateImageHandler({
      params: { prompt: 'unauthorized test image' },
      projectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(genRes.metadata?.ok).toBe(false);
    expect(genRes.metadata?.abolished).toBe(true);
    expect(genRes.metadata?.errorCode).toBe('DIRECT_IMAGE_BYPASS_ABOLISHED');
    expect(fs.existsSync(path.join(projectDir, 'assets', 'images', 'generation'))).toBe(false);

    const editRes = await editImageHandler({
      params: { prompt: 'unauthorized edit', imagePath: 'assets/images/nonexistent.png' },
      projectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(editRes.metadata?.ok).toBe(false);
    expect(editRes.metadata?.abolished).toBe(true);
    expect(editRes.metadata?.errorCode).toBe('DIRECT_IMAGE_BYPASS_ABOLISHED');
  });

  it('executes deterministic read-only assess_visual_opportunities and proposal-only propose_visual_generation', async () => {
    const abort = new AbortController().signal;
    const assessRes = await assessVisualOpportunitiesHandler({
      params: {
        projectId: 'proj-assess',
        policy: 'auto_propose',
        cadencePreset: 'balanced_webnovel',
        bookStyleKitLocked: true,
        bookMeta: { title: '玄渊录', genre: 'xianxia', coreSellingPoint: '剑气长河' },
        characters: [
          {
            cardId: 'char-hero',
            name: '顾清尘',
            tier: 'S',
            appearanceChapterCount: 18,
            graphDegree: 7,
          },
        ],
      },
      projectDir,
      sessionId: 'sess-assess',
      abort,
    });
    expect(assessRes.metadata?.ok).toBe(true);
    expect(assessRes.metadata?.readOnly).toBe(true);
    expect(assessRes.metadata?.executed).toBe(false);
    expect(assessRes.metadata?.llmTokensConsumed).toBe(0);
    const plan = assessRes.metadata?.plan as {
      executionOrder: string[];
      llmTokensConsumed: number;
    };
    expect(plan.llmTokensConsumed).toBe(0);
    expect(plan.executionOrder.length).toBeGreaterThan(0);

    const proposeRes = await proposeVisualGenerationHandler({
      params: {
        projectId: 'proj-assess',
        engine: 'novelai_v5_full',
        title: '顾清尘定妆三视图提案',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-hero',
        targetSlot: 'character_sheet',
        sampleCount: 1,
        maxImages: 2,
        estimatedAnlas: 0,
        stopAnlas: 1200,
        width: 1216,
        height: 832,
      },
      projectDir,
      sessionId: 'sess-assess',
      abort,
    });
    expect(proposeRes.metadata?.ok).toBe(true);
    expect(proposeRes.metadata?.executed).toBe(false);
    expect(proposeRes.metadata?.requiresAuthorConfirmation).toBe(true);
    const proposal = proposeRes.metadata?.proposal as {
      opStatus: string;
      authorActionId: string | null;
      stopAnlas: number;
      sourceOrigin: string;
    };
    expect(proposal.opStatus).toBe('awaiting_author_approval');
    expect(proposal.authorActionId).toBeNull();
    expect(proposal.stopAnlas).toBe(1200);
    expect(proposal.sourceOrigin).toBe('agent_tool');
    expect(fs.existsSync(path.join(projectDir, 'assets', 'images', 'generation'))).toBe(false);
  });

  it('registers 100% of VISUAL_STUDIO_IPC_CHANNELS (including all 9 #736 codex/visualDict channels) and cleans up on dispose', () => {
    const handleMock = vi.mocked(ipcMain.handle);
    const removeMock = vi.mocked(ipcMain.removeHandler);
    handleMock.mockClear();
    removeMock.mockClear();

    const dispose = registerVisualDirectorIpc({ profileDir: external.home });
    const expectedChannels = [
      ...Object.values(VISUAL_STUDIO_IPC_CHANNELS),
      'visual-studio:unbind-backlink',
      'visual-publish:tool-pick-path',
    ];
    const registered = handleMock.mock.calls.map(([ch]) => ch);

    expect(new Set(registered).size).toBe(expectedChannels.length);
    for (const ch of expectedChannels) {
      expect(registered, `missing IPC registration for ${ch}`).toContain(ch);
    }

    // Explicitly verify Addendum #736's 9 codex:* and visualDict:* channels
    for (const ch of [
      'codex:import-local',
      'codex:list-sources',
      'codex:toggle-source',
      'codex:remove-source',
      'visualDict:list-community-packs',
      'visualDict:install-community-pack',
      'visualDict:remove-community-pack',
      'visualDict:get-scope-prefs',
      'visualDict:set-scope-prefs',
    ]) {
      expect(registered).toContain(ch);
    }

    removeMock.mockClear();
    dispose();
    const removed = removeMock.mock.calls.map(([ch]) => ch);
    for (const ch of expectedChannels) {
      expect(removed).toContain(ch);
    }
  });

  it('roundtrips operationApproveAndRun over real IPC handlers: guards missing executor/provider without unknown lockup, persists generated assets, and trips stopAnlas breaker', async () => {
    const handleMock = vi.mocked(ipcMain.handle);
    const captureHandlers = () => {
      const handlers = new Map<
        string,
        (event: unknown, payload?: unknown) => Promise<unknown> | unknown
      >();
      for (const [channel, listener] of handleMock.mock.calls) {
        handlers.set(
          channel,
          listener as (event: unknown, payload?: unknown) => Promise<unknown> | unknown,
        );
      }
      return handlers;
    };

    const proj = ensureProject({
      name: 'IPC 批跑往返测试项目',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });

    const mainFrame = { isDestroyed: () => false };
    const subFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const subframeEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: subFrame,
    };

    // (a) Missing executor (`executeVisualPipelineItem: null`) fails fast with VISUAL_EXECUTOR_NOT_CONFIGURED (0 unknown jobs)
    {
      handleMock.mockClear();
      const pipeline = new VisualPipelineService();
      const dispose = registerVisualDirectorIpc({
        profileDir: external.home,
        pipelineService: pipeline,
        executeVisualPipelineItem: null,
      });
      const handlers = captureHandlers();
      const propose = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      const approveAndRun = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;
      const getQueue = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationQueue)!;

      await expect(propose(subframeEvent, { projectId: proj.projectId })).rejects.toThrow(
        'native IPC: untrusted-frame',
      );
      await expect(
        approveAndRun(subframeEvent, { proposalId: 'x', authorActionId: 'a' }),
      ).rejects.toThrow('native IPC: untrusted-frame');

      const proposal = (await propose(mainEvent, {
        projectId: proj.projectId,
        operationKind: 'batch_matrix',
        engine: 'novelai_v5_full',
        sourceOrigin: 'batch_planner',
        title: '缺执行器 IPC 拦截',
        targetSubjectKind: 'project',
        targetSubjectId: proj.projectId,
        targetSlot: 'batch_matrix',
        sampleCount: 2,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 100,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
      })) as { proposalId: string };

      await expect(
        approveAndRun(mainEvent, {
          proposalId: proposal.proposalId,
          authorActionId: 'author-ipc-no-exec-1',
          stopAnlas: 100,
        }),
      ).rejects.toMatchObject({
        name: 'VisualPipelineError',
        code: 'VISUAL_EXECUTOR_NOT_CONFIGURED',
      });

      const queue = (await getQueue(mainEvent, { projectId: proj.projectId })) as {
        proposals: Array<{ proposalId: string; opStatus: string }>;
        jobs: Array<{ opStatus: string }>;
      };
      expect(queue.jobs).toHaveLength(0);
      expect(queue.proposals[0]?.opStatus).toBe('awaiting_author_approval');
      dispose();
      pipeline.dispose();
    }

    // (b) Controlled executor with unconfigured image provider returns structured `failed` job (never TypeError / never `unknown`)
    {
      handleMock.mockClear();
      const pipeline = new VisualPipelineService();
      const unconfiguredExec = createControlledVisualPipelineExecutor({
        readModelConfig: () => ({ keys: [] }),
        resolveProjectPath: () => projectDir,
      });
      const dispose = registerVisualDirectorIpc({
        profileDir: external.home,
        pipelineService: pipeline,
        executeVisualPipelineItem: unconfiguredExec,
      });
      const handlers = captureHandlers();
      const propose = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      const approveAndRun = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;

      const proposal = (await propose(mainEvent, {
        projectId: proj.projectId,
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: '未配置生图密钥提示验证',
        compiledPrompt: '1girl, solo, silver hair, dusk portrait',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-lin',
        targetSlot: 'portrait',
        sampleCount: 2,
        maxImages: 2,
        estimatedAnlas: 0,
        stopAnlas: 50,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
      })) as { proposalId: string };

      const job = (await approveAndRun(mainEvent, {
        proposalId: proposal.proposalId,
        authorActionId: 'author-ipc-no-key-1',
        stopAnlas: 50,
      })) as {
        opStatus: string;
        unknownItems: number;
        errorCode: string | null;
        errorMessage: string | null;
      };

      expect(job.opStatus).toBe('failed');
      expect(job.unknownItems).toBe(0);
      expect(job.errorCode).toBe('VISUAL_PROVIDER_NOT_CONFIGURED');
      expect(job.errorMessage).toBeTruthy();
      dispose();
      pipeline.dispose();
    }

    // (c) Controlled executor with deterministic NovelAI stub advances items via IPC and writes assets back to disk + SQLite registry
    {
      handleMock.mockClear();
      const pipeline = new VisualPipelineService();
      let stubCallCount = 0;
      const controlledExec = createControlledVisualPipelineExecutor({
        readModelConfig: () => ({
          keys: [
            {
              id: 'nai-key-1',
              name: 'NovelAI Test',
              protocol: 'openai-compatible',
              baseUrl: 'https://image.novelai.invalid',
              apiKey: 'stub-test-token',
              models: [
                {
                  id: 'nai-diffusion-5-full',
                  alias: 'NovelAI V5 Full',
                  capability: 'image',
                  imageApi: 'novelai',
                  enabled: true,
                },
              ],
            },
          ],
        }),
        resolveProjectPath: () => projectDir,
        requestNovelAiImage: async (_model, request) => {
          stubCallCount += 1;
          expect(request.parameters.n_samples).toBe(1);
          return makeSyntheticPng(`ipc-roundtrip-item-${stubCallCount}`);
        },
      });

      const dispose = registerVisualDirectorIpc({
        profileDir: external.home,
        pipelineService: pipeline,
        executeVisualPipelineItem: controlledExec,
      });
      const handlers = captureHandlers();
      const propose = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      const approveAndRun = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;
      const assetsList = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetsList)!;

      const proposal = (await propose(mainEvent, {
        projectId: proj.projectId,
        operationKind: 'batch_matrix',
        engine: 'novelai_v5_full',
        sourceOrigin: 'batch_planner',
        title: '林晚照雨夜回眸',
        compiledPrompt: '1girl, hanfu, rainy night, looking back, cinematic lighting, masterpiece',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-lin',
        targetSlot: 'portrait',
        sampleCount: 2,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 100,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
      })) as { proposalId: string };

      const job = (await approveAndRun(mainEvent, {
        proposalId: proposal.proposalId,
        authorActionId: 'author-ipc-success-1',
        stopAnlas: 100,
        initialAnlas: 500,
      })) as {
        jobId: string;
        opStatus: string;
        completedItems: number;
        unknownItems: number;
        createdAssetIds: string[];
      };

      expect(stubCallCount).toBe(2);
      expect(job.opStatus).toBe('completed');
      expect(job.completedItems).toBe(2);
      expect(job.unknownItems).toBe(0);
      expect(job.createdAssetIds).toHaveLength(2);

      const listed = (await assetsList(mainEvent, { projectId: proj.projectId })) as {
        assets: Array<{ assetId: string; relativePath: string }>;
      };
      for (const createdId of job.createdAssetIds) {
        const found = listed.assets.find((a) => a.assetId === createdId);
        expect(found).toBeDefined();
        expect(fs.existsSync(path.join(projectDir, found!.relativePath))).toBe(true);
      }

      dispose();
      pipeline.dispose();
    }

    // (d) IPC roundtrip enforces off-by-one-safe `stopAnlas` hard circuit breaker before dispatching item 1
    {
      handleMock.mockClear();
      const pipeline = new VisualPipelineService();
      let currentAnlas = 120;
      const dispatchedIndices: number[] = [];
      const dispose = registerVisualDirectorIpc({
        profileDir: external.home,
        pipelineService: pipeline,
        readAnlasBalance: () => currentAnlas,
        executeVisualPipelineItem: async ({ itemIndex }) => {
          dispatchedIndices.push(itemIndex);
          currentAnlas -= 15;
          return {
            status: 'completed',
            assetId: `vis-ipc-breaker-${itemIndex}`,
            spentAnlas: 15,
            remainingAnlas: currentAnlas,
          };
        },
      });
      const handlers = captureHandlers();
      const propose = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      const approveAndRun = handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;

      const proposal = (await propose(mainEvent, {
        projectId: proj.projectId,
        operationKind: 'batch_covers',
        engine: 'novelai_v5_full',
        sourceOrigin: 'batch_planner',
        title: 'Anlas 硬熔断 IPC 往返验证',
        targetSubjectKind: 'project',
        targetSubjectId: proj.projectId,
        targetSlot: 'batch_covers',
        sampleCount: 3,
        maxImages: 5,
        estimatedAnlas: 45,
        stopAnlas: 100,
        opusFreeEligible: false,
        width: 1024,
        height: 1024,
      })) as { proposalId: string };

      const job = (await approveAndRun(mainEvent, {
        proposalId: proposal.proposalId,
        authorActionId: 'author-ipc-breaker-1',
        stopAnlas: 100,
      })) as {
        opStatus: string;
        errorCode: string | null;
        completedItems: number;
        unknownItems: number;
        lastObservedAnlas: number | null;
        createdAssetIds: string[];
      };

      expect(dispatchedIndices).toEqual([0]);
      expect(job.opStatus).toBe('stopped_by_anlas_limit');
      expect(job.errorCode).toBe('ANLAS_STOP_LIMIT_REACHED');
      expect(job.completedItems).toBe(1);
      expect(job.unknownItems).toBe(0);
      expect(job.lastObservedAnlas).toBe(105);
      expect(job.createdAssetIds).toEqual(['vis-ipc-breaker-0']);
      dispose();
      pipeline.dispose();
    }
  });
});
