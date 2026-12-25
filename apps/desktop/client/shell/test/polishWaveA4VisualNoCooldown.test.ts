import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SELECTABLE_NATURAL_LANGUAGE_TARGETS,
  SELECTABLE_VISUAL_GENERATION_MODELS,
  VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE,
  VISUAL_PROVIDER_ENGINE_CATALOG,
  VISUAL_STUDIO_IPC_CHANNELS,
  compiledNaturalLanguagePayloadSchema,
  coverRenderCompositeInputSchema,
  coverRenderCompositeResultSchema,
  isSelectableVisualProviderEngine,
  visualDictionaryScopePreferencesSchema,
  visualOperationProposalSchema,
  visualPipelineJobSchema,
  visualProviderEngineSchema,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  buildSyntheticPngWithTextChunks,
  imageOperationStartSchema,
} from '@closure/shared-contracts/server';

const env = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => env.home,
    default: { ...actual, homedir: () => env.home },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => env.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      env.handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => {
      env.handlers.delete(channel);
    },
  },
  safeStorage: { isEncryptionAvailable: () => false },
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 832, height: 1216 }),
    }),
  },
}));

import { closeDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import { getVisualAsset, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { resolveModel } from '../main/ipc/modelGatewayIpc';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  DEFAULT_IMAGE_INTERVAL,
  imageIntervalPreferences,
  imageOperationPacing,
  type ConnectionGateView,
  type EffectiveVisualPlan,
} from '../main/imageStudio/imageOperationPacing';
import { projectImageOperation } from '../main/imageStudio/imageOperationProjection';
import { assertNativeImageAnlasFloor } from '../main/imageStudio/imageOperationAnlasGuard';
import {
  clearImageConnectionUnknown,
  reserveImageConnection,
} from '../main/imageStudio/imageOperationConnection';
import {
  openVisualProfileDb,
  readScopePreferencesFromDb,
  writeScopePreferencesToDb,
} from '../main/imageStudio/visualProfileDb';
import { getScopePrefs } from '../main/imageStudio/communityDictionaryDownloader';
import {
  VisualModelNotImplementedError,
  assertVisualProviderEngineImplementedIn050,
  resolveConfiguredImageTargetStrict,
  validateAndResolveEditSource,
} from '../main/imageStudio/visualPipelineExecutionHelpers';
import {
  VisualPipelineService,
  resetSharedVisualPipelineService,
} from '../main/imageStudio/visualPipelineService';
import { compileHybridVisualPrompt } from '../main/imageStudio/hybridPromptCompiler';
import {
  buildCoverCompositeHtml,
  deriveCoverCleanBaseOutputPath,
} from '../main/imageStudio/visualCoverAndPosterRenderer';
import { imageSendWindow } from '../../ui/src/features/editor/visualAssets/visualAssetPolicy';
import { rmBestEffort } from './rmBestEffort';

const mainFrameEvent = (() => {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 77701, isDestroyed: () => false, mainFrame },
    senderFrame: mainFrame,
  };
})();

function makePng(tag: string): Buffer {
  return Buffer.from(
    buildSyntheticPngWithTextChunks(832, 1216, [
      { kind: 'tEXt', keyword: 'Software', text: 'ClosureTest' },
      { kind: 'tEXt', keyword: 'Description', text: tag },
    ]),
  );
}

const allowedRoots: string[] = [];

function makeTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(env.home, prefix));
  allowPath(dir);
  allowedRoots.push(dir);
  return dir;
}

beforeEach(() => {
  env.home = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-wave-a4-'));
  fs.mkdirSync(path.join(env.home, '.closure', 'data'), { recursive: true });
  env.handlers.clear();
  resetSharedVisualPipelineService();
});

afterEach(() => {
  resetSharedVisualPipelineService();
  for (const r of allowedRoots.splice(0)) revokePath(r);
  closeDb();
  resetSqliteVecState();
  vi.restoreAllMocks();
  if (env.home) rmBestEffort(env.home);
});

describe('Wave A4 · 1. Zero Artificial Image Cooldown + Billing/Safety Redlines Preserved', () => {
  const planA: EffectiveVisualPlan = {
    subject: 'heroine',
    scene: 'courtyard',
    purpose: 'portrait',
    composition: 'medium shot',
    outfit: 'blue coat',
    lighting: 'dusk',
    style: 'watercolor',
    references: 'none',
    operation: 'generate',
    detailChange: 'minor',
  };
  const planB: EffectiveVisualPlan = {
    ...planA,
    subject: 'antagonist',
    composition: 'wide shot',
    detailChange: 'major',
  };

  it('removes all artificial local cooldown/interval delays while ignoring legacy pacing preferences', () => {
    expect(DEFAULT_IMAGE_INTERVAL).toEqual({
      enabled: false,
      minor: 0,
      major: 0,
      'new-composition': 0,
    });
    expect(
      imageIntervalPreferences({
        enabled: true,
        minorSeconds: 5,
        majorSeconds: 30,
        newCompositionSeconds: 60,
      }),
    ).toEqual(DEFAULT_IMAGE_INTERVAL);

    const gate: ConnectionGateView = {
      connectionId: 'conn-no-cd',
      inFlight: false,
      unknownOutcome: false,
      cancelled: false,
      lastCompletedAt: 10_000,
      serviceState: 'ready',
      retryAt: null,
    };

    const legacyPrefs = { enabled: true, minor: 5_000, major: 30_000, 'new-composition': 60_000 };
    expect(imageSendWindow('conn-no-cd', gate, legacyPrefs, 'new-composition', 10_001)).toEqual({
      kind: 'ready',
    });
    const decision = imageOperationPacing({
      connectionId: 'conn-no-cd',
      reservation: { connectionId: 'conn-no-cd', kind: 'held' },
      gate,
      previous: planA,
      next: planB,
      preferences: legacyPrefs,
      now: 10_001,
    });
    expect(decision.window).toEqual({ kind: 'ready' });
    expect(decision.checkpoint).toMatchObject({
      phase: 'queued',
      remainingMs: 0,
      until: null,
      reason: null,
    });

    // Legacy payloads with old interval fields still deserialize cleanly without Zod errors
    const parsedLegacy = imageOperationStartSchema.safeParse({
      operationId: '10000000-0000-4000-8000-000000000099',
      workVersionId: 'ver-1',
      directionId: 'dir-1',
      target: {
        carrier: 'http',
        connectionId: 'conn-no-cd',
        configurationRevision: 'rev-1',
        modelId: 'nai-diffusion-5-full',
        executionIdentity: 'http-1',
      },
      source: {
        ref: {
          work: { namespace: 'project', workId: 'w1', registryId: '00001' },
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '1',
          contentHash: 'a'.repeat(64),
        },
        horizon: null,
        storyTime: null,
        viewpoint: null,
      },
      samples: 1,
      maxImages: 3,
      pacing: {
        enabled: true,
        minorSeconds: 5,
        majorSeconds: 30,
        newCompositionSeconds: 60,
        legacyExtra: 123,
      },
      purpose: 'portrait',
    });
    expect(parsedLegacy.success).toBe(true);

    // Projection never emits 'interval' phase or non-zero countdown even for legacy persisted checkpoints
    const view = projectImageOperation(
      { operationId: '10000000-0000-4000-8000-000000000099', conversationId: '1' },
      [
        {
          version: 1,
          packet: {
            purpose: 'image-operation',
            projectPath: 'C:/proj',
            projectId: 'w1',
            registryId: '00001',
            operationId: '10000000-0000-4000-8000-000000000099',
            actionId: 'act-1',
            source: parsedLegacy.data!.source,
            budget: null,
          },
          event: {
            kind: 'start',
            input: parsedLegacy.data!,
            step: {
              actionId: 'act-1',
              workVersionId: 'ver-1',
              directionId: 'dir-1',
              prompt: 'test',
              samples: 1,
            },
          },
        },
      ],
      [
        {
          taskId: '1',
          actionId: 'act-1',
          state: 'running',
          dispatched: false,
          preparing: false,
          pacing: {
            phase: 'interval',
            connectionId: 'conn-no-cd',
            change: 'new-composition',
            remainingMs: 59_000,
            until: Date.now() + 59_000,
            reason: null,
          },
        },
      ],
      {
        format: 1,
        revision: 1,
        workbench: { version: 2, tabs: [], activeTabId: '' },
        versions: [],
        media: [],
        uses: [],
      } as any,
    );
    expect(view.phase).toBe('queued');
    expect(view.pacing).toEqual({ phase: 'queued', remainingMs: 0, until: null, reason: null });
  });

  it('preserves single-connection mutual exclusion, unknownOutcome lock, stopAnlas hard floor, and single-dispatch non-retry', async () => {
    const connId = `conn-guard-${Date.now()}`;
    const first = reserveImageConnection(connId, { id: 1 });
    expect(first.kind).toBe('held');
    const secondWhileBusy = reserveImageConnection(connId, { id: 2 });
    expect(secondWhileBusy.kind).toBe('busy');
    if (first.kind === 'held') {
      first.finish('unknown', Date.now(), planA);
    }
    const blockedUnknown = reserveImageConnection(connId, { id: 3 });
    expect(blockedUnknown.kind).toBe('unknown');
    expect(
      imageOperationPacing({
        connectionId: connId,
        reservation: blockedUnknown,
        gate: blockedUnknown.gate,
        previous: planA,
        next: planB,
        now: Date.now(),
      }).window,
    ).toEqual({ kind: 'blocked', reason: 'unknown-outcome' });
    clearImageConnectionUnknown(connId, { reconciled: true, reason: 'test-cleanup' });

    // stopAnlas Fail-Closed guard remains active
    await expect(
      assertNativeImageAnlasFloor({
        stopAnlas: 200,
        estimatedCost: 20,
        phase: 'image-generate',
        readAnlasBalance: async () => 210,
      }),
    ).rejects.toThrow(/image-operation-stop-anlas-reached/);

    // VisualPipelineService single-dispatch (maxAttempts: 1) never auto-retries unknown outcomes
    const pipeline = new VisualPipelineService();
    const proposal = pipeline.proposeOperation({
      projectId: '00001',
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '单发不重试验证',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 10,
      stopAnlas: 50,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });
    let calls = 0;
    const job = await pipeline.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'auth-single-1',
      initialAnlas: 500,
      executeItem: async () => {
        calls += 1;
        throw new Error('socket-hangup-after-send');
      },
    });
    expect(calls).toBe(1);
    expect(job.opStatus).toBe('unknown');
    pipeline.dispose();
  });
});

describe('Wave A4 · 2. R18 Visual Studio Default Blur Shield = false (Explicit Toggle Preserved)', () => {
  it('defaults linkSafeVisualBlurShield to false in schema and fresh SQLite DB while preserving explicit opt-in', () => {
    const schemaDefault = visualDictionaryScopePreferencesSchema.parse({});
    expect(schemaDefault.linkSafeVisualBlurShield).toBe(false);
    expect(schemaDefault.includeLocalAdultRail).toBe(false);
    expect(getScopePrefs({ profileDir: env.home }).linkSafeVisualBlurShield).toBe(false);

    const handle = openVisualProfileDb(env.home);
    try {
      const fresh = readScopePreferencesFromDb(handle.db);
      expect(fresh.linkSafeVisualBlurShield).toBe(false);

      // Author can still explicitly enable and disable the blur shield
      const enabled = writeScopePreferencesToDb(handle.db, { linkSafeVisualBlurShield: true });
      expect(enabled.linkSafeVisualBlurShield).toBe(true);
      expect(readScopePreferencesFromDb(handle.db).linkSafeVisualBlurShield).toBe(true);

      const disabledAgain = writeScopePreferencesToDb(handle.db, {
        linkSafeVisualBlurShield: false,
      });
      expect(disabledAgain.linkSafeVisualBlurShield).toBe(false);
    } finally {
      handle.close();
    }
  });
});

describe('Wave A4 · 3. Batch Queue Keeps Gentle Pause (Wait for In-Flight Settlement)', () => {
  it('completes in-flight paid item cleanly before transitioning multi-item job to paused', async () => {
    const dir = makeTempProject('gentle-pause-');
    saveProject(dir, createEmptyProjectDocument('温和暂停测试书', 'novel') as any);
    const proj = ensureProject({
      name: '温和暂停测试书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    let releaseFirstItem!: () => void;
    const firstItemGate = new Promise<void>((resolve) => {
      releaseFirstItem = resolve;
    });
    let firstItemStarted!: () => void;
    const firstItemEntered = new Promise<void>((resolve) => {
      firstItemStarted = resolve;
    });
    const executed: number[] = [];

    const executeItem = async ({
      itemIndex,
      signal,
    }: {
      itemIndex: number;
      signal: AbortSignal;
    }) => {
      executed.push(itemIndex);
      if (itemIndex === 0) {
        firstItemStarted();
        await firstItemGate;
        // Gentle pause MUST NOT abort the in-flight item signal
        expect(signal.aborted).toBe(false);
      }
      return {
        status: 'completed' as const,
        assetId: `vis-gentle-${itemIndex}`,
        spentAnlas: 0,
        remainingAnlas: 500,
      };
    };

    const pipeline = new VisualPipelineService({
      defaultExecuteItem: executeItem,
      defaultReadAnlasBalance: () => 500,
    });

    const dispose = registerVisualDirectorIpc({
      profileDir: env.home,
      pipelineService: pipeline,
      executeVisualPipelineItem: executeItem,
      readAnlasBalance: () => 500,
    });
    try {
      const propose = env.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      const run = env.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;
      const control = env.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationControl)!;

      const prop = (await propose(mainFrameEvent, {
        projectId: proj.projectId,
        operationKind: 'batch_matrix',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: '批量温和暂停测试',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-1',
        targetSlot: 'portrait',
        sampleCount: 3,
        maxImages: 3,
        estimatedAnlas: 0,
        stopAnlas: 100,
        width: 832,
        height: 1216,
        compiledPrompt: '1girl, watercolor',
      })) as any;

      const runPromise = run(mainFrameEvent, {
        projectId: proj.projectId,
        proposalId: prop.proposalId,
        authorActionId: 'auth-gentle-1',
      }) as Promise<any>;

      await firstItemEntered;
      const activeJob = pipeline.listJobs(proj.projectId)[0]!;
      const pauseResp = (await control(mainFrameEvent, {
        action: 'pause',
        jobId: activeJob.jobId,
      })) as any;
      expect(pauseResp.jobId).toBe(activeJob.jobId);
      releaseFirstItem();

      const settled = await runPromise;
      expect(executed).toEqual([0]);
      expect(settled.opStatus).toBe('paused');
      expect(settled.completedItems).toBe(1);
      expect(settled.checkpointCursor).toBe(1);
    } finally {
      dispose();
      pipeline.dispose();
    }
  });
});

describe('Wave A4 · 4. Cover Studio Export Writeback to project.yaml:cover_image + nai_v5_native_text Dual Output', () => {
  it('writes relative cover path atomically to project.yaml:cover_image, honors setAsProjectCover=false, and emits dual cleanBase+titled files in nai_v5_native_text mode', async () => {
    const dir = makeTempProject('cover-writeback-');
    const initialDoc = createEmptyProjectDocument('封面双件测试书', 'novel');
    saveProject(dir, initialDoc as any);
    const proj = ensureProject({
      name: '封面双件测试书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    // Unit check: buildCoverCompositeHtml preserves default skip-overlay in nai_v5_native_text and honors forceHtmlTextOverlay=true
    const cleanHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: '星穹古卷',
      authorText: '青岚',
      subtitleText: '卷一',
      titleRenderMode: 'nai_v5_native_text',
    });
    expect(cleanHtml).not.toContain('<div class="title"');
    const forcedTitledHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: '星穹古卷',
      authorText: '青岚',
      subtitleText: '卷一',
      titleRenderMode: 'nai_v5_native_text',
      forceHtmlTextOverlay: true,
    });
    expect(forcedTitledHtml).toContain('<div class="title"');
    expect(forcedTitledHtml).toContain('星穹古卷');
    expect(deriveCoverCleanBaseOutputPath('/tmp/cover-a.png')).toBe('/tmp/cover-a-base.png');

    const renderCalls: Array<{ titleRenderMode?: string; forceHtmlTextOverlay?: boolean }> = [];
    const dispose = registerVisualDirectorIpc({
      profileDir: env.home,
      renderCoverCompositePng: (req) => {
        renderCalls.push({
          titleRenderMode: req.titleRenderMode,
          forceHtmlTextOverlay: req.forceHtmlTextOverlay,
        });
        return makePng(
          req.forceHtmlTextOverlay === false ? 'clean-base-bytes' : `titled:${req.titleText}`,
        );
      },
    });
    try {
      const coverRender = env.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.coverRenderComposite)!;

      // 1. Default export writes back project.yaml:cover_image and returns coverImageRelPath
      const res1 = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        titleText: '星穹古卷',
        authorText: '青岚',
        subtitleText: '卷一',
      })) as any;
      expect(res1.ok).toBe(true);
      expect(res1.projectCoverUpdated).toBe(true);
      expect(res1.coverImageRelPath).toBe(res1.relativePath);
      const docAfter1 = loadProject(dir)!;
      expect(docAfter1.meta.cover_image).toBe(res1.coverImageRelPath);
      expect(docAfter1.meta.version).toBeGreaterThan(initialDoc.meta.version);

      // 2. Explicit setAsProjectCover: false must NOT overwrite project.yaml:cover_image
      const versionBefore2 = docAfter1.meta.version;
      const res2 = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        titleText: '备用封面',
        setAsProjectCover: false,
      })) as any;
      expect(res2.ok).toBe(true);
      expect(res2.projectCoverUpdated).toBeUndefined();
      expect(res2.coverImageRelPath).toBeUndefined();
      const docAfter2 = loadProject(dir)!;
      expect(docAfter2.meta.cover_image).toBe(res1.coverImageRelPath);
      expect(docAfter2.meta.version).toBe(versionBefore2);

      // 3. nai_v5_native_text outputs BOTH clean base & titled composite files and exposes both clearly
      renderCalls.length = 0;
      const resDual = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        titleRenderMode: 'nai_v5_native_text',
        titleText: '原生排字双件',
        authorText: '青岚',
        subtitleText: '卷二',
      })) as any;
      expect(resDual.ok).toBe(true);
      expect(renderCalls).toEqual([
        { titleRenderMode: 'nai_v5_native_text', forceHtmlTextOverlay: true },
        { titleRenderMode: 'nai_v5_native_text', forceHtmlTextOverlay: false },
      ]);
      expect(resDual.cleanBaseOutputPath).toBeTruthy();
      expect(resDual.titledOutputPath).toBe(resDual.outputPath);
      expect(resDual.cleanBaseOutputPath).not.toBe(resDual.titledOutputPath);
      expect(fs.existsSync(resDual.cleanBaseOutputPath)).toBe(true);
      expect(fs.existsSync(resDual.titledOutputPath)).toBe(true);
      expect(resDual.cleanBaseAssetId).toBeTruthy();
      expect(resDual.titledAssetId).toBeTruthy();
      expect(resDual.cleanBaseAssetId).not.toBe(resDual.titledAssetId);
      expect(resDual.dualOutputs).toMatchObject({
        cleanBase: {
          outputPath: resDual.cleanBaseOutputPath,
          relativePath: resDual.cleanBaseRelativePath,
          assetId: resDual.cleanBaseAssetId,
        },
        titled: {
          outputPath: resDual.titledOutputPath,
          relativePath: resDual.titledRelativePath,
          assetId: resDual.titledAssetId,
        },
      });
      expect(getVisualAsset(proj.projectId, resDual.cleanBaseAssetId)?.relativePath).toBe(
        resDual.cleanBaseRelativePath,
      );
      expect(loadProject(dir)?.meta.cover_image).toBe(resDual.titledRelativePath);
      expect(resDual.coverImageRelPath).toBe(resDual.titledRelativePath);

      // Schema parity check (NIT #1): visual-director DTOs validate setAsProjectCover & dualOutputs cleanly
      expect(
        coverRenderCompositeInputSchema.parse({
          projectId: proj.projectId,
          setAsProjectCover: false,
        }).setAsProjectCover,
      ).toBe(false);
      const parsedDual = coverRenderCompositeResultSchema.parse(resDual);
      expect(parsedDual.projectCoverUpdated).toBe(true);
      expect(parsedDual.coverImageRelPath).toBe(resDual.titledRelativePath);
      expect(parsedDual.dualOutputs?.cleanBase.outputPath).toBe(resDual.cleanBaseOutputPath);
      expect(parsedDual.dualOutputs?.titled.outputPath).toBe(resDual.titledOutputPath);
    } finally {
      dispose();
    }
  });
});

describe('Wave A4 · 5. Hide & Block Unimplemented google_gemini_imagen_4 in 0.5.0', () => {
  it('excludes google_gemini_imagen_4 from 0.5.0 selectable lists while preserving readonly legacy deserialization and failing clearly on forced execution', async () => {
    expect(SELECTABLE_VISUAL_GENERATION_MODELS).not.toContain('google_gemini_imagen_4');
    expect(SELECTABLE_VISUAL_GENERATION_MODELS).toContain('novelai_v5_full');
    expect(SELECTABLE_VISUAL_GENERATION_MODELS).toContain('openai_gpt_image_1_5');
    expect(isSelectableVisualProviderEngine('google_gemini_imagen_4')).toBe(false);
    expect(isSelectableVisualProviderEngine('novelai_v5_full')).toBe(true);
    expect(SELECTABLE_NATURAL_LANGUAGE_TARGETS).toEqual(['openai_gpt_image_1_5']);

    const catalogEntry = VISUAL_PROVIDER_ENGINE_CATALOG.find(
      (e) => e.id === 'google_gemini_imagen_4',
    );
    expect(catalogEntry).toEqual({
      id: 'google_gemini_imagen_4',
      selectable: false,
      unimplementedErrorCode: VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE,
    });

    // Readonly legacy deserialization compatibility MUST remain intact
    expect(visualProviderEngineSchema.safeParse('google_gemini_imagen_4').success).toBe(true);
    expect(
      compiledNaturalLanguagePayloadSchema.safeParse({
        target: 'google_gemini_imagen_4',
        prompt: 'Legacy saved prompt',
      }).success,
    ).toBe(true);
    const legacyProposal = visualOperationProposalSchema.parse({
      proposalId: 'legacy-prop-gemini',
      projectId: '00001',
      operationKind: 'generate',
      engine: 'google_gemini_imagen_4',
      opStatus: 'awaiting_author_approval',
      authorActionId: null,
      sourceOrigin: 'author_ui',
      title: '旧记录兼容读取',
      targetSubjectKind: 'character',
      targetSubjectId: 'c1',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 17,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 1024,
      height: 1024,
      compiledPrompt: 'A serene mountain pavilion at dawn',
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
    });
    expect(legacyProposal.engine).toBe('google_gemini_imagen_4');
    expect(
      visualPipelineJobSchema.safeParse({
        jobId: 'legacy-job-gemini',
        proposalId: legacyProposal.proposalId,
        projectId: '00001',
        authorActionId: 'auth-legacy',
        operationKind: 'generate',
        engine: 'google_gemini_imagen_4',
        opStatus: 'paused',
        totalItems: 1,
        completedItems: 0,
        failedItems: 0,
        unknownItems: 0,
        maxImages: 1,
        estimatedAnlas: 17,
        spentAnlas: 0,
        stopAnlas: 100,
        lastObservedAnlas: 500,
        createdAssetIds: [],
        checkpointCursor: 0,
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:00:00.000Z',
      }).success,
    ).toBe(true);

    // Target resolution returns null even if a Gemini key is present (never dispatches or charges)
    const geminiConfig: ModelConfig = {
      keys: [
        {
          id: 'key-gemini',
          name: 'Google Gemini',
          protocol: 'openai-compatible',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'synthetic-gemini-key',
          models: [
            {
              id: 'imagen-4.0-generate-001',
              alias: 'Imagen 4',
              capability: 'image',
              enabled: true,
            },
          ],
        },
      ],
    };
    expect(
      resolveConfiguredImageTargetStrict('google_gemini_imagen_4', geminiConfig, resolveModel),
    ).toBeNull();

    // Helper guards reject cleanly with VISUAL_MODEL_NOT_IMPLEMENTED_IN_050
    expect(() => assertVisualProviderEngineImplementedIn050('google_gemini_imagen_4')).toThrow(
      VisualModelNotImplementedError,
    );
    try {
      assertVisualProviderEngineImplementedIn050('google_gemini_imagen_4');
    } catch (err) {
      expect((err as VisualModelNotImplementedError).code).toBe(
        VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE,
      );
      expect((err as Error).message).toContain(VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE);
    }

    const editValidation = validateAndResolveEditSource({
      proposal: legacyProposal,
      projectPath: env.home,
    });
    expect(editValidation.ok).toBe(false);
    if (!editValidation.ok) {
      expect(editValidation.reason).toContain(VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE);
    }

    // Compiler does not crash on legacy engine preview and emits explicit 0.5.0 warning diagnostic
    const compiled = compileHybridVisualPrompt(
      {
        irVersion: 1,
        subjectCountTags: ['1girl'],
        cameraAndCompositionTags: ['upper body'],
        artistMix: [],
        environmentTags: ['bamboo forest'],
        spatialAndLightingNlu: ['soft morning mist'],
        atmosphereTags: ['serene'],
        characters: [],
        textOverlays: [],
        globalNegativeTags: [],
        antiHanfuDriftUc: false,
      },
      { engine: 'google_gemini_imagen_4' },
    );
    expect(compiled.diagnostics.some((d) => d.code === 'visual_model_not_implemented_in_050')).toBe(
      true,
    );

    // Forced execution via visualDirectorIpc fails immediately with VISUAL_MODEL_NOT_IMPLEMENTED_IN_050 & 0 dispatches
    const dir = makeTempProject('imagen4-block-');
    saveProject(dir, createEmptyProjectDocument('禁选模型测试书', 'novel') as any);
    const proj = ensureProject({
      name: '禁选模型测试书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });
    const executeSpy = vi.fn();
    const pipeline = new VisualPipelineService({ defaultExecuteItem: executeSpy });
    const dispose = registerVisualDirectorIpc({ profileDir: env.home, pipelineService: pipeline });
    try {
      const propose = env.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      await expect(
        Promise.resolve().then(() =>
          propose(mainFrameEvent, {
            projectId: proj.projectId,
            projectPath: dir,
            operationKind: 'generate',
            engine: 'google_gemini_imagen_4',
            sourceOrigin: 'author_ui',
            title: '强行下发 Imagen 4',
            targetSubjectKind: 'character',
            targetSubjectId: 'c1',
            targetSlot: 'portrait',
            sampleCount: 1,
            maxImages: 1,
            estimatedAnlas: 17,
            stopAnlas: 100,
            width: 1024,
            height: 1024,
            compiledPrompt: '1girl, portrait',
          }),
        ),
      ).rejects.toMatchObject({ code: VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE });
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      dispose();
      pipeline.dispose();
    }
  });
});
