/** Unified Visual Pipeline Service & on-demand local visual tool downloader. */
import { createHash, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  generateImage,
  mapAspectDimensionsForProvider,
  requestNovelAiImageBytes,
} from '@closure/model-protocols';
import { PRECISE_REFERENCE_ANLAS_COST } from '@closure/novelai-core/preciseReference';
import {
  imageGenerationResponseSchema,
  visualOperationProposalSchema,
  visualPipelineJobSchema,
  type ImageGenerationRequest,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
  type VisualOperationProposal,
  type VisualPipelineJob,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { isDbOpen } from '@closure/storage-engine/db';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  getVisualAsset,
  recordVisualDerivation,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { createSsrfGuardedImageDownloadFetch } from '@closure/shell-core/net/systemFetch';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { assertRefLocalForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { parseNovelAiImageResponse } from './novelAiImageResponse';
import { evaluateOpusZeroAnlas } from './hybridPromptCompiler';
import { VisualPipelineError } from './optionalLocalVisualTools';
export {
  VisualPipelineError,
  OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG,
  OPTIONAL_LOCAL_VISUAL_TOOL_MAX_BYTES,
  OPTIONAL_LOCAL_VISUAL_TOOL_REDIRECT_DOMAINS,
  DEFAULT_AUTO_MOSAICS_HOOK_CONFIG,
  OptionalLocalVisualToolManager,
  readAutoMosaicsExternalHookConfig,
  saveAutoMosaicsExternalHookConfig,
  type AutoMosaicsExternalHookConfig,
  type DownloadOptionalLocalToolOptions,
  type OptionalLocalToolDownloadProgress,
  type OptionalLocalVisualToolPolicy,
  type TrustedVisualToolManifestOverride,
  type VisualToolFetchImpl,
} from './optionalLocalVisualTools';
import {
  buildNovelAiDispatchRequest,
  estimateNextItemAnlasCost,
  extractProposalDispatchExtras,
  finalizeNovelAiInpaintComposite,
  resolveConfirmedOpusSubscription,
  resolveConfiguredImageTargetStrict,
  resolveGeneratedAssetRatingScope,
  resolveNonNovelAiPromptText,
  UNSUPPORTED_PIPELINE_OPERATION_KINDS,
  validateAndResolveEditSource,
  type VisualCharCaptionSpec,
  type VisualOutpaintEdges,
  type VisualProposalDispatchExtras,
} from './visualPipelineExecutionHelpers';
export type {
  VisualCharCaptionSpec,
  VisualOutpaintEdges,
  VisualProposalDispatchExtras,
} from './visualPipelineExecutionHelpers';
import type { AnlasBalanceReadResult } from './anlasBalanceReader';
export {
  createNovelAiAnlasBalanceReader,
  parseNovelAiSubscriptionResponse,
  NOVELAI_OFFICIAL_SUBSCRIPTION_API_ORIGIN,
  NOVELAI_SUBSCRIPTION_ENDPOINT_PATH,
  type AnlasBalanceReadResult,
  type AnlasBalanceUnknownReason,
  type NovelAiAnlasBalanceReader,
  type NovelAiAnlasBalanceReaderOptions,
} from './anlasBalanceReader';

export interface VisualPipelineItemDispatchContext {
  readonly job: VisualPipelineJob;
  readonly proposal: VisualOperationProposal;
  readonly itemIndex: number;
  readonly signal: AbortSignal;
  readonly extras?: VisualProposalDispatchExtras | null;
  readonly isDisposed?: () => boolean;
}

export type VisualPipelineItemDispatchOutcome =
  | {
      readonly status: 'completed';
      readonly assetId: string;
      readonly spentAnlas?: number;
      readonly remainingAnlas?: number | null;
    }
  | {
      readonly status: 'failed';
      readonly errorCode?: string;
      readonly errorMessage: string;
      readonly remainingAnlas?: number | null;
    }
  | {
      readonly status: 'unknown';
      readonly errorCode?: string;
      readonly errorMessage: string;
      readonly remainingAnlas?: number | null;
    };

export type VisualPipelineItemExecutor = (
  ctx: VisualPipelineItemDispatchContext,
) => Promise<VisualPipelineItemDispatchOutcome>;

export type VisualPipelineAnlasReadValue = number | null | AnlasBalanceReadResult;

export type VisualPipelineAnlasReader = (opts?: {
  readonly signal?: AbortSignal;
  readonly engine?: VisualProviderEngine;
}) => Promise<VisualPipelineAnlasReadValue> | VisualPipelineAnlasReadValue;

export interface VisualPipelineAnlasLedgerEntry {
  readonly itemIndex: number;
  readonly assetId: string;
  readonly preBalance: number | null;
  readonly postBalance: number | null;
  readonly estimatedSpent: number;
  readonly reconciledSpent: number;
  readonly verified: boolean;
  readonly observedAt: string;
}

const PREFLIGHT_PROVIDER_CHECK = Symbol('visualPipelinePreflightProviderCheck');

type VisualPipelineExecutorWithPreflight = VisualPipelineItemExecutor & {
  [PREFLIGHT_PROVIDER_CHECK]?: (
    proposal: VisualOperationProposal,
    extras?: VisualProposalDispatchExtras | null,
  ) => void;
};

type NormalizedAnlasSnapshot =
  | { readonly status: 'ok'; readonly balance: number }
  | { readonly status: 'unknown'; readonly reason: string; readonly detail: string };

function normalizeAnlasReadValue(
  raw: VisualPipelineAnlasReadValue | undefined,
): NormalizedAnlasSnapshot {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return { status: 'ok', balance: Math.floor(raw) };
  }
  if (raw && typeof raw === 'object' && 'status' in raw) {
    if (
      raw.status === 'ok' &&
      typeof raw.balance === 'number' &&
      Number.isFinite(raw.balance) &&
      raw.balance >= 0
    ) {
      return { status: 'ok', balance: Math.floor(raw.balance) };
    }
    if (raw.status === 'unknown') {
      return { status: 'unknown', reason: raw.reason, detail: raw.detail };
    }
  }
  return {
    status: 'unknown',
    reason: 'balance-unavailable',
    detail: '未能读取有效 Anlas 余额快照。',
  };
}

export interface ApproveAndRunVisualOperationInput {
  readonly proposalId: string;
  readonly authorActionId: string;
  readonly stopAnlas?: number;
  readonly initialAnlas?: number | null;
  readonly readAnlasBalance?: VisualPipelineAnlasReader;
  readonly executeItem?: VisualPipelineItemExecutor;
  readonly onProgress?: (job: VisualPipelineJob) => void;
  readonly signal?: AbortSignal;
}

export interface ResumeVisualPipelineJobInput {
  readonly jobId: string;
  readonly authorActionId?: string;
  readonly stopAnlas?: number;
  readonly readAnlasBalance?: VisualPipelineAnlasReader;
  readonly executeItem?: VisualPipelineItemExecutor;
  readonly onProgress?: (job: VisualPipelineJob) => void;
  readonly signal?: AbortSignal;
}

export type VisualPipelineControlAction =
  | { action: 'pause'; jobId: string }
  | { action: 'stop'; jobId: string }
  | { action: 'cancel'; jobId: string }
  | {
      action: 'reconcile';
      jobId: string;
      resolution: 'completed' | 'failed' | 'cancelled';
      recoveredAssetId?: string;
    };

export interface VisualPipelineServiceOptions {
  readonly defaultExecuteItem?: VisualPipelineItemExecutor;
  readonly defaultReadAnlasBalance?: VisualPipelineAnlasReader;
  readonly stateFilePath?: string;
}

export interface ControlledVisualPipelineExecutorDeps {
  readonly readModelConfig?: () => ModelConfig;
  readonly resolveModelRef?: (ref: ModelRef, config: ModelConfig) => ResolvedModel;
  readonly requestNovelAiImage?: typeof requestNovelAiImageBytes;
  readonly requestOpenAiImage?: typeof generateImage;
  readonly resolveProjectPath?: (projectId: string) => string | null;
  readonly resolveAsset?: (
    projectId: string,
    assetId: string,
  ) => import('@closure/shared-contracts').VisualAssetRecord | null;
  readonly resolveRatingTrack?: typeof import('@closure/shell-core/core/showcaseExecutionPolicy').resolveProjectEffectiveRatingTrack;
  readonly resourcesPath?: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_PIPELINE_NEGATIVE_UC =
  'lowres, artistic error, worst quality, bad quality, jpeg artifacts, bad anatomy, bad hands, watermark, logo';

function readPngDimensionsSafe(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

export function estimateVisualProposalCost(input: {
  engine: VisualProviderEngine;
  width: number;
  height: number;
  steps?: number;
  sampleCount: number;
  itemPrompts?: VisualOperationProposal['itemPrompts'];
  hasCref?: boolean;
  preciseRefCount?: number;
  vibeCount?: number;
  uncachedVibeCount?: number;
  confirmedOpusTier?: boolean;
}): { estimatedAnlas: number; opusFreeEligible: boolean } {
  const sampleCount = Math.max(1, Math.floor(input.sampleCount));
  const defaultSteps = Math.max(1, Math.floor(input.steps ?? 28));
  const isNovelAi = typeof input.engine === 'string' && input.engine.startsWith('novelai_');
  const preciseExtraPerImage =
    Math.max(0, Math.floor(input.preciseRefCount ?? 0)) * PRECISE_REFERENCE_ANLAS_COST;
  const legacyHasCref = preciseExtraPerImage > 0 ? false : Boolean(input.hasCref);

  if (isNovelAi) {
    const confirmedOpusTier = resolveConfirmedOpusSubscription(input.confirmedOpusTier);
    if (Array.isArray(input.itemPrompts) && input.itemPrompts.length > 0) {
      let totalAnlas = 0;
      let allOpusFree = true;
      for (let i = 0; i < sampleCount; i++) {
        const item = input.itemPrompts[i];
        const audit = evaluateOpusZeroAnlas({
          width: item?.width ?? input.width,
          height: item?.height ?? input.height,
          steps: item?.steps ?? defaultSteps,
          hasCref: legacyHasCref,
          vibeCount: input.vibeCount,
          uncachedVibeCount: i === 0 ? input.uncachedVibeCount : 0,
          sampleCount: 1,
          confirmedOpusTier,
        });
        totalAnlas += audit.estimatedAnlas + preciseExtraPerImage;
        if (!audit.opusZeroAnlas || preciseExtraPerImage > 0) allOpusFree = false;
      }
      return { estimatedAnlas: totalAnlas, opusFreeEligible: allOpusFree };
    }
    const audit = evaluateOpusZeroAnlas({
      width: input.width,
      height: input.height,
      steps: defaultSteps,
      hasCref: legacyHasCref,
      vibeCount: input.vibeCount,
      uncachedVibeCount: input.uncachedVibeCount,
      sampleCount,
      confirmedOpusTier,
    });
    return {
      estimatedAnlas: audit.estimatedAnlas + preciseExtraPerImage * sampleCount,
      opusFreeEligible: audit.opusZeroAnlas && preciseExtraPerImage === 0,
    };
  }

  const areaFactor = Math.max(1, (input.width * input.height) / 1_048_576);
  const perItemCost = Math.max(10, Math.ceil(17 * areaFactor));
  return { estimatedAnlas: perItemCost * sampleCount, opusFreeEligible: false };
}

export interface ResolvedVisualItemDispatchPrompt {
  promptText: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps?: number;
  cfgScale: number;
  sampler: string;
}

/**
 * P0-10 Fail-Closed prompt resolver:
 * Strictly consumes per-item `itemPrompts[itemIndex].compiledPrompt` or proposal-level
 * `compiledPrompt` (compiled English / Danbooru tags). NEVER falls back to Chinese UI titles
 * (`proposal.title` / `proposal.rationaleZh`) so paid remote image calls cannot burn credits
 * on raw UI headings.
 */
export function resolveProposalItemPrompt(
  proposal: VisualOperationProposal,
  itemIndex: number,
): ResolvedVisualItemDispatchPrompt {
  const itemSpec = proposal.itemPrompts?.[itemIndex];
  const itemPrompt =
    typeof itemSpec?.compiledPrompt === 'string' ? itemSpec.compiledPrompt.trim() : '';
  const basePrompt =
    typeof proposal.compiledPrompt === 'string' ? proposal.compiledPrompt.trim() : '';
  const promptText = (itemPrompt || basePrompt).slice(0, 16000);
  if (!promptText) {
    throw new VisualPipelineError(
      'VISUAL_PIPELINE_INVALID_PROMPT',
      `生图提案「${proposal.title}」第 ${itemIndex + 1} 项缺少有效编译提示词（compiledPrompt / itemPrompts），已按 Fail-Closed 拒绝向远端生图服务发包，请先完成提示词编译。`,
    );
  }
  const itemNeg =
    typeof itemSpec?.negativePrompt === 'string' ? itemSpec.negativePrompt.trim() : '';
  const baseNeg = typeof proposal.negativePrompt === 'string' ? proposal.negativePrompt.trim() : '';
  const negativePrompt = (itemNeg || baseNeg || DEFAULT_PIPELINE_NEGATIVE_UC).slice(0, 8000);
  return {
    promptText,
    negativePrompt,
    width: itemSpec?.width ?? proposal.width,
    height: itemSpec?.height ?? proposal.height,
    steps: itemSpec?.steps ?? proposal.steps,
    cfgScale: proposal.cfgScale ?? 5.5,
    sampler: proposal.sampler ?? 'k_euler_ancestral',
  };
}

/**
 * Controlled main-process item executor for Wave 9B Visual Pipeline runs.
 *
 * Pre-dispatch invariants:
 * - Verifies explicit `authorActionId` and non-aborted signal.
 * - Resolves an admitted enabled image model + API key from disk config BEFORE any remote call.
 * - Resolves the project directory BEFORE any remote call so we never pay for an unsaveable image.
 * - Missing provider key / model / project path raises `VisualPipelineError('VISUAL_PROVIDER_NOT_CONFIGURED')`
 *   so `approveAndRun` reports a clean structured failure rather than `TypeError` or `unknown` lockup.
 *
 * Dispatch & writeback invariants:
 * - Uses single-dispatch transport (`imageAttemptPolicy: 'single-dispatch'`).
 * - Writes generated bytes atomically inside `<projectPath>/assets/images/visual-pipeline/` with
 *   `assertWithinProject` guard and indexes the asset in `closure_visual_assets`.
 */
export function createControlledVisualPipelineExecutor(
  deps: ControlledVisualPipelineExecutorDeps = {},
): VisualPipelineItemExecutor {
  const readConfig = deps.readModelConfig ?? readModelConfigFromDisk;
  const resolveModelRef = deps.resolveModelRef ?? resolveModel;
  const requestNovelAi = deps.requestNovelAiImage ?? requestNovelAiImageBytes;
  const requestOpenAi = deps.requestOpenAiImage ?? generateImage;
  const guardedImageFetch = createSsrfGuardedImageDownloadFetch();
  const resolveProjectPath = (
    projectId: string,
    opts?: { requireDbOpen?: boolean },
  ): string | null => {
    if (deps.resolveProjectPath) {
      const overridden = deps.resolveProjectPath(projectId);
      if (!overridden || !overridden.trim()) return null;
      if (isDbOpen()) {
        try {
          const rec = getProjectById(projectId);
          if (rec?.deletedAt) return null;
        } catch {
          // Isolated test without projects table
        }
      }
      return path.resolve(overridden);
    }
    if (opts?.requireDbOpen && !isDbOpen()) return null;
    try {
      const rec = getProjectById(projectId);
      if (!rec || rec.deletedAt) return null;
      return rec.path && rec.path.trim().length > 0 ? path.resolve(rec.path) : null;
    } catch {
      return null;
    }
  };

  const validateConfiguredBeforeDispatch = (
    proposal: VisualOperationProposal,
  ): {
    target: { resolved: ResolvedModel; imageApi?: 'novelai' };
    projectPath: string;
  } => {
    let config: ModelConfig;
    try {
      config = readConfig();
    } catch (err) {
      throw new VisualPipelineError(
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        `无法读取模型配置，请先在设置中配置生图供应商与密钥：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const projectPath = resolveProjectPath(proposal.projectId);
    if (!projectPath || !fs.existsSync(projectPath)) {
      throw new VisualPipelineError(
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        `未找到有效项目目录或项目已删除（projectId=${proposal.projectId}），已阻止生图远端调用以避免无效扣费。`,
      );
    }
    const target = resolveConfiguredImageTargetStrict(
      proposal.engine,
      config,
      resolveModelRef,
      projectPath,
    );
    if (!target) {
      throw new VisualPipelineError(
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        `未配置可用的生图模型或供应商密钥（目标引擎：${proposal.engine}），已按 Fail-Closed 拒绝跨供应商回退，请先配置对应引擎连接与 API Key。`,
      );
    }
    assertRefLocalForProject(
      projectPath,
      config,
      { keyId: target.resolved.keyId, modelId: target.resolved.modelId },
      'image',
    );
    return { target, projectPath };
  };

  const assertProposalSupportedByExecutor = (
    proposal: VisualOperationProposal,
    projectPath: string,
    target?: { resolved: ResolvedModel; imageApi?: 'novelai' },
    extras?: VisualProposalDispatchExtras | null,
  ) => {
    if (proposal.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_UNSUPPORTED_OPERATION',
        '示范书只读沙盒（00000）禁止执行付费生图操作。',
      );
    }
    const validated = validateAndResolveEditSource({
      proposal,
      projectPath,
      targetImageApi: target?.imageApi,
      targetModelId: target?.resolved.modelId,
      extras,
      resolveAsset: deps.resolveAsset,
    });
    if (!validated.ok) {
      throw new VisualPipelineError('VISUAL_PIPELINE_UNSUPPORTED_OPERATION', validated.reason);
    }
    return validated.edit;
  };

  const lookupAssetSafe = (projectId: string, assetId: string) => {
    if (deps.resolveAsset) return deps.resolveAsset(projectId, assetId);
    try {
      return getVisualAsset(projectId, assetId);
    } catch {
      return null;
    }
  };

  const executor: VisualPipelineExecutorWithPreflight = async (
    ctx: VisualPipelineItemDispatchContext,
  ): Promise<VisualPipelineItemDispatchOutcome> => {
    if (!ctx.job.authorActionId || !ctx.job.authorActionId.trim())
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_AUTHOR_ACTION_REQUIRED',
        'Visual pipeline dispatch requires a verified non-empty authorActionId.',
      );
    if (ctx.signal.aborted || ctx.isDisposed?.())
      return {
        status: 'failed',
        errorCode: ctx.isDisposed?.() ? 'VISUAL_PIPELINE_DISPOSED' : 'STOPPED_BY_AUTHOR',
        errorMessage: 'Visual pipeline item aborted before dispatch.',
      };

    const { target, projectPath } = validateConfiguredBeforeDispatch(ctx.proposal);
    const edit = assertProposalSupportedByExecutor(ctx.proposal, projectPath, target, ctx.extras);
    const explicitParentAsset =
      edit?.sourceAsset ??
      (ctx.extras?.parentAssetId
        ? lookupAssetSafe(ctx.proposal.projectId, ctx.extras.parentAssetId)
        : null);
    const resolvedPrompt = resolveProposalItemPrompt(ctx.proposal, ctx.itemIndex);
    const ratingDecision = resolveGeneratedAssetRatingScope({
      projectPath,
      requestedRatingScope: ctx.extras?.ratingScope,
      targetChapterId: ctx.extras?.targetChapterId,
      targetEpisodeId: ctx.extras?.targetEpisodeId,
      parentAsset: explicitParentAsset,
      promptCheck: {
        title: ctx.proposal.title,
        compiledPrompt: resolvedPrompt.promptText,
        naturalLanguagePrompt: ctx.extras?.naturalLanguagePrompt,
        charCaptions: ctx.extras?.charCaptions,
      },
      resolveRatingTrack: deps.resolveRatingTrack,
    });
    if (!ratingDecision.ok)
      throw new VisualPipelineError('VISUAL_PIPELINE_UNSUPPORTED_OPERATION', ratingDecision.reason);
    const seed =
      typeof ctx.proposal.seed === 'number' && Number.isFinite(ctx.proposal.seed)
        ? (Math.floor(ctx.proposal.seed) + ctx.itemIndex) >>> 0
        : randomInt(0, 0x100000000);
    const callCtx = {
      signal: ctx.signal,
      callId: `${ctx.job.jobId}:${ctx.itemIndex}`,
      taskType: 'image-gen' as const,
      sessionId: ctx.job.jobId,
      imageAttemptPolicy: 'single-dispatch' as const,
      imageFetch: guardedImageFetch,
    };

    let response;
    let inpaintContext: Awaited<ReturnType<typeof buildNovelAiDispatchRequest>>['inpaintContext'];
    let usedSteps: number | null = resolvedPrompt.steps ?? null;
    let usedModelId: string = target.resolved.modelId;
    if (target.imageApi === 'novelai') {
      const isMedium = /-medium$/.test(target.resolved.modelId);
      const isLegacyV4 =
        target.resolved.modelId.startsWith('nai-diffusion-4-') &&
        !target.resolved.modelId.startsWith('nai-diffusion-4-5-');
      const effectiveSteps = resolvedPrompt.steps ?? (isMedium ? 14 : 28);
      usedSteps = effectiveSteps;
      let built;
      try {
        built = await buildNovelAiDispatchRequest({
          modelId: target.resolved.modelId,
          promptText: resolvedPrompt.promptText,
          negativePrompt: resolvedPrompt.negativePrompt,
          width: resolvedPrompt.width,
          height: resolvedPrompt.height,
          steps: effectiveSteps,
          cfgScale: resolvedPrompt.cfgScale,
          sampler: resolvedPrompt.sampler,
          seed,
          isLegacyV4,
          extras: ctx.extras,
          edit,
          projectId: ctx.proposal.projectId,
          projectPath,
          allowAdult: ratingDecision.allowAdult,
          resourcesPath: deps.resourcesPath,
          resolveAsset: deps.resolveAsset,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('VISUAL_PIPELINE_UNSUPPORTED_OPERATION')) {
          throw new VisualPipelineError('VISUAL_PIPELINE_UNSUPPORTED_OPERATION', msg);
        }
        throw err;
      }
      inpaintContext = built.inpaintContext;
      usedModelId = built.wireRequest.model;
      const targetForWire =
        built.wireRequest.model !== target.resolved.modelId
          ? { ...target.resolved, modelId: built.wireRequest.model }
          : target.resolved;
      const naiBytes = await requestNovelAi(targetForWire, built.wireRequest, callCtx);
      response = await parseNovelAiImageResponse(Buffer.from(naiBytes), built.wireRequest.model, 1);
    } else {
      const openAiPrompt = resolveNonNovelAiPromptText(resolvedPrompt.promptText, ctx.extras);
      const mappedSize =
        ctx.proposal.engine === 'openai_gpt_image_1_5'
          ? mapAspectDimensionsForProvider(resolvedPrompt.width, resolvedPrompt.height).openaiSize
          : `${resolvedPrompt.width}x${resolvedPrompt.height}`;
      const req: ImageGenerationRequest = {
        model: target.resolved.modelId,
        prompt: openAiPrompt,
        n: 1,
        size: mappedSize,
        ...(edit?.kind === 'img2img'
          ? {
              image: {
                b64Json: edit.sourceBytes.toString('base64'),
                mimeType: edit.sourceAsset.mimeType,
              },
            }
          : {}),
      };
      response = imageGenerationResponseSchema.parse(
        await requestOpenAi(target.resolved, req, callCtx),
      );
    }

    const firstImage = response.images[0];
    if (!firstImage?.b64Json) {
      return {
        status: 'failed',
        errorCode: 'VISUAL_PROVIDER_EMPTY_RESPONSE',
        errorMessage: 'Image provider returned no base64 image payload.',
      };
    }

    let bytes: Buffer = Buffer.from(firstImage.b64Json, 'base64');
    let mimeType: 'image/png' | 'image/jpeg' | 'image/webp' =
      firstImage.mimeType === 'image/jpeg' || firstImage.mimeType === 'image/webp'
        ? firstImage.mimeType
        : 'image/png';
    let finalDims = mimeType === 'image/png' ? readPngDimensionsSafe(bytes) : null;
    if (inpaintContext) {
      const composited = await finalizeNovelAiInpaintComposite(bytes, inpaintContext);
      bytes = composited.bytes;
      mimeType = composited.mimeType;
      finalDims = { width: composited.width, height: composited.height };
    }
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
    const safeJobSegment = ctx.job.jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const relativePath = `assets/images/visual-pipeline/${safeJobSegment}-${String(ctx.itemIndex + 1).padStart(3, '0')}.${ext}`;
    const targetAbs = path.resolve(projectPath, relativePath);
    assertWithinProject(projectPath, targetAbs);

    // Post-HTTP lifecycle & deletion guard: never resurrect a deleted project directory,
    // write zombie SQLite rows, or lazily reopen closed projects.db during shutdown.
    if (ctx.signal.aborted || ctx.isDisposed?.()) {
      return {
        status: 'failed',
        errorCode: ctx.isDisposed?.() ? 'VISUAL_PIPELINE_DISPOSED' : 'PROJECT_LIFECYCLE_CANCELLED',
        errorMessage: '生图任务在写盘前已中止或退出，已跳过目录创建、落盘与入库。',
      };
    }
    if (!isDbOpen()) {
      return {
        status: 'failed',
        errorCode: 'VISUAL_PIPELINE_DB_CLOSED',
        errorMessage: '项目注册库已关闭，已跳过生图落盘与入库以防止退出期重开数据库。',
      };
    }
    const liveProjectPath = resolveProjectPath(ctx.proposal.projectId, { requireDbOpen: true });
    if (
      !liveProjectPath ||
      path.resolve(liveProjectPath) !== path.resolve(projectPath) ||
      !fs.existsSync(liveProjectPath)
    ) {
      return {
        status: 'failed',
        errorCode: 'PROJECT_DELETED_OR_UNAVAILABLE',
        errorMessage: `项目（projectId=${ctx.proposal.projectId}）在远端生图返回前已被删除或不可用，已阻止目录复活与僵尸写入。`,
      };
    }

    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    atomicWriteFileSync(targetAbs, bytes);

    if (ctx.signal.aborted || ctx.isDisposed?.() || !isDbOpen()) {
      return {
        status: 'failed',
        errorCode: ctx.isDisposed?.() ? 'VISUAL_PIPELINE_DISPOSED' : 'PROJECT_LIFECYCLE_CANCELLED',
        errorMessage: '生图任务在入库前已中止或关库，已跳过 SQLite 写入。',
      };
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const effectiveWidth = finalDims?.width ?? resolvedPrompt.width;
    const effectiveHeight = finalDims?.height ?? resolvedPrompt.height;
    const effectiveParentAssetId = edit?.sourceAsset.assetId ?? ctx.extras?.parentAssetId ?? null;
    const effectiveBranchId =
      ctx.extras?.branchId ??
      (ctx.proposal.targetSlot.startsWith('branch-') ? ctx.proposal.targetSlot : undefined);
    const effectiveBranchName = ctx.extras?.branchName;
    const effectiveOriginKind =
      edit?.kind === 'outpaint' ? 'outpaint' : edit?.kind === 'inpaint' ? 'inpaint' : 'generated';
    const effectiveDerivationKind =
      edit?.kind === 'outpaint'
        ? 'outpaint'
        : edit?.kind === 'inpaint'
          ? 'inpaint'
          : edit?.kind === 'img2img'
            ? ctx.proposal.targetSlot === 'lighting_variant'
              ? 'lighting_variant'
              : 'variant'
            : effectiveParentAssetId
              ? 'variant'
              : 'root';
    const metadataPayload: Record<string, unknown> = {
      prompt: resolvedPrompt.promptText,
      compiledPrompt: resolvedPrompt.promptText,
      negativePrompt: resolvedPrompt.negativePrompt,
      ...(usedSteps !== null ? { steps: usedSteps } : {}),
      cfgScale: resolvedPrompt.cfgScale,
      sampler: resolvedPrompt.sampler,
      model: usedModelId,
      engine: ctx.proposal.engine,
      seed,
      width: effectiveWidth,
      height: effectiveHeight,
      operationKind: ctx.proposal.operationKind,
      proposalId: ctx.proposal.proposalId,
      ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}),
      ...(effectiveBranchName ? { branchName: effectiveBranchName } : {}),
      ...(effectiveParentAssetId ? { parentAssetId: effectiveParentAssetId } : {}),
      ...(ctx.proposal.stylePackId ? { stylePackId: ctx.proposal.stylePackId } : {}),
      ...(ctx.extras?.sourceContext !== undefined
        ? { sourceContext: ctx.extras.sourceContext }
        : {}),
      ...(edit?.kind === 'outpaint' && edit.outpaintEdges ? { edges: edit.outpaintEdges } : {}),
    };
    const metadataJson = JSON.stringify(metadataPayload);

    const upserted = upsertVisualAsset({
      projectId: ctx.proposal.projectId,
      sha256,
      relativePath,
      mimeType,
      byteLength: bytes.byteLength,
      width: effectiveWidth,
      height: effectiveHeight,
      originKind: effectiveOriginKind,
      parentAssetId: effectiveParentAssetId,
      derivationKind: effectiveDerivationKind,
      recipeId: ctx.proposal.recipeId ?? null,
      stylePackId: ctx.proposal.stylePackId ?? null,
      ratingScope: ratingDecision.ratingScope,
      seed,
      metadataSource: target.imageApi === 'novelai' ? 'png_text' : 'recipe',
      metadataJson,
      operationId: ctx.job.jobId,
    });

    if (effectiveParentAssetId && effectiveParentAssetId !== upserted.asset.assetId) {
      recordVisualDerivation({
        projectId: ctx.proposal.projectId,
        parentAssetId: effectiveParentAssetId,
        childAssetId: upserted.asset.assetId,
        derivationKind: effectiveDerivationKind,
        operationId: ctx.job.jobId,
        paramsJson: metadataJson,
      });
    }

    const perItemSpent =
      ctx.proposal.sampleCount > 0 && ctx.proposal.estimatedAnlas > 0
        ? Math.max(0, Math.ceil(ctx.proposal.estimatedAnlas / ctx.proposal.sampleCount))
        : 0;

    return {
      status: 'completed',
      assetId: upserted.asset.assetId,
      spentAnlas: perItemSpent,
    };
  };

  executor[PREFLIGHT_PROVIDER_CHECK] = (
    proposal: VisualOperationProposal,
    extras?: VisualProposalDispatchExtras | null,
  ) => {
    if (UNSUPPORTED_PIPELINE_OPERATION_KINDS.has(proposal.operationKind)) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_UNSUPPORTED_OPERATION',
        `当前管道执行器暂不支持操作类型 operationKind=${proposal.operationKind}，已按 Fail-Closed 拒绝。`,
      );
    }
    const { target, projectPath } = validateConfiguredBeforeDispatch(proposal);
    assertProposalSupportedByExecutor(proposal, projectPath, target, extras);
    for (let i = 0; i < proposal.sampleCount; i++) {
      resolveProposalItemPrompt(proposal, i);
    }
  };
  return executor;
}

const TERMINAL_JOB_STATUSES = new Set<VisualPipelineJob['opStatus']>([
  'completed',
  'failed',
  'cancelled',
]);
const LIFECYCLE_ABORT_ERROR_CODES = new Set([
  'PROJECT_LIFECYCLE_CANCELLED',
  'PROJECT_DELETED_OR_UNAVAILABLE',
  'VISUAL_PIPELINE_DISPOSED',
  'VISUAL_PIPELINE_DB_CLOSED',
]);
const DEFAULT_PIPELINE_DRAIN_BUDGET_MS = 2_000;

async function awaitPromisesBounded(
  promises: ReadonlyArray<Promise<unknown>>,
  budgetMs: number,
): Promise<void> {
  if (promises.length === 0) return;
  const settled = Promise.allSettled(promises).then(() => undefined);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.floor(budgetMs));
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([settled, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class VisualPipelineService {
  private readonly proposals = new Map<string, VisualOperationProposal>();
  private readonly proposalExtras = new Map<string, VisualProposalDispatchExtras>();
  private readonly jobs = new Map<string, VisualPipelineJob>();
  private readonly jobAborts = new Map<string, AbortController>();
  private readonly activeJobLoops = new Set<string>();
  private readonly activeJobPromises = new Map<string, Promise<VisualPipelineJob>>();
  private readonly pausePendingJobs = new Set<string>();
  private readonly anlasLedgers = new Map<string, VisualPipelineAnlasLedgerEntry[]>();
  private readonly pausedQueueProjects = new Set<string>();
  private readonly pausedQueueOrder = new Map<string, string[]>();
  private stateFilePath?: string;
  private hydrated = false;
  private disposed = false;
  private defaultExecuteItem?: VisualPipelineItemExecutor;
  private defaultReadAnlasBalance?: VisualPipelineAnlasReader;

  constructor(options?: VisualPipelineServiceOptions) {
    this.defaultExecuteItem = options?.defaultExecuteItem;
    this.defaultReadAnlasBalance = options?.defaultReadAnlasBalance;
    this.stateFilePath = options?.stateFilePath;
    this.ensureHydrated();
  }

  /**
   * Late-configures the shared singleton (e.g. `registerVisualDirectorIpc` wiring
   * `stateFilePath` + `defaultReadAnlasBalance` after an Agent tool already acquired
   * `getSharedVisualPipelineService()`), merging disk state without losing in-memory proposals/jobs.
   */
  configure(options?: VisualPipelineServiceOptions): this {
    if (!options) return this;
    if (options.defaultExecuteItem !== undefined)
      this.defaultExecuteItem = options.defaultExecuteItem;
    if (options.defaultReadAnlasBalance !== undefined)
      this.defaultReadAnlasBalance = options.defaultReadAnlasBalance;
    if (options.stateFilePath && options.stateFilePath !== this.stateFilePath) {
      const hadInMemory =
        this.proposals.size > 0 || this.jobs.size > 0 || this.anlasLedgers.size > 0;
      this.stateFilePath = options.stateFilePath;
      this.hydrated = false;
      this.ensureHydrated();
      if (hadInMemory) this.persistState();
    }
    return this;
  }

  private ensureHydrated(): void {
    if (!this.stateFilePath || this.hydrated) return;
    this.hydrated = true;
    if (!fs.existsSync(this.stateFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8')) as {
        proposals?: unknown[];
        proposalExtras?: Record<string, VisualProposalDispatchExtras>;
        jobs?: unknown[];
        anlasLedgers?: Record<string, VisualPipelineAnlasLedgerEntry[]>;
      };
      let recoveredRunning = false;
      for (const item of Array.isArray(raw?.proposals) ? raw.proposals : []) {
        const parsed = visualOperationProposalSchema.safeParse(item);
        if (parsed.success && !this.proposals.has(parsed.data.proposalId)) {
          this.proposals.set(parsed.data.proposalId, parsed.data);
        }
      }
      if (raw?.proposalExtras && typeof raw.proposalExtras === 'object') {
        for (const [pid, ext] of Object.entries(raw.proposalExtras)) {
          if (ext && typeof ext === 'object' && !this.proposalExtras.has(pid)) {
            this.proposalExtras.set(pid, ext);
          }
        }
      }
      for (const item of Array.isArray(raw?.jobs) ? raw.jobs : []) {
        const parsed = visualPipelineJobSchema.safeParse(item);
        if (!parsed.success || this.jobs.has(parsed.data.jobId)) continue;
        let job = parsed.data;
        if (job.opStatus === 'running') {
          recoveredRunning = true;
          const remainingSlots = Math.max(0, job.totalItems - job.completedItems - job.failedItems);
          const nextStatus: VisualPipelineJob['opStatus'] =
            remainingSlots > 0
              ? 'unknown'
              : job.completedItems === 0 && job.failedItems > 0
                ? 'failed'
                : 'completed';
          job = visualPipelineJobSchema.parse({
            ...job,
            opStatus: nextStatus,
            unknownItems:
              nextStatus === 'unknown'
                ? Math.min(remainingSlots, Math.max(1, job.unknownItems))
                : job.unknownItems,
            errorCode:
              nextStatus === 'unknown'
                ? (job.errorCode ?? 'PROCESS_CRASHED_MID_DISPATCH_UNKNOWN')
                : job.errorCode,
            errorMessage:
              nextStatus === 'unknown'
                ? (job.errorMessage ??
                  '进程在远端生图期间中断，已转为 unknown 等待人工对账（禁止自动重试）。')
                : job.errorMessage,
            updatedAt: new Date().toISOString(),
          });
          const prop = this.proposals.get(job.proposalId);
          if (prop)
            this.proposals.set(prop.proposalId, {
              ...prop,
              opStatus: nextStatus,
              updatedAt: job.updatedAt,
            });
        }
        this.jobs.set(job.jobId, job);
      }
      if (raw?.anlasLedgers && typeof raw.anlasLedgers === 'object') {
        for (const [jid, entries] of Object.entries(raw.anlasLedgers)) {
          if (Array.isArray(entries) && !this.anlasLedgers.has(jid))
            this.anlasLedgers.set(jid, [...entries]);
        }
      }
      if (recoveredRunning) this.persistState();
    } catch {
      /* Corrupt state file degrades safely without crashing startup. */
    }
  }

  private persistState(): void {
    if (!this.stateFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const payload = {
        version: 1,
        proposals: [...this.proposals.values()],
        proposalExtras: Object.fromEntries(this.proposalExtras.entries()),
        jobs: [...this.jobs.values()],
        anlasLedgers: Object.fromEntries(this.anlasLedgers.entries()),
      };
      atomicWriteFileSync(this.stateFilePath, JSON.stringify(payload, null, 2));
    } catch {
      // Best-effort atomic flush; never mask an active pipeline result.
    }
  }

  /** Post-generation Anlas balance reconciliation ledger for a job. */
  getAnlasLedger(jobId: string): readonly VisualPipelineAnlasLedgerEntry[] {
    this.ensureHydrated();
    return this.anlasLedgers.get(jobId) ?? [];
  }

  proposeOperation(
    raw: Omit<
      VisualOperationProposal,
      'proposalId' | 'opStatus' | 'authorActionId' | 'createdAt' | 'updatedAt'
    > &
      Partial<VisualProposalDispatchExtras> & { proposalId?: string },
  ): VisualOperationProposal {
    if (this.disposed) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        'VisualPipelineService has been disposed and no longer accepts new visual proposals.',
      );
    }
    this.ensureHydrated();
    const now = new Date().toISOString();
    const rawObj: Record<string, unknown> =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as unknown as Record<string, unknown>)
        : {};
    const { schemaInput, extras } = extractProposalDispatchExtras(rawObj);
    const rawProposalId =
      typeof schemaInput.proposalId === 'string' && schemaInput.proposalId.trim()
        ? schemaInput.proposalId.trim()
        : `vprop-${randomUUID()}`;
    const validated = visualOperationProposalSchema.parse({
      ...schemaInput,
      estimatedAnlas: schemaInput.estimatedAnlas ?? 0,
      opusFreeEligible: false,
      proposalId: rawProposalId,
      opStatus: 'awaiting_author_approval',
      authorActionId: null,
      createdAt: now,
      updatedAt: now,
    });
    if (UNSUPPORTED_PIPELINE_OPERATION_KINDS.has(validated.operationKind)) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_UNSUPPORTED_OPERATION',
        `暂不支持通过受控生图队列执行 operationKind=${validated.operationKind}，已在提案入口 Fail-Closed 拒绝。`,
      );
    }
    if (
      validated.operationKind === 'outpaint' &&
      (!validated.sourceAssetId || !validated.sourceAssetId.trim())
    ) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_UNSUPPORTED_OPERATION',
        '扩图（outpaint）提案缺少有效的 sourceAssetId 底图引用，已在提案入口 Fail-Closed 拒绝。',
      );
    }
    const cost = estimateVisualProposalCost({
      engine: validated.engine,
      width: validated.width,
      height: validated.height,
      steps: validated.steps,
      sampleCount: validated.sampleCount,
      itemPrompts: validated.itemPrompts,
      hasCref: extras?.hasCref,
      preciseRefCount:
        extras?.preciseReferences?.filter((r) => Boolean(r.imageBase64 || r.assetId || r.thumbnail))
          .length ?? 0,
      vibeCount: extras?.vibeCount,
      uncachedVibeCount: extras?.uncachedVibeCount,
      confirmedOpusTier: extras?.confirmedOpusTier,
    });
    const callerEstimated =
      typeof rawObj.estimatedAnlas === 'number' &&
      Number.isFinite(rawObj.estimatedAnlas) &&
      rawObj.estimatedAnlas > 0
        ? Math.floor(rawObj.estimatedAnlas)
        : 0;
    const proposal: VisualOperationProposal = {
      ...validated,
      estimatedAnlas:
        callerEstimated > 0 ? Math.max(callerEstimated, cost.estimatedAnlas) : cost.estimatedAnlas,
      opusFreeEligible: cost.opusFreeEligible,
    };
    this.proposals.set(proposal.proposalId, proposal);
    if (extras) this.proposalExtras.set(proposal.proposalId, extras);
    else this.proposalExtras.delete(proposal.proposalId);
    this.persistState();
    return proposal;
  }

  getProposalExtras(proposalId: string): VisualProposalDispatchExtras | null {
    this.ensureHydrated();
    return this.proposalExtras.get(proposalId) ?? null;
  }

  getProposal(proposalId: string): VisualOperationProposal | null {
    this.ensureHydrated();
    return this.proposals.get(proposalId) ?? null;
  }

  listProposals(projectId?: string): VisualOperationProposal[] {
    this.ensureHydrated();
    const list = [...this.proposals.values()];
    return projectId ? list.filter((p) => p.projectId === projectId) : list;
  }

  getJob(jobId: string): VisualPipelineJob | null {
    this.ensureHydrated();
    return this.jobs.get(jobId) ?? null;
  }

  listJobs(projectId?: string): VisualPipelineJob[] {
    this.ensureHydrated();
    const list = [...this.jobs.values()];
    return projectId ? list.filter((j) => j.projectId === projectId) : list;
  }

  /**
   * Approves a pending proposal with a verified non-empty `authorActionId` and runs its
   * serial queue under hard `maxImages`, `stopAnlas`, and `unknown` non-retry guards.
   */
  async approveAndRun(input: ApproveAndRunVisualOperationInput): Promise<VisualPipelineJob> {
    if (this.disposed) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        'VisualPipelineService has been disposed and no longer accepts visual generation jobs.',
      );
    }
    this.ensureHydrated();
    const authorActionId =
      typeof input.authorActionId === 'string' ? input.authorActionId.trim() : '';
    if (!authorActionId) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_AUTHOR_ACTION_REQUIRED',
        'Visual generation requires a non-empty authorActionId proof of explicit author approval.',
      );
    }

    // Pre-dispatch strict executor guard: NEVER enter the run loop or misclassify a missing
    // callback as `opStatus: 'unknown'` (`REMOTE_OUTCOME_UNKNOWN_NO_AUTO_RETRY`).
    const executeItem = input.executeItem ?? this.defaultExecuteItem;
    if (typeof executeItem !== 'function') {
      throw new VisualPipelineError(
        'VISUAL_EXECUTOR_NOT_CONFIGURED',
        'Visual pipeline executor is not configured; cannot dispatch visual generation without a valid executeItem handler.',
      );
    }

    const proposal = this.proposals.get(input.proposalId);
    if (!proposal) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_PROPOSAL_NOT_FOUND',
        `Visual operation proposal not found: ${input.proposalId}`,
      );
    }

    if (proposal.sampleCount > proposal.maxImages) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_MAX_IMAGES_EXCEEDED',
        `Requested sampleCount (${proposal.sampleCount}) exceeds maxImages cap (${proposal.maxImages}).`,
      );
    }

    // P0-1: Strict proposal state-machine & idempotency guard against double billing / unknown bypass.
    const linkedJobs = [...this.jobs.values()].filter((j) => j.proposalId === proposal.proposalId);
    const unreconciledJob = linkedJobs.find((j) => j.opStatus === 'unknown' || j.unknownItems > 0);
    if (unreconciledJob || proposal.opStatus === 'unknown') {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE',
        `Proposal ${proposal.proposalId} has an unreconciled unknown job; reconcile explicitly before any further action.`,
      );
    }
    const matchingExisting = linkedJobs.find((j) => j.authorActionId === authorActionId);
    if (matchingExisting) {
      const inFlight = this.activeJobPromises.get(matchingExisting.jobId);
      if (inFlight) return inFlight;
      return this.jobs.get(matchingExisting.jobId) ?? matchingExisting;
    }
    const activeLinked = linkedJobs.find(
      (j) =>
        this.activeJobLoops.has(j.jobId) ||
        j.opStatus === 'running' ||
        j.opStatus === 'queued' ||
        j.opStatus === 'reconciling',
    );
    if (activeLinked) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Proposal ${proposal.proposalId} already has an active job (${activeLinked.jobId}); duplicate execution rejected to prevent double billing.`,
      );
    }
    if (proposal.opStatus !== 'awaiting_author_approval') {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Proposal ${proposal.proposalId} is in "${proposal.opStatus}" state; only "awaiting_author_approval" proposals can be approved and run.`,
      );
    }

    const effectiveStopAnlas =
      typeof input.stopAnlas === 'number' && input.stopAnlas >= 0
        ? Math.floor(input.stopAnlas)
        : proposal.stopAnlas;

    const now = new Date().toISOString();
    const approvedProposal: VisualOperationProposal = visualOperationProposalSchema.parse({
      ...proposal,
      opStatus: 'approved',
      authorActionId,
      stopAnlas: effectiveStopAnlas,
      updatedAt: now,
    });
    this.proposals.set(approvedProposal.proposalId, approvedProposal);

    const jobId = `vjob-${randomUUID()}`;
    const initialJob: VisualPipelineJob = visualPipelineJobSchema.parse({
      jobId,
      proposalId: approvedProposal.proposalId,
      projectId: approvedProposal.projectId,
      authorActionId,
      operationKind: approvedProposal.operationKind,
      engine: approvedProposal.engine,
      opStatus: 'running',
      totalItems: approvedProposal.sampleCount,
      completedItems: 0,
      failedItems: 0,
      unknownItems: 0,
      maxImages: approvedProposal.maxImages,
      estimatedAnlas: approvedProposal.estimatedAnlas,
      spentAnlas: 0,
      stopAnlas: effectiveStopAnlas,
      lastObservedAnlas: input.initialAnlas ?? null,
      createdAssetIds: [],
      checkpointCursor: 0,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    });
    this.jobs.set(jobId, initialJob);
    this.anlasLedgers.set(jobId, []);
    this.activeJobLoops.add(jobId);
    this.persistState();

    const loopPromise = this.executeJobLoop({
      job: initialJob,
      proposal: approvedProposal,
      executeItem,
      readAnlasBalance: input.readAnlasBalance ?? this.defaultReadAnlasBalance,
      onProgress: input.onProgress,
      signal: input.signal,
    });
    if (this.activeJobLoops.has(jobId)) {
      this.activeJobPromises.set(jobId, loopPromise);
      void loopPromise.finally(() => {
        if (this.activeJobPromises.get(jobId) === loopPromise) {
          this.activeJobPromises.delete(jobId);
        }
      });
    }
    return loopPromise;
  }

  /**
   * P1-17 + P0-2: Resumes a previously paused or stopped visual pipeline job from its
   * persisted `checkpointCursor` without re-running already completed items.
   * Strictly refuses `unknown` jobs (`opStatus === 'unknown' || unknownItems > 0`) and active loops.
   */
  async resumeJob(input: ResumeVisualPipelineJobInput): Promise<VisualPipelineJob> {
    if (this.disposed) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        'VisualPipelineService has been disposed and no longer resumes visual generation jobs.',
      );
    }
    this.ensureHydrated();
    const existing = this.jobs.get(input.jobId);
    if (!existing) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_JOB_NOT_FOUND',
        `Visual pipeline job not found: ${input.jobId}`,
      );
    }
    if (existing.opStatus === 'unknown' || existing.unknownItems > 0) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE',
        'Job with unknown state or pending unknown items cannot be resumed; reconcile explicitly first.',
      );
    }
    if (this.activeJobLoops.has(existing.jobId)) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Job ${existing.jobId} already has an active execution loop in progress; wait for current item to settle before resuming.`,
      );
    }
    if (
      existing.opStatus !== 'paused' &&
      existing.opStatus !== 'stopped_by_author' &&
      existing.opStatus !== 'stopped_by_anlas_limit'
    ) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Only paused or stopped jobs can be resumed (current: ${existing.opStatus}).`,
      );
    }
    if (existing.checkpointCursor >= existing.totalItems) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Job ${existing.jobId} has no remaining items to resume (${existing.checkpointCursor}/${existing.totalItems}).`,
      );
    }

    const executeItem = input.executeItem ?? this.defaultExecuteItem;
    if (typeof executeItem !== 'function') {
      throw new VisualPipelineError(
        'VISUAL_EXECUTOR_NOT_CONFIGURED',
        'Visual pipeline executor is not configured; cannot resume visual generation without a valid executeItem handler.',
      );
    }

    const proposal = this.proposals.get(existing.proposalId);
    if (!proposal) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_PROPOSAL_NOT_FOUND',
        `Visual operation proposal not found: ${existing.proposalId}`,
      );
    }

    const nextAuthorActionId =
      typeof input.authorActionId === 'string' && input.authorActionId.trim().length > 0
        ? input.authorActionId.trim()
        : existing.authorActionId;
    const nextStopAnlas =
      typeof input.stopAnlas === 'number' &&
      Number.isFinite(input.stopAnlas) &&
      input.stopAnlas >= 0
        ? Math.floor(input.stopAnlas)
        : existing.stopAnlas;

    const now = new Date().toISOString();
    const resumedProposal: VisualOperationProposal = visualOperationProposalSchema.parse({
      ...proposal,
      opStatus: 'running',
      authorActionId: nextAuthorActionId,
      stopAnlas: nextStopAnlas,
      updatedAt: now,
    });
    this.proposals.set(resumedProposal.proposalId, resumedProposal);

    const resumedJob: VisualPipelineJob = visualPipelineJobSchema.parse({
      ...existing,
      authorActionId: nextAuthorActionId,
      stopAnlas: nextStopAnlas,
      opStatus: 'running',
      errorCode: null,
      errorMessage: null,
      updatedAt: now,
    });
    this.jobs.set(resumedJob.jobId, resumedJob);
    if (!this.anlasLedgers.has(resumedJob.jobId)) {
      this.anlasLedgers.set(resumedJob.jobId, []);
    }
    this.pausePendingJobs.delete(resumedJob.jobId);
    this.activeJobLoops.add(resumedJob.jobId);
    this.persistState();

    const loopPromise = this.executeJobLoop({
      job: resumedJob,
      proposal: resumedProposal,
      executeItem,
      readAnlasBalance: input.readAnlasBalance ?? this.defaultReadAnlasBalance,
      onProgress: input.onProgress,
      signal: input.signal,
    });
    if (this.activeJobLoops.has(resumedJob.jobId)) {
      this.activeJobPromises.set(resumedJob.jobId, loopPromise);
      void loopPromise.finally(() => {
        if (this.activeJobPromises.get(resumedJob.jobId) === loopPromise) {
          this.activeJobPromises.delete(resumedJob.jobId);
        }
      });
    }
    return loopPromise;
  }

  private async executeJobLoop(params: {
    job: VisualPipelineJob;
    proposal: VisualOperationProposal;
    executeItem: VisualPipelineItemExecutor;
    readAnlasBalance?: VisualPipelineAnlasReader;
    onProgress?: (job: VisualPipelineJob) => void;
    signal?: AbortSignal;
  }): Promise<VisualPipelineJob> {
    let job = params.job;
    const jobId = job.jobId;
    const approvedProposal = params.proposal;
    const executeItem = params.executeItem;
    const readAnlasBalance = params.readAnlasBalance;

    const abortController = new AbortController();
    this.jobAborts.set(jobId, abortController);
    const forwardAbort = () => abortController.abort(params.signal?.reason);
    if (params.signal) {
      if (params.signal.aborted) abortController.abort(params.signal.reason);
      else params.signal.addEventListener('abort', forwardAbort, { once: true });
    }

    const preflightCheck = (executeItem as VisualPipelineExecutorWithPreflight)[
      PREFLIGHT_PROVIDER_CHECK
    ];

    const readLiveSnapshot = async (): Promise<NormalizedAnlasSnapshot> => {
      if (!readAnlasBalance) {
        if (job.lastObservedAnlas !== null) {
          return { status: 'ok', balance: job.lastObservedAnlas };
        }
        return {
          status: 'unknown',
          reason: 'reader-not-configured',
          detail: '未配置实时 Anlas 余额读取器且缺少有效余额快照。',
        };
      }
      try {
        const raw = await readAnlasBalance({
          signal: abortController.signal,
          engine: approvedProposal.engine,
        });
        return normalizeAnlasReadValue(raw);
      } catch (err) {
        return {
          status: 'unknown',
          reason: 'reader-error',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const emitProgress = () => {
      job = visualPipelineJobSchema.parse({ ...job, updatedAt: new Date().toISOString() });
      this.jobs.set(jobId, job);
      this.persistState();
      params.onProgress?.(job);
    };

    try {
      while (job.checkpointCursor < job.totalItems) {
        const current = this.jobs.get(jobId)!;
        if (this.pausePendingJobs.has(jobId)) {
          this.pausePendingJobs.delete(jobId);
          job = { ...current, opStatus: 'paused' };
          this.proposals.set(approvedProposal.proposalId, {
            ...approvedProposal,
            opStatus: 'paused',
            updatedAt: new Date().toISOString(),
          });
          emitProgress();
          return job;
        }
        if (
          this.disposed ||
          abortController.signal.aborted ||
          current.opStatus === 'stopped_by_author' ||
          current.opStatus === 'cancelled' ||
          current.opStatus === 'paused'
        ) {
          job =
            current.opStatus === 'running'
              ? {
                  ...current,
                  opStatus: this.disposed ? 'cancelled' : 'stopped_by_author',
                  ...(this.disposed && !current.errorCode
                    ? { errorCode: 'VISUAL_PIPELINE_DISPOSED' }
                    : {}),
                }
              : current;
          emitProgress();
          return job;
        }

        // Deterministic pre-dispatch provider & prompt configuration check (zero remote calls)
        if (preflightCheck) {
          try {
            preflightCheck(
              approvedProposal,
              this.proposalExtras.get(approvedProposal.proposalId) ?? null,
            );
          } catch (err) {
            if (
              err instanceof VisualPipelineError &&
              (err.code === 'VISUAL_EXECUTOR_NOT_CONFIGURED' ||
                err.code === 'VISUAL_PROVIDER_NOT_CONFIGURED' ||
                err.code === 'VISUAL_PIPELINE_INVALID_PROMPT' ||
                err.code === 'VISUAL_PIPELINE_UNSUPPORTED_OPERATION')
            ) {
              job = {
                ...job,
                failedItems: job.failedItems + 1,
                opStatus: 'failed',
                errorCode: err.code,
                errorMessage: err.message,
              };
              emitProgress();
              this.proposals.set(approvedProposal.proposalId, {
                ...approvedProposal,
                opStatus: 'failed',
                updatedAt: job.updatedAt,
              });
              return job;
            }
            throw err;
          }
        }

        // Hard Anlas balance snapshot & off-by-one-safe Fail-Closed fuse BEFORE every single dispatch (P1-12)
        const preSnapshot = await readLiveSnapshot();
        const preBalance = preSnapshot.status === 'ok' ? preSnapshot.balance : null;
        const extras = this.proposalExtras.get(approvedProposal.proposalId) ?? null;
        const nextItemCost = estimateNextItemAnlasCost(
          approvedProposal,
          job.checkpointCursor,
          extras,
        );
        if (preSnapshot.status === 'ok') {
          job = { ...job, lastObservedAnlas: preSnapshot.balance };
          if (
            preSnapshot.balance < job.stopAnlas ||
            preSnapshot.balance - nextItemCost < job.stopAnlas
          ) {
            job = {
              ...job,
              opStatus: 'stopped_by_anlas_limit',
              errorCode: 'ANLAS_STOP_LIMIT_REACHED',
              errorMessage: `当前剩余 Anlas (${preSnapshot.balance}) 扣除本张预估 (${nextItemCost}) 后将低于熔断底线 (${job.stopAnlas})，已安全停止后续生图。`,
            };
            emitProgress();
            this.proposals.set(approvedProposal.proposalId, {
              ...approvedProposal,
              opStatus: 'stopped_by_anlas_limit',
              updatedAt: job.updatedAt,
            });
            return job;
          }
        } else if (job.stopAnlas > 0) {
          job = {
            ...job,
            lastObservedAnlas: null,
            opStatus: 'stopped_by_anlas_limit',
            errorCode: 'ANLAS_BALANCE_UNKNOWN_FAIL_CLOSED',
            errorMessage: `无法实时核验 Anlas 余额（${preSnapshot.detail}）；由于已设置 stopAnlas=${job.stopAnlas} 熔断底线，已按 Fail-Closed 安全停机，请人工核对余额后再决定是否继续。`,
          };
          emitProgress();
          this.proposals.set(approvedProposal.proposalId, {
            ...approvedProposal,
            opStatus: 'stopped_by_anlas_limit',
            updatedAt: job.updatedAt,
          });
          return job;
        }

        const preDispatchCurrent = this.jobs.get(jobId)!;
        if (
          this.disposed ||
          abortController.signal.aborted ||
          preDispatchCurrent.opStatus === 'stopped_by_author' ||
          preDispatchCurrent.opStatus === 'cancelled' ||
          preDispatchCurrent.opStatus === 'paused'
        ) {
          job =
            preDispatchCurrent.opStatus === 'running'
              ? {
                  ...preDispatchCurrent,
                  opStatus: this.disposed ? 'cancelled' : 'stopped_by_author',
                  ...(this.disposed && !preDispatchCurrent.errorCode
                    ? { errorCode: 'VISUAL_PIPELINE_DISPOSED' }
                    : {}),
                }
              : preDispatchCurrent;
          emitProgress();
          return job;
        }

        const dispatchingIndex = job.checkpointCursor;
        let outcome: VisualPipelineItemDispatchOutcome;
        try {
          outcome = await executeItem({
            job,
            proposal: approvedProposal,
            itemIndex: dispatchingIndex,
            signal: abortController.signal,
            extras,
            isDisposed: () => this.disposed,
          });
        } catch (err) {
          if (
            err instanceof VisualPipelineError &&
            (err.code === 'VISUAL_EXECUTOR_NOT_CONFIGURED' ||
              err.code === 'VISUAL_PROVIDER_NOT_CONFIGURED' ||
              err.code === 'VISUAL_PIPELINE_INVALID_PROMPT' ||
              err.code === 'VISUAL_PIPELINE_UNSUPPORTED_OPERATION')
          ) {
            job = {
              ...job,
              failedItems: job.failedItems + 1,
              opStatus: 'failed',
              errorCode: err.code,
              errorMessage: err.message,
            };
            emitProgress();
            this.proposals.set(approvedProposal.proposalId, {
              ...approvedProposal,
              opStatus: 'failed',
              updatedAt: job.updatedAt,
            });
            return job;
          }
          outcome = {
            status: 'unknown',
            errorCode: 'REMOTE_OUTCOME_UNKNOWN_NO_AUTO_RETRY',
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        }

        if (outcome.remainingAnlas !== undefined) {
          job = { ...job, lastObservedAnlas: outcome.remainingAnlas };
        }

        if (outcome.status === 'completed') {
          const estimatedSpent = Math.max(0, Math.floor(outcome.spentAnlas ?? 0));
          let reconciledSpent = estimatedSpent;
          let nextAnlas: number | null;
          let verifiedPost = false;

          if (readAnlasBalance && !this.disposed && !abortController.signal.aborted) {
            const postSnapshot = await readLiveSnapshot();
            if (postSnapshot.status === 'ok') {
              verifiedPost = true;
              nextAnlas = postSnapshot.balance;
              if (preBalance !== null) {
                reconciledSpent = Math.max(0, preBalance - postSnapshot.balance);
              }
            } else {
              nextAnlas = outcome.remainingAnlas !== undefined ? outcome.remainingAnlas : null;
            }
          } else {
            nextAnlas =
              outcome.remainingAnlas !== undefined
                ? outcome.remainingAnlas
                : job.lastObservedAnlas !== null
                  ? Math.max(0, job.lastObservedAnlas - estimatedSpent)
                  : null;
          }

          this.anlasLedgers.get(jobId)?.push({
            itemIndex: dispatchingIndex,
            assetId: outcome.assetId,
            preBalance,
            postBalance: nextAnlas,
            estimatedSpent,
            reconciledSpent,
            verified: verifiedPost,
            observedAt: new Date().toISOString(),
          });

          const liveStatusAfterComplete = this.jobs.get(jobId)?.opStatus;
          const pauseRequested = this.pausePendingJobs.delete(jobId);
          const nextCursor = job.checkpointCursor + 1;
          const preservedStatusAfterComplete =
            pauseRequested && nextCursor < job.totalItems
              ? 'paused'
              : liveStatusAfterComplete === 'paused' ||
                  liveStatusAfterComplete === 'cancelled' ||
                  liveStatusAfterComplete === 'stopped_by_author'
                ? liveStatusAfterComplete
                : job.opStatus;

          job = {
            ...job,
            opStatus: preservedStatusAfterComplete,
            completedItems: job.completedItems + 1,
            spentAnlas: job.spentAnlas + reconciledSpent,
            lastObservedAnlas: nextAnlas,
            createdAssetIds: [...job.createdAssetIds, outcome.assetId],
            checkpointCursor: nextCursor,
          };
          if (preservedStatusAfterComplete === 'paused') {
            this.proposals.set(approvedProposal.proposalId, {
              ...approvedProposal,
              opStatus: 'paused',
              updatedAt: new Date().toISOString(),
            });
          }
          emitProgress();
        } else if (outcome.status === 'unknown') {
          this.pausePendingJobs.delete(jobId);
          job = {
            ...job,
            unknownItems: job.unknownItems + 1,
            opStatus: 'unknown',
            errorCode: outcome.errorCode ?? 'REMOTE_OUTCOME_UNKNOWN_NO_AUTO_RETRY',
            errorMessage: outcome.errorMessage,
          };
          this.proposals.set(approvedProposal.proposalId, {
            ...approvedProposal,
            opStatus: 'unknown',
            updatedAt: new Date().toISOString(),
          });
          emitProgress();
          return job;
        } else {
          const liveStatusAfterFail = this.jobs.get(jobId)?.opStatus;
          const isLifecycleStop =
            this.disposed ||
            abortController.signal.aborted ||
            (typeof outcome.errorCode === 'string' &&
              LIFECYCLE_ABORT_ERROR_CODES.has(outcome.errorCode));
          const pauseRequested = this.pausePendingJobs.delete(jobId);
          const nextCursor = job.checkpointCursor + 1;
          const preservedStatusAfterFail = isLifecycleStop
            ? liveStatusAfterFail === 'stopped_by_author'
              ? 'stopped_by_author'
              : 'cancelled'
            : pauseRequested && nextCursor < job.totalItems
              ? 'paused'
              : liveStatusAfterFail === 'paused' ||
                  liveStatusAfterFail === 'cancelled' ||
                  liveStatusAfterFail === 'stopped_by_author'
                ? liveStatusAfterFail
                : job.opStatus;
          job = {
            ...job,
            opStatus: preservedStatusAfterFail,
            failedItems: job.failedItems + 1,
            checkpointCursor: nextCursor,
            errorCode: outcome.errorCode ?? 'ITEM_EXECUTION_FAILED',
            errorMessage: outcome.errorMessage,
          };
          if (
            preservedStatusAfterFail === 'paused' ||
            preservedStatusAfterFail === 'cancelled' ||
            preservedStatusAfterFail === 'stopped_by_author'
          ) {
            this.proposals.set(approvedProposal.proposalId, {
              ...approvedProposal,
              opStatus: preservedStatusAfterFail,
              updatedAt: new Date().toISOString(),
            });
          }
          emitProgress();
          if (isLifecycleStop) {
            return job;
          }
        }
      }

      const liveFinalStatus = this.jobs.get(jobId)?.opStatus;
      if (liveFinalStatus === 'cancelled' || liveFinalStatus === 'stopped_by_author') {
        return this.jobs.get(jobId)!;
      }
      const terminalStatus: VisualPipelineJob['opStatus'] =
        job.completedItems === 0 && job.failedItems > 0 ? 'failed' : 'completed';
      job = { ...job, opStatus: terminalStatus };
      this.proposals.set(approvedProposal.proposalId, {
        ...approvedProposal,
        opStatus: terminalStatus,
        updatedAt: new Date().toISOString(),
      });
      emitProgress();
      return job;
    } finally {
      this.jobAborts.delete(jobId);
      this.activeJobLoops.delete(jobId);
      this.activeJobPromises.delete(jobId);
      this.pausePendingJobs.delete(jobId);
      if (params.signal) params.signal.removeEventListener('abort', forwardAbort);
    }
  }

  controlJob(command: VisualPipelineControlAction): VisualPipelineJob {
    this.ensureHydrated();
    const existing = this.jobs.get(command.jobId);
    if (!existing) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_JOB_NOT_FOUND',
        `Visual pipeline job not found: ${command.jobId}`,
      );
    }
    const syncProposalStatus = (opStatus: VisualPipelineJob['opStatus'], updatedAt: string) => {
      const prop = this.proposals.get(existing.proposalId);
      if (prop) this.proposals.set(prop.proposalId, { ...prop, opStatus, updatedAt });
    };

    if (command.action === 'pause' || command.action === 'stop' || command.action === 'cancel') {
      if (existing.opStatus === 'unknown' || existing.unknownItems > 0) {
        throw new VisualPipelineError(
          'VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE',
          `Job ${existing.jobId} is in unknown state (unknownItems=${existing.unknownItems}); cannot "${command.action}" before explicit reconcile.`,
        );
      }
      if (TERMINAL_JOB_STATUSES.has(existing.opStatus)) {
        throw new VisualPipelineError(
          'VISUAL_PIPELINE_INVALID_TRANSITION',
          `Terminal job (${existing.opStatus}) cannot transition via "${command.action}".`,
        );
      }
    }

    if (command.action === 'pause') {
      if (this.activeJobLoops.has(command.jobId)) {
        // Gentle pause (P0-2): NEVER abort an in-flight paid HTTP request; mark pause-pending so
        // the current item settles and persists cleanly before transitioning to `paused`.
        this.pausePendingJobs.add(command.jobId);
        return existing;
      }
      if (existing.opStatus !== 'running' && existing.opStatus !== 'queued') {
        throw new VisualPipelineError(
          'VISUAL_PIPELINE_INVALID_TRANSITION',
          `Only running or queued jobs can be paused (current: ${existing.opStatus}).`,
        );
      }
      const next = visualPipelineJobSchema.parse({
        ...existing,
        opStatus: 'paused',
        updatedAt: new Date().toISOString(),
      });
      this.jobs.set(command.jobId, next);
      syncProposalStatus(next.opStatus, next.updatedAt);
      this.persistState();
      return next;
    }

    if (command.action === 'stop' || command.action === 'cancel') {
      this.pausePendingJobs.delete(command.jobId);
      this.jobAborts.get(command.jobId)?.abort(new Error(command.action));
      const next = visualPipelineJobSchema.parse({
        ...existing,
        opStatus: command.action === 'cancel' ? 'cancelled' : 'stopped_by_author',
        updatedAt: new Date().toISOString(),
      });
      this.jobs.set(command.jobId, next);
      syncProposalStatus(next.opStatus, next.updatedAt);
      this.persistState();
      return next;
    }
    // Explicit reconcile for `unknown` jobs (supports completed + recoveredAssetId, failed, cancelled)
    if (existing.opStatus !== 'unknown' && existing.unknownItems === 0) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Only jobs in unknown state can be reconciled (current: ${existing.opStatus}).`,
      );
    }
    if (this.activeJobLoops.has(command.jobId)) {
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Job ${command.jobId} is still settling an active loop; cannot reconcile yet.`,
      );
    }
    const recoveredId =
      command.resolution === 'completed' ? command.recoveredAssetId?.trim() : undefined;
    const nextAssetIds =
      recoveredId && !existing.createdAssetIds.includes(recoveredId)
        ? [...existing.createdAssetIds, recoveredId]
        : existing.createdAssetIds;
    const nextCompleted =
      command.resolution === 'completed' ? existing.completedItems + 1 : existing.completedItems;
    const nextFailed =
      command.resolution === 'failed' ? existing.failedItems + 1 : existing.failedItems;
    const nextUnknown = Math.max(0, existing.unknownItems - 1);
    const nextCursor =
      command.resolution === 'cancelled'
        ? existing.checkpointCursor
        : Math.min(existing.totalItems, existing.checkpointCursor + 1);
    let nextOpStatus: VisualPipelineJob['opStatus'];
    if (command.resolution === 'cancelled') {
      nextOpStatus = 'cancelled';
    } else if (nextUnknown > 0) {
      nextOpStatus = 'unknown';
    } else if (nextCursor < existing.totalItems) {
      nextOpStatus = 'paused';
    } else {
      nextOpStatus = nextCompleted === 0 && nextFailed > 0 ? 'failed' : 'completed';
    }
    const next = visualPipelineJobSchema.parse({
      ...existing,
      opStatus: nextOpStatus,
      completedItems: nextCompleted,
      failedItems: nextFailed,
      unknownItems: nextUnknown,
      checkpointCursor: nextCursor,
      createdAssetIds: nextAssetIds,
      errorCode:
        command.resolution === 'completed' || nextOpStatus === 'paused' ? null : existing.errorCode,
      errorMessage:
        command.resolution === 'completed' || nextOpStatus === 'paused'
          ? null
          : existing.errorMessage,
      updatedAt: new Date().toISOString(),
    });
    this.jobs.set(command.jobId, next);
    syncProposalStatus(next.opStatus, next.updatedAt);
    this.persistState();
    return next;
  }
  /**
   * Aborts all active visual pipeline controllers and cancels pending/running jobs
   * belonging to `projectId` (invoked before project deletion trash/archive).
   */
  cancelJobsForProject(projectId: string): number {
    const targetId = typeof projectId === 'string' ? projectId.trim() : '';
    if (!targetId) return 0;
    let cancelled = 0;
    const now = new Date().toISOString();
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.projectId !== targetId) continue;
      const hasActive = this.jobAborts.has(jobId) || this.activeJobLoops.has(jobId);
      const isCancellable = !TERMINAL_JOB_STATUSES.has(job.opStatus) && job.opStatus !== 'unknown';
      if (!hasActive && !isCancellable) continue;
      this.pausePendingJobs.delete(jobId);
      this.jobAborts.get(jobId)?.abort(new Error(`Project lifecycle teardown: ${targetId}`));
      if (isCancellable) {
        const next = visualPipelineJobSchema.parse({
          ...job,
          opStatus: 'cancelled',
          errorCode: 'PROJECT_LIFECYCLE_CANCELLED',
          errorMessage: '项目已删除或卸载，已中止在途生图任务。',
          updatedAt: now,
        });
        this.jobs.set(jobId, next);
        const prop = this.proposals.get(job.proposalId);
        if (prop && !TERMINAL_JOB_STATUSES.has(prop.opStatus) && prop.opStatus !== 'unknown') {
          this.proposals.set(prop.proposalId, { ...prop, opStatus: 'cancelled', updatedAt: now });
        }
      }
      cancelled += 1;
    }
    for (const [proposalId, prop] of this.proposals.entries()) {
      if (prop.projectId !== targetId) continue;
      if (
        prop.opStatus === 'awaiting_author_approval' ||
        prop.opStatus === 'approved' ||
        prop.opStatus === 'queued' ||
        prop.opStatus === 'running' ||
        prop.opStatus === 'paused'
      ) {
        this.proposals.set(proposalId, { ...prop, opStatus: 'cancelled', updatedAt: now });
      }
    }
    if (cancelled > 0) this.persistState();
    return cancelled;
  }
  /**
   * Boundedly awaits settlement of all in-flight visual pipeline loops for `projectId`.
   */
  async awaitActiveJobsForProject(
    projectId: string,
    budgetMs = DEFAULT_PIPELINE_DRAIN_BUDGET_MS,
  ): Promise<void> {
    const targetId = typeof projectId === 'string' ? projectId.trim() : '';
    if (!targetId) return;
    const matching: Array<Promise<VisualPipelineJob>> = [];
    for (const [jobId, promise] of this.activeJobPromises.entries()) {
      if (this.jobs.get(jobId)?.projectId === targetId) {
        matching.push(promise);
      }
    }
    if (matching.length === 0) return;
    await awaitPromisesBounded(matching, budgetMs);
  }
  /**
   * Synchronously stops admitting new work, aborts all in-flight controllers, and
   * boundedly awaits active job loops so app quit finishes draining before SQLite closes.
   */
  async disposeAndDrain(budgetMs = DEFAULT_PIPELINE_DRAIN_BUDGET_MS): Promise<void> {
    this.disposed = true;
    this.pausePendingJobs.clear();
    for (const ac of this.jobAborts.values()) {
      ac.abort(new Error('VisualPipelineService disposed'));
    }
    this.jobAborts.clear();
    const pending = [...this.activeJobPromises.values()];
    if (pending.length > 0) {
      await awaitPromisesBounded(pending, budgetMs);
    }
    if (this.activeJobPromises.size === 0) {
      this.activeJobLoops.clear();
    }
  }
  enqueuePaused(
    input: Pick<
      ApproveAndRunVisualOperationInput,
      'proposalId' | 'authorActionId' | 'stopAnlas' | 'initialAnlas'
    >,
  ): VisualPipelineJob {
    if (this.disposed)
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        'VisualPipelineService has been disposed.',
      );
    this.ensureHydrated();
    const authorActionId =
      typeof input.authorActionId === 'string' ? input.authorActionId.trim() : '';
    if (!authorActionId)
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_AUTHOR_ACTION_REQUIRED',
        'enqueuePaused requires non-empty authorActionId.',
      );
    const proposal = this.proposals.get(input.proposalId);
    if (!proposal)
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_PROPOSAL_NOT_FOUND',
        `Visual operation proposal not found: ${input.proposalId}`,
      );
    if (proposal.opStatus !== 'awaiting_author_approval')
      throw new VisualPipelineError(
        'VISUAL_PIPELINE_INVALID_TRANSITION',
        `Only awaiting_author_approval proposals can be enqueued paused (current: ${proposal.opStatus}).`,
      );
    const now = new Date().toISOString();
    const stopAnlas =
      typeof input.stopAnlas === 'number' && input.stopAnlas >= 0
        ? Math.floor(input.stopAnlas)
        : proposal.stopAnlas;
    this.proposals.set(
      proposal.proposalId,
      visualOperationProposalSchema.parse({
        ...proposal,
        opStatus: 'paused',
        authorActionId,
        stopAnlas,
        updatedAt: now,
      }),
    );
    const job = visualPipelineJobSchema.parse({
      jobId: `vjob-${randomUUID()}`,
      proposalId: proposal.proposalId,
      projectId: proposal.projectId,
      authorActionId,
      operationKind: proposal.operationKind,
      engine: proposal.engine,
      opStatus: 'paused',
      totalItems: proposal.sampleCount,
      completedItems: 0,
      failedItems: 0,
      unknownItems: 0,
      maxImages: proposal.maxImages,
      estimatedAnlas: proposal.estimatedAnlas,
      spentAnlas: 0,
      stopAnlas,
      lastObservedAnlas: input.initialAnlas ?? null,
      createdAssetIds: [],
      checkpointCursor: 0,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    });
    this.jobs.set(job.jobId, job);
    this.anlasLedgers.set(job.jobId, []);
    this.pausedQueueProjects.add(proposal.projectId);
    const order = this.pausedQueueOrder.get(proposal.projectId) ?? [];
    if (!order.includes(job.jobId)) order.push(job.jobId);
    this.pausedQueueOrder.set(proposal.projectId, order);
    this.persistState();
    return job;
  }
  pauseQueue(
    projectId: string,
    filterJob?: (job: VisualPipelineJob) => boolean,
  ): { projectId: string; paused: true; pausedJobIds: string[] } {
    this.ensureHydrated();
    this.pausedQueueProjects.add(projectId);
    const pausedJobIds: string[] = [];
    for (const job of this.listJobs(projectId).filter((j) => !filterJob || filterJob(j))) {
      if (job.opStatus === 'running' || job.opStatus === 'queued') {
        try {
          this.controlJob({ action: 'pause', jobId: job.jobId });
          pausedJobIds.push(job.jobId);
        } catch {
          /* ignore */
        }
      } else if (job.opStatus === 'paused') pausedJobIds.push(job.jobId);
    }
    return { projectId, paused: true, pausedJobIds };
  }
  reorderQueue(
    projectId: string,
    jobIds: readonly string[],
    filterJob?: (job: VisualPipelineJob) => boolean,
  ): { projectId: string; orderedJobIds: string[] } {
    this.ensureHydrated();
    const candidates = this.listJobs(projectId).filter(
      (j) => j.opStatus === 'paused' || j.opStatus === 'queued',
    );
    const visibleIds = new Set(
      candidates.filter((j) => !filterJob || filterJob(j)).map((j) => j.jobId),
    );
    const hiddenIds = (
      this.pausedQueueOrder.get(projectId) ?? candidates.map((j) => j.jobId)
    ).filter((id) => !visibleIds.has(id) && candidates.some((j) => j.jobId === id));
    const orderedVisible = [
      ...new Set([...jobIds.filter((id) => visibleIds.has(id)), ...visibleIds]),
    ];
    this.pausedQueueOrder.set(projectId, [...orderedVisible, ...hiddenIds]);
    return { projectId, orderedJobIds: orderedVisible };
  }
  getQueueBatchStatus(
    projectId: string,
    filterJob?: (job: VisualPipelineJob) => boolean,
  ): {
    projectId: string;
    paused: boolean;
    orderedJobIds: string[];
    pausedCount: number;
    runningCount: number;
  } {
    this.ensureHydrated();
    const projectJobs = this.listJobs(projectId).filter((j) => !filterJob || filterJob(j));
    const pausedIds = projectJobs.filter((j) => j.opStatus === 'paused').map((j) => j.jobId);
    const orderedJobIds = [
      ...new Set([
        ...(this.pausedQueueOrder.get(projectId) ?? []).filter((id) => pausedIds.includes(id)),
        ...pausedIds,
      ]),
    ];
    return {
      projectId,
      paused: this.pausedQueueProjects.has(projectId),
      orderedJobIds,
      pausedCount: pausedIds.length,
      runningCount: projectJobs.filter((j) => j.opStatus === 'running').length,
    };
  }
  async resumeQueue(
    projectId: string,
    opts?: Omit<ResumeVisualPipelineJobInput, 'jobId'> & {
      filterJob?: (job: VisualPipelineJob) => boolean;
    },
  ): Promise<{ projectId: string; paused: boolean; resumedJobs: VisualPipelineJob[] }> {
    this.ensureHydrated();
    this.pausedQueueProjects.delete(projectId);
    const resumedJobs: VisualPipelineJob[] = [];
    for (const jobId of this.getQueueBatchStatus(projectId, opts?.filterJob).orderedJobIds) {
      if (this.disposed || this.pausedQueueProjects.has(projectId)) break;
      const cur = this.jobs.get(jobId);
      if (
        !cur ||
        cur.opStatus !== 'paused' ||
        cur.checkpointCursor >= cur.totalItems ||
        (opts?.filterJob && !opts.filterJob(cur))
      )
        continue;
      const settled = await this.resumeJob({ ...(opts ?? {}), jobId });
      resumedJobs.push(settled);
      if (
        settled.opStatus === 'unknown' ||
        settled.opStatus === 'stopped_by_anlas_limit' ||
        settled.opStatus === 'paused'
      )
        break;
    }
    return { projectId, paused: this.pausedQueueProjects.has(projectId), resumedJobs };
  }
  dispose(): void {
    void this.disposeAndDrain(0);
  }
}
let sharedVisualPipelineService: VisualPipelineService | null = null;
export function configureSharedVisualPipelineService(
  options?: VisualPipelineServiceOptions,
): VisualPipelineService {
  if (!sharedVisualPipelineService)
    sharedVisualPipelineService = new VisualPipelineService(options);
  else if (options) sharedVisualPipelineService.configure(options);
  return sharedVisualPipelineService;
}
export function getSharedVisualPipelineService(
  options?: VisualPipelineServiceOptions,
): VisualPipelineService {
  return configureSharedVisualPipelineService(options);
}
export async function disposeSharedVisualPipelineService(
  budgetMs = DEFAULT_PIPELINE_DRAIN_BUDGET_MS,
): Promise<void> {
  if (!sharedVisualPipelineService) return;
  await sharedVisualPipelineService.disposeAndDrain(budgetMs);
}
export function resetSharedVisualPipelineService(): void {
  sharedVisualPipelineService?.dispose();
  sharedVisualPipelineService = null;
}
