/**
 * Helper module for VisualPipelineService execution, provider isolation (P0-3),
 * multi-character prompt/coordinate dispatch (P1-7), img2img/inpaint wiring (P1-8),
 * authoritative ratingScope writeback (P0-5), and next-item Anlas cost estimation (P1-12).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  isLocalProviderKey,
  VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
  type VisualAssetRecord,
  type VisualContentRail,
  type VisualOperationKind,
  type VisualOperationProposal,
  type VisualPreciseReferenceInput,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import { INPAINT_MODELS, inpaintSize } from '@closure/novelai-core/inpaint';
import { outpaintCanvas } from '@closure/novelai-core/outpaint';
import {
  MAX_PRECISE_REFERENCES,
  PRECISE_REFERENCE_ANLAS_COST,
  buildPreciseReferenceParameters,
} from '@closure/novelai-core/preciseReference';
import { getVisualAsset } from '@closure/storage-engine/db/visualRegistryRepository';
import { assertStrictlyInside, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  LocalOnlyModelBlockedError,
  ModelResolutionError,
  resolveModelForProject,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  resolveFailClosedVisualRatingScope,
  type ResolveGeneratedAssetRatingInput,
} from './visualDualTrackGuard';
import { evaluateOpusZeroAnlas } from './hybridPromptCompiler';
import {
  compositeNovelAiManagedInpaint,
  prepareNovelAiManagedInpaint,
  type NovelAiInpaintBaseRequest,
} from './novelAiManagedInpaint';
import {
  createNovelAiManagedPixels,
  loadNovelAiPixelEngine,
  type NovelAiPixelRect,
} from './novelAiManagedPixels';
import { getStudioPreferences } from './studioPreferencesStore';

export interface VisualCharCaptionSpec {
  readonly charCaption: string;
  readonly negativeCaption?: string;
  readonly centers?: readonly { readonly x: number; readonly y: number }[];
}

export interface VisualOutpaintEdges {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface VisualProposalDispatchExtras {
  readonly charCaptions?: readonly VisualCharCaptionSpec[];
  readonly useCoords?: boolean;
  readonly enginePromptOverride?: string;
  readonly naturalLanguagePrompt?: string;
  readonly strength?: number;
  readonly noise?: number;
  readonly inpaintRect?: NovelAiPixelRect;
  readonly inpaintFullSize?: boolean;
  readonly outpaintEdges?: VisualOutpaintEdges;
  readonly ratingScope?: VisualContentRail;
  readonly targetChapterId?: string;
  readonly targetEpisodeId?: string;
  readonly hasCref?: boolean;
  readonly preciseReferences?: readonly VisualPreciseReferenceInput[];
  readonly vibeCount?: number;
  readonly uncachedVibeCount?: number;
  readonly confirmedOpusTier?: boolean;
  readonly parentAssetId?: string;
  readonly branchId?: string;
  readonly branchName?: string;
  readonly sourceContext?: string | Record<string, unknown>;
}

export const UNSUPPORTED_PIPELINE_OPERATION_KINDS: ReadonlySet<VisualOperationKind> =
  new Set<VisualOperationKind>(['director_op', 'upscale', 'enhance']);

const ENGINE_TO_NOVELAI_WIRE_MODELS: Readonly<
  Partial<Record<VisualProviderEngine, readonly string[]>>
> = {
  novelai_v5_full: ['nai-diffusion-5-full', 'nai-diffusion-5-full-medium'],
  novelai_v5_curated: ['nai-diffusion-5-curated'],
  novelai_v4_5_full: ['nai-diffusion-4-5-full'],
  novelai_v4_5_curated: ['nai-diffusion-4-5-curated'],
  novelai_v4_full: ['nai-diffusion-4-full'],
  novelai_v4_curated: ['nai-diffusion-4-curated-preview'],
};

const EXTRA_DISPATCH_KEYS = [
  'charCaptions',
  'useCoords',
  'enginePromptOverride',
  'naturalLanguagePrompt',
  'strength',
  'noise',
  'inpaintRect',
  'inpaintFullSize',
  'outpaintEdges',
  'edges',
  'ratingScope',
  'targetChapterId',
  'targetEpisodeId',
  'chapterId',
  'episodeId',
  'hasCref',
  'preciseReferences',
  'vibeCount',
  'uncachedVibeCount',
  'confirmedOpusTier',
  'parentAssetId',
  'branchId',
  'branchName',
  'sourceContext',
] as const;

const SECRET_LIKE_META_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential|private[_-]?key|bearer)/i;

function sanitizeOptionalShortString(raw: unknown, maxLen = 200): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined;
}

function sanitizeSourceContext(raw: unknown): string | Record<string, unknown> | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 2000) : undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 24) break;
    if (!k || SECRET_LIKE_META_KEY_RE.test(k)) continue;
    if (typeof v === 'string') {
      out[k] = v.slice(0, 500);
      count += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count += 1;
    } else if (typeof v === 'boolean' || v === null) {
      out[k] = v;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function sanitizeOutpaintEdges(raw: unknown): VisualOutpaintEdges | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const parseSide = (v: unknown): number | null => {
    if (v === undefined) return 0;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 1024 || v % 64 !== 0)
      return null;
    return v;
  };
  const top = parseSide(rec.top);
  const right = parseSide(rec.right);
  const bottom = parseSide(rec.bottom);
  const left = parseSide(rec.left);
  if (top === null || right === null || bottom === null || left === null) return undefined;
  if (top === 0 && right === 0 && bottom === 0 && left === 0) return undefined;
  return { top, right, bottom, left };
}

function sanitizePreciseReferences(raw: unknown): VisualPreciseReferenceInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: VisualPreciseReferenceInput[] = [];
  for (const entry of raw.slice(0, MAX_PRECISE_REFERENCES)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const strength =
      typeof rec.strength === 'number' && Number.isFinite(rec.strength)
        ? Math.max(0, Math.min(5, rec.strength))
        : 1;
    const fidelity =
      typeof rec.fidelity === 'number' && Number.isFinite(rec.fidelity)
        ? Math.max(0, Math.min(1, rec.fidelity))
        : 1;
    out.push({
      ...(typeof rec.id === 'string' && rec.id.trim() ? { id: rec.id.trim().slice(0, 200) } : {}),
      ...(typeof rec.name === 'string' && rec.name.trim()
        ? { name: rec.name.trim().slice(0, 200) }
        : {}),
      ...(typeof rec.kind === 'string'
        ? { kind: rec.kind as VisualPreciseReferenceInput['kind'] }
        : {}),
      ...(typeof rec.type === 'string'
        ? { type: rec.type as VisualPreciseReferenceInput['type'] }
        : {}),
      ...(typeof rec.keepOriginalOutfit === 'boolean'
        ? { keepOriginalOutfit: rec.keepOriginalOutfit }
        : {}),
      strength,
      fidelity,
      ...(typeof rec.assetId === 'string' && rec.assetId.trim()
        ? { assetId: rec.assetId.trim().slice(0, 200) }
        : {}),
      ...(typeof rec.thumbnail === 'string' && rec.thumbnail.trim()
        ? { thumbnail: rec.thumbnail.trim().slice(0, 4096) }
        : {}),
      ...(typeof rec.imageBase64 === 'string' && rec.imageBase64.trim()
        ? { imageBase64: rec.imageBase64.trim() }
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeCharCaptions(raw: unknown): VisualCharCaptionSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: VisualCharCaptionSpec[] = [];
  for (const entry of raw.slice(0, 6)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const charCaption =
      typeof rec.charCaption === 'string'
        ? rec.charCaption.trim()
        : typeof rec.char_caption === 'string'
          ? rec.char_caption.trim()
          : '';
    if (!charCaption) continue;
    const negativeCaption =
      typeof rec.negativeCaption === 'string'
        ? rec.negativeCaption.trim()
        : typeof rec.negative_caption === 'string'
          ? rec.negative_caption.trim()
          : undefined;
    const centers: Array<{ x: number; y: number }> = [];
    if (Array.isArray(rec.centers)) {
      for (const c of rec.centers.slice(0, 4)) {
        if (c && typeof c === 'object') {
          const cr = c as Record<string, unknown>;
          const x =
            typeof cr.x === 'number' && Number.isFinite(cr.x)
              ? Math.max(0, Math.min(1, cr.x))
              : null;
          const y =
            typeof cr.y === 'number' && Number.isFinite(cr.y)
              ? Math.max(0, Math.min(1, cr.y))
              : null;
          if (x !== null && y !== null) centers.push({ x, y });
        }
      }
    }
    out.push({
      charCaption: charCaption.slice(0, 4000),
      ...(negativeCaption ? { negativeCaption: negativeCaption.slice(0, 2000) } : {}),
      ...(centers.length > 0 ? { centers } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeRect(raw: unknown): NovelAiPixelRect | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const x = typeof rec.x === 'number' && Number.isSafeInteger(rec.x) && rec.x >= 0 ? rec.x : null;
  const y = typeof rec.y === 'number' && Number.isSafeInteger(rec.y) && rec.y >= 0 ? rec.y : null;
  const width =
    typeof rec.width === 'number' && Number.isSafeInteger(rec.width) && rec.width >= 64
      ? rec.width
      : null;
  const height =
    typeof rec.height === 'number' && Number.isSafeInteger(rec.height) && rec.height >= 64
      ? rec.height
      : null;
  if (x === null || y === null || width === null || height === null) return undefined;
  return { x, y, width, height };
}

/**
 * Strips optional extended dispatch fields before strict Zod parsing of `visualOperationProposalSchema`
 * and returns a sanitized `VisualProposalDispatchExtras` object for sidecar persistence.
 */
export function extractProposalDispatchExtras(rawObj: Record<string, unknown>): {
  schemaInput: Record<string, unknown>;
  extras: VisualProposalDispatchExtras | null;
} {
  const schemaInput: Record<string, unknown> = { ...rawObj };
  for (const key of EXTRA_DISPATCH_KEYS) {
    delete schemaInput[key];
  }

  const charCaptions = sanitizeCharCaptions(rawObj.charCaptions);
  const useCoords = typeof rawObj.useCoords === 'boolean' ? rawObj.useCoords : undefined;
  const enginePromptOverride =
    typeof rawObj.enginePromptOverride === 'string' && rawObj.enginePromptOverride.trim()
      ? rawObj.enginePromptOverride.trim().slice(0, 16000)
      : undefined;
  const naturalLanguagePrompt =
    typeof rawObj.naturalLanguagePrompt === 'string' && rawObj.naturalLanguagePrompt.trim()
      ? rawObj.naturalLanguagePrompt.trim().slice(0, 16000)
      : undefined;
  const strength =
    typeof rawObj.strength === 'number' && Number.isFinite(rawObj.strength)
      ? Math.max(0.01, Math.min(1, rawObj.strength))
      : undefined;
  const noise =
    typeof rawObj.noise === 'number' && Number.isFinite(rawObj.noise)
      ? Math.max(0, Math.min(0.99, rawObj.noise))
      : undefined;
  const inpaintRect = sanitizeRect(rawObj.inpaintRect);
  const inpaintFullSize =
    typeof rawObj.inpaintFullSize === 'boolean' ? rawObj.inpaintFullSize : undefined;
  const outpaintEdges = sanitizeOutpaintEdges(rawObj.outpaintEdges ?? rawObj.edges);
  const ratingScope: VisualContentRail | undefined =
    rawObj.ratingScope === 'adult_only'
      ? 'adult_only'
      : rawObj.ratingScope === 'general'
        ? 'general'
        : undefined;
  const hasCref = typeof rawObj.hasCref === 'boolean' ? rawObj.hasCref : undefined;
  const preciseReferences = sanitizePreciseReferences(rawObj.preciseReferences);
  const vibeCount =
    typeof rawObj.vibeCount === 'number' &&
    Number.isFinite(rawObj.vibeCount) &&
    rawObj.vibeCount >= 0
      ? Math.floor(rawObj.vibeCount)
      : undefined;
  const uncachedVibeCount =
    typeof rawObj.uncachedVibeCount === 'number' &&
    Number.isFinite(rawObj.uncachedVibeCount) &&
    rawObj.uncachedVibeCount >= 0
      ? Math.floor(rawObj.uncachedVibeCount)
      : undefined;
  const confirmedOpusTier =
    typeof rawObj.confirmedOpusTier === 'boolean' ? rawObj.confirmedOpusTier : undefined;
  const parentAssetId = sanitizeOptionalShortString(rawObj.parentAssetId, 200);
  const branchId = sanitizeOptionalShortString(rawObj.branchId, 200);
  const branchName = sanitizeOptionalShortString(rawObj.branchName, 200);
  const targetChapterId = sanitizeOptionalShortString(
    rawObj.targetChapterId ?? rawObj.chapterId,
    200,
  );
  const targetEpisodeId = sanitizeOptionalShortString(
    rawObj.targetEpisodeId ?? rawObj.episodeId,
    200,
  );
  const sourceContext = sanitizeSourceContext(rawObj.sourceContext);

  const extras: VisualProposalDispatchExtras = {
    ...(charCaptions ? { charCaptions } : {}),
    ...(useCoords !== undefined ? { useCoords } : {}),
    ...(enginePromptOverride ? { enginePromptOverride } : {}),
    ...(naturalLanguagePrompt ? { naturalLanguagePrompt } : {}),
    ...(strength !== undefined ? { strength } : {}),
    ...(noise !== undefined ? { noise } : {}),
    ...(inpaintRect ? { inpaintRect } : {}),
    ...(inpaintFullSize !== undefined ? { inpaintFullSize } : {}),
    ...(outpaintEdges ? { outpaintEdges } : {}),
    ...(ratingScope ? { ratingScope } : {}),
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(targetEpisodeId ? { targetEpisodeId } : {}),
    ...(hasCref !== undefined ? { hasCref } : {}),
    ...(preciseReferences ? { preciseReferences } : {}),
    ...(vibeCount !== undefined ? { vibeCount } : {}),
    ...(uncachedVibeCount !== undefined ? { uncachedVibeCount } : {}),
    ...(confirmedOpusTier !== undefined ? { confirmedOpusTier } : {}),
    ...(parentAssetId ? { parentAssetId } : {}),
    ...(branchId ? { branchId } : {}),
    ...(branchName ? { branchName } : {}),
    ...(sourceContext !== undefined ? { sourceContext } : {}),
  };

  return {
    schemaInput,
    extras: Object.keys(extras).length > 0 ? extras : null,
  };
}

function isGeminiOrImagenCandidate(key: ModelConfig['keys'][number], modelId: string): boolean {
  const keyName = (key.name || '').toLowerCase();
  const baseUrl = (key.baseUrl || '').toLowerCase();
  return (
    keyName.includes('gemini') ||
    keyName.includes('google') ||
    keyName.includes('imagen') ||
    baseUrl.includes('googleapis.com') ||
    baseUrl.includes('generativelanguage') ||
    /^(?:imagen|gemini)/i.test(modelId)
  );
}

/**
 * 11A-c (0.5.0): Typed error thrown when a caller forces execution of a visual engine
 * that has no real transport implementation in 0.5.0 (such as `google_gemini_imagen_4`).
 */
export class VisualModelNotImplementedError extends Error {
  readonly code = VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE;
  constructor(message: string) {
    super(`${VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE}: ${message}`);
    this.name = 'VisualModelNotImplementedError';
  }
}

/**
 * 11A-c (0.5.0): Rejects forced execution of visual engines that have no real transport in 0.5.0
 * (such as `google_gemini_imagen_4`) with a deterministic `VISUAL_MODEL_NOT_IMPLEMENTED_IN_050` error
 * while keeping legacy records readable/deserializable.
 */
export function assertVisualProviderEngineImplementedIn050(engine: string): void {
  if (engine === 'google_gemini_imagen_4') {
    throw new VisualModelNotImplementedError(
      '0.5.0 版本暂未接入 Google Gemini / Imagen 4 原生生图传输协议，已拒绝执行以防静默失败或误扣费；请改选 NovelAI、OpenAI GPT-Image-1.5 或自定义兼容生图引擎。',
    );
  }
}

/**
 * P0-3: Strictly provider-isolated image target resolution.
 * NEVER falls back across billing providers (e.g. NovelAI -> OpenAI or OpenAI -> NovelAI).
 */
export function resolveConfiguredImageTargetStrict(
  engine: VisualProviderEngine,
  config: ModelConfig,
  resolveModelRef: (ref: ModelRef, cfg: ModelConfig) => ResolvedModel,
  projectPath?: string,
): { resolved: ResolvedModel; imageApi?: 'novelai' } | null {
  // 11A-c (0.5.0): `google_gemini_imagen_4` has no real transport in 0.5.0; never resolve or bill it.
  if (engine === 'google_gemini_imagen_4') return null;

  const candidates: Array<{
    keyId: string;
    modelId: string;
    imageApi?: 'novelai';
    priority: number;
  }> = [];

  const preferredNovelAiModels = ENGINE_TO_NOVELAI_WIRE_MODELS[engine];
  const wantsNovelAi = Boolean(preferredNovelAiModels);
  const wantsOpenAi = engine === 'openai_gpt_image_1_5';

  for (const key of config.keys) {
    if (key.decision || key.protocol !== 'openai-compatible') continue;
    for (const model of key.models) {
      if (model.enabled === false || model.capability !== 'image') continue;
      const isNovelAi = model.imageApi === 'novelai';
      const isGoogle = !isNovelAi && isGeminiOrImagenCandidate(key, model.id);

      if (wantsNovelAi) {
        // STRICT: NovelAI engine MUST ONLY match NovelAI models; never fall back to OpenAI/custom.
        if (!isNovelAi) continue;
        const priority = preferredNovelAiModels!.includes(model.id) ? 0 : 1;
        candidates.push({ keyId: key.id, modelId: model.id, imageApi: 'novelai', priority });
      } else if (wantsOpenAi) {
        // STRICT: OpenAI engine MUST NEVER fall back to NovelAI or Google Imagen.
        if (isNovelAi || isGoogle) continue;
        const isOpenAiNamed =
          /(?:gpt-image|dall-e)/i.test(model.id) || /openai/i.test(key.name || key.baseUrl || '');
        candidates.push({ keyId: key.id, modelId: model.id, priority: isOpenAiNamed ? 0 : 1 });
      } else {
        // custom_compatible: MUST NEVER fall back to NovelAI.
        if (isNovelAi) continue;
        candidates.push({ keyId: key.id, modelId: model.id, priority: 0 });
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);

  let localBlock: LocalOnlyModelBlockedError | undefined;
  const resolve =
    resolveModelRef as unknown as typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution').resolveModel;
  for (const candidate of candidates) {
    try {
      const ref = { keyId: candidate.keyId, modelId: candidate.modelId };
      const resolved = projectPath
        ? resolveModelForProject(ref, { projectPath, config, slot: 'image', resolve })
        : resolveModelRef(ref, config);
      if (resolved.protocol !== 'openai-compatible' || resolved.capability !== 'image') continue;
      const key = config.keys.find((k) => k.id === resolved.keyId);
      const keyless = !resolved.apiKey.trim() && !(key && isLocalProviderKey(key));
      if (!resolved.baseUrl.trim() || keyless) continue;
      return { resolved, ...(candidate.imageApi ? { imageApi: candidate.imageApi } : {}) };
    } catch (err) {
      // Incomplete config entries are skipped; a local-only block surfaces once nothing admits.
      if (err instanceof LocalOnlyModelBlockedError) localBlock ??= err;
      else if (!(err instanceof ModelResolutionError)) throw err;
    }
  }
  if (localBlock) throw localBlock;
  return null;
}

export function resolveConfirmedOpusSubscription(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit;
  try {
    return getStudioPreferences().account.subscription?.isOpus === true;
  } catch {
    return false;
  }
}

/**
 * P1-12: Estimates the Anlas cost of the single item about to be dispatched at `itemIndex`,
 * used for the off-by-one-safe hard circuit breaker (`balance < stopAnlas || balance - nextItemCost < stopAnlas`).
 */
export function estimateNextItemAnlasCost(
  proposal: VisualOperationProposal,
  itemIndex: number,
  extras?: VisualProposalDispatchExtras | null,
): number {
  const batchAvg =
    proposal.estimatedAnlas > 0 && proposal.sampleCount > 0
      ? Math.max(0, Math.ceil(proposal.estimatedAnlas / proposal.sampleCount))
      : 0;
  const itemSpec = proposal.itemPrompts?.[itemIndex];
  const hasPerItemOverride = Boolean(
    itemSpec &&
      (itemSpec.width !== undefined ||
        itemSpec.height !== undefined ||
        itemSpec.steps !== undefined),
  );
  if (!hasPerItemOverride) {
    if (batchAvg > 0) return batchAvg;
    if (proposal.opusFreeEligible && proposal.estimatedAnlas === 0) return 0;
  }
  const width = itemSpec?.width ?? proposal.width;
  const height = itemSpec?.height ?? proposal.height;
  const steps = itemSpec?.steps ?? proposal.steps ?? 28;
  let itemEstimate: number;
  const preciseCount =
    extras?.preciseReferences?.filter((r) => Boolean(r.imageBase64 || r.assetId || r.thumbnail))
      .length ?? 0;
  if (proposal.engine.startsWith('novelai_')) {
    const confirmedOpusTier = resolveConfirmedOpusSubscription(extras?.confirmedOpusTier);
    const baseEst = evaluateOpusZeroAnlas({
      width,
      height,
      steps,
      hasCref: preciseCount > 0 ? false : Boolean(extras?.hasCref),
      vibeCount: extras?.vibeCount,
      uncachedVibeCount: itemIndex === 0 ? extras?.uncachedVibeCount : 0,
      sampleCount: 1,
      confirmedOpusTier,
    }).estimatedAnlas;
    itemEstimate = baseEst + preciseCount * PRECISE_REFERENCE_ANLAS_COST;
  } else {
    const areaFactor = Math.max(1, (width * height) / 1_048_576);
    itemEstimate = Math.max(10, Math.ceil(17 * areaFactor));
  }
  return Math.max(batchAvg, itemEstimate);
}

export interface ValidatedEditSource {
  readonly kind: 'img2img' | 'inpaint' | 'outpaint';
  readonly sourceAsset: VisualAssetRecord;
  readonly sourceBytes: Buffer;
  readonly maskBytes?: Buffer;
  readonly outpaintEdges?: VisualOutpaintEdges;
}

function resolvePipelineOutpaintEdges(
  proposal: VisualOperationProposal,
  extras: VisualProposalDispatchExtras | null | undefined,
  sourceWidth: number,
  sourceHeight: number,
): VisualOutpaintEdges | null {
  if (extras?.outpaintEdges) return extras.outpaintEdges;
  const dw = Math.max(0, proposal.width - sourceWidth);
  const dh = Math.max(0, proposal.height - sourceHeight);
  if (dw === 0 && dh === 0) return null;
  const left = Math.min(1024, Math.floor(dw / 128) * 64);
  const right = Math.min(1024, Math.ceil((dw - left) / 64) * 64);
  const top = Math.min(1024, Math.floor(dh / 128) * 64);
  const bottom = Math.min(1024, Math.ceil((dh - top) / 64) * 64);
  return sanitizeOutpaintEdges({ top, right, bottom, left }) ?? null;
}

/**
 * P1-8 + Outpaint: Validates and loads required source/mask/edges inputs for `img2img`, `inpaint`, and `outpaint` operations.
 * Returns null for standard txt2img operations; returns an error reason when inputs are invalid/unsupported.
 */
export function validateAndResolveEditSource(input: {
  proposal: VisualOperationProposal;
  projectPath: string;
  targetImageApi?: 'novelai';
  targetModelId?: string;
  extras?: VisualProposalDispatchExtras | null;
  resolveAsset?: (projectId: string, assetId: string) => VisualAssetRecord | null;
}): { ok: true; edit: ValidatedEditSource | null } | { ok: false; reason: string } {
  const { proposal, projectPath, targetImageApi, targetModelId } = input;
  const hasMask = typeof proposal.maskBase64 === 'string' && proposal.maskBase64.trim().length > 0;
  const hasSourceAsset =
    typeof proposal.sourceAssetId === 'string' && proposal.sourceAssetId.trim().length > 0;

  if (proposal.engine === 'google_gemini_imagen_4') {
    return {
      ok: false,
      reason: `${VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE}: 0.5.0 版本暂未接入 Google Gemini / Imagen 4 原生生图传输协议，已按 Fail-Closed 拒绝执行。`,
    };
  }

  if (UNSUPPORTED_PIPELINE_OPERATION_KINDS.has(proposal.operationKind)) {
    return {
      ok: false,
      reason: `当前管道执行器暂不支持操作类型 operationKind=${proposal.operationKind}，已按 Fail-Closed 拒绝执行。`,
    };
  }

  const isEditOp =
    proposal.operationKind === 'img2img' ||
    proposal.operationKind === 'inpaint' ||
    proposal.operationKind === 'outpaint';
  if (!isEditOp) {
    if (hasMask || hasSourceAsset) {
      const reasons: string[] = [];
      if (hasMask) reasons.push('maskBase64');
      if (hasSourceAsset) reasons.push('sourceAssetId');
      return {
        ok: false,
        reason: `非编辑操作（operationKind=${proposal.operationKind}）携带了 ${reasons.join(' / ')}，已按 Fail-Closed 拒绝以防静默降级为纯文生图。`,
      };
    }
    return { ok: true, edit: null };
  }

  if (!hasSourceAsset) {
    return {
      ok: false,
      reason: `操作 operationKind=${proposal.operationKind} 缺少有效的 sourceAssetId 底图引用，已 Fail-Closed 拒绝。`,
    };
  }

  const lookup =
    input.resolveAsset ??
    ((pid: string, aid: string) => {
      try {
        return getVisualAsset(pid, aid);
      } catch {
        return null;
      }
    });
  const sourceAsset = lookup(proposal.projectId, proposal.sourceAssetId!.trim());
  if (!sourceAsset || sourceAsset.deletedAt !== null) {
    return {
      ok: false,
      reason: `操作 operationKind=${proposal.operationKind} 指定的底图资产 "${proposal.sourceAssetId}" 不存在或已删除，已 Fail-Closed 拒绝。`,
    };
  }
  const sourceAbs = path.resolve(projectPath, sourceAsset.relativePath);
  try {
    assertWithinProject(projectPath, sourceAbs);
  } catch {
    return {
      ok: false,
      reason: `底图路径 "${sourceAsset.relativePath}" 越出项目目录，已 Fail-Closed 拒绝。`,
    };
  }
  if (!fs.existsSync(sourceAbs)) {
    return {
      ok: false,
      reason: `底图文件缺失："${sourceAsset.relativePath}"，已 Fail-Closed 拒绝。`,
    };
  }
  const sourceBytes = fs.readFileSync(sourceAbs);
  if (sourceBytes.byteLength === 0) {
    return { ok: false, reason: '底图文件为空，已 Fail-Closed 拒绝。' };
  }

  if (proposal.operationKind === 'img2img') {
    if (hasMask) {
      return {
        ok: false,
        reason:
          'img2img 操作不应携带 maskBase64（局部重绘请使用 operationKind=inpaint），已 Fail-Closed 拒绝。',
      };
    }
    return { ok: true, edit: { kind: 'img2img', sourceAsset, sourceBytes } };
  }

  if (proposal.operationKind === 'outpaint') {
    if (targetImageApi && targetImageApi !== 'novelai') {
      return {
        ok: false,
        reason:
          '当前管道 outpaint 仅支持 NovelAI 托管扩图（infill）协议，非 NovelAI 引擎已 Fail-Closed 拒绝。',
      };
    }
    if (targetModelId && !Object.hasOwn(INPAINT_MODELS, targetModelId)) {
      return {
        ok: false,
        reason: `目标模型 "${targetModelId}" 不支持 NovelAI 扩图（infill），已 Fail-Closed 拒绝。`,
      };
    }
    const outpaintEdges = resolvePipelineOutpaintEdges(
      proposal,
      input.extras,
      sourceAsset.width,
      sourceAsset.height,
    );
    if (!outpaintEdges) {
      return {
        ok: false,
        reason:
          'outpaint 操作缺少有效的 64 倍数扩展边距（outpaintEdges 或大于原图尺寸的宽高），已 Fail-Closed 拒绝。',
      };
    }
    return { ok: true, edit: { kind: 'outpaint', sourceAsset, sourceBytes, outpaintEdges } };
  }

  // inpaint
  if (!hasMask) {
    return {
      ok: false,
      reason: 'inpaint 操作缺少有效 maskBase64 蒙版数据，已 Fail-Closed 拒绝。',
    };
  }
  if (targetImageApi && targetImageApi !== 'novelai') {
    return {
      ok: false,
      reason: '当前管道 inpaint 仅支持 NovelAI 托管重绘协议，非 NovelAI 引擎已 Fail-Closed 拒绝。',
    };
  }
  if (targetModelId && !Object.hasOwn(INPAINT_MODELS, targetModelId)) {
    return {
      ok: false,
      reason: `目标模型 "${targetModelId}" 不支持 NovelAI 局部重绘（infill），已 Fail-Closed 拒绝。`,
    };
  }
  const cleanedMaskB64 = proposal
    .maskBase64!.trim()
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
  const maskBytes = Buffer.from(cleanedMaskB64, 'base64');
  if (maskBytes.byteLength < 16) {
    return { ok: false, reason: 'inpaint 蒙版数据无效或过短，已 Fail-Closed 拒绝。' };
  }
  return { ok: true, edit: { kind: 'inpaint', sourceAsset, sourceBytes, maskBytes } };
}

/** Resolves Fail-Closed authoritative `ratingScope` for generated visual assets (never launders adult requests/prompts to `general`). */
export function resolveGeneratedAssetRatingScope(
  input: ResolveGeneratedAssetRatingInput & { parentAsset?: VisualAssetRecord | null },
):
  | { ok: true; ratingScope: VisualContentRail; allowAdult: boolean }
  | { ok: false; reason: string } {
  return resolveFailClosedVisualRatingScope(input);
}

/**
 * P1-7 & P1-8: Builds NovelAI request payload (txt2img / img2img / inpaint) preserving
 * full `charCaptions` and `useCoords`, and runs managed inpaint preparation when needed.
 */
export async function buildNovelAiDispatchRequest(input: {
  modelId: string;
  promptText: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps: number;
  cfgScale: number;
  sampler: string;
  seed: number;
  isLegacyV4: boolean;
  extras?: VisualProposalDispatchExtras | null;
  edit: ValidatedEditSource | null;
  projectId?: string;
  projectPath?: string;
  allowAdult?: boolean;
  resourcesPath?: string;
  resolveAsset?: (projectId: string, assetId: string) => VisualAssetRecord | null;
}): Promise<{
  wireRequest: {
    model: string;
    action: 'generate' | 'img2img' | 'infill';
    input: string;
    parameters: Record<string, unknown> & { readonly n_samples: number };
  };
  inpaintContext?: {
    sourceBytes: Buffer;
    maskBytes: Buffer;
    rect: NovelAiPixelRect;
    generatedSize: { width: number; height: number; model: string };
  };
}> {
  const charCaptions = input.extras?.charCaptions ?? [];
  const hasChars = charCaptions.length > 0;
  const useCoords = Boolean(input.extras?.useCoords && hasChars);

  const positiveCharCaptions = charCaptions.map((c) => ({
    char_caption: c.charCaption,
    centers:
      c.centers && c.centers.length > 0
        ? c.centers.map((pt) => ({ x: pt.x, y: pt.y }))
        : [{ x: 0.5, y: 0.5 }],
  }));
  const negativeCharCaptions = charCaptions.map((c) => ({
    char_caption: c.negativeCaption ?? '',
    centers:
      c.centers && c.centers.length > 0
        ? c.centers.map((pt) => ({ x: pt.x, y: pt.y }))
        : [{ x: 0.5, y: 0.5 }],
  }));

  const parameters: Record<string, unknown> & { n_samples: number } = {
    params_version: 4,
    width: input.width,
    height: input.height,
    steps: input.steps,
    scale: input.cfgScale,
    sampler: input.sampler,
    noise_schedule: 'karras',
    dynamic_thresholding: false,
    n_samples: 1,
    seed: input.seed,
    prompt: input.promptText,
    negative_prompt: input.negativePrompt,
    v4_prompt: {
      caption: { base_caption: input.promptText, char_captions: positiveCharCaptions },
      use_coords: useCoords,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: { base_caption: input.negativePrompt, char_captions: negativeCharCaptions },
      legacy_uc: input.isLegacyV4,
    },
  };
  let effectiveModelId = input.modelId;
  const preciseRefs = input.extras?.preciseReferences ?? [];
  if (preciseRefs.length > 0 && input.edit?.kind !== 'inpaint' && input.edit?.kind !== 'outpaint') {
    let pixels: ReturnType<typeof createNovelAiManagedPixels> | null = null;
    try {
      pixels = createNovelAiManagedPixels();
    } catch {
      pixels = null;
    }
    const encodePreciseBuf = async (rawBuf: Buffer): Promise<string> =>
      pixels ? (await pixels.preciseImage(rawBuf)).b64Json : rawBuf.toString('base64');
    const resolvedB64: Array<string | null> = [];
    const lookupAsset =
      input.resolveAsset ??
      ((pid: string, aid: string) => {
        try {
          return getVisualAsset(pid, aid);
        } catch {
          return null;
        }
      });
    for (const ref of preciseRefs.slice(0, MAX_PRECISE_REFERENCES)) {
      if (ref.imageBase64) {
        const rawBuf = Buffer.from(
          ref.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ''),
          'base64',
        );
        resolvedB64.push(await encodePreciseBuf(rawBuf));
      } else if (ref.assetId && input.projectId && input.projectPath) {
        const asset = lookupAsset(input.projectId, ref.assetId);
        if (asset && asset.deletedAt === null) {
          if (asset.rail === 'adult_only' && input.allowAdult !== true) {
            throw new Error(
              `VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止将 adult_only 资产 "${asset.assetId}" 作为精确参考图外发。`,
            );
          }
          const abs = path.resolve(input.projectPath, asset.relativePath);
          assertStrictlyInside(input.projectPath, abs);
          if (fs.existsSync(abs)) {
            resolvedB64.push(await encodePreciseBuf(fs.readFileSync(abs)));
            continue;
          }
        }
        resolvedB64.push(null);
      } else {
        resolvedB64.push(null);
      }
    }
    const builtPrecise = buildPreciseReferenceParameters(
      preciseRefs,
      effectiveModelId,
      resolvedB64,
    );
    if (builtPrecise.activeCount > 0) {
      if (builtPrecise.forcedEffort === 'High' && effectiveModelId.endsWith('-medium')) {
        effectiveModelId = effectiveModelId.replace(/-medium$/, '');
      }
      parameters.director_reference_images = builtPrecise.director_reference_images;
      parameters.director_reference_descriptions = builtPrecise.director_reference_descriptions;
      parameters.director_reference_strength_values =
        builtPrecise.director_reference_strength_values;
      parameters.director_reference_secondary_strength_values =
        builtPrecise.director_reference_secondary_strength_values;
      parameters.director_reference_information_extracted =
        builtPrecise.director_reference_information_extracted;
    }
  }
  if (!input.edit) {
    return {
      wireRequest: {
        model: effectiveModelId,
        action: 'generate',
        input: input.promptText,
        parameters,
      },
    };
  }
  if (input.edit.kind === 'img2img') {
    const pixels = createNovelAiManagedPixels();
    const preparedBase = await pixels.prepareBaseImage(
      input.edit.sourceBytes,
      input.width,
      input.height,
      effectiveModelId,
    );
    const strength = input.extras?.strength ?? 0.65;
    const noise = input.extras?.noise ?? 0;
    parameters.image = preparedBase.b64Json;
    parameters.strength = Math.max(0.01, Math.min(0.99, strength));
    parameters.noise = Math.max(0, Math.min(0.99, noise));
    parameters.extra_noise_seed = input.seed;
    return {
      wireRequest: {
        model: effectiveModelId,
        action: 'img2img',
        input: input.promptText,
        parameters,
      },
    };
  }
  if (input.edit.kind === 'outpaint') {
    if (!Object.hasOwn(INPAINT_MODELS, effectiveModelId)) {
      throw new Error(
        `VISUAL_PIPELINE_UNSUPPORTED_OPERATION: 模型 "${effectiveModelId}" 不支持 NovelAI outpaint/infill 扩图协议，已按 Fail-Closed 拒绝执行。`,
      );
    }
    const edges = input.edit.outpaintEdges;
    if (!edges) {
      throw new Error(
        'VISUAL_PIPELINE_UNSUPPORTED_OPERATION: 扩图缺少有效边距参数，已按 Fail-Closed 拒绝。',
      );
    }
    outpaintCanvas(
      { width: input.edit.sourceAsset.width, height: input.edit.sourceAsset.height },
      edges,
    );
    let sharp: ReturnType<typeof loadNovelAiPixelEngine>;
    try {
      sharp = loadNovelAiPixelEngine(input.resourcesPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `VISUAL_PIPELINE_UNSUPPORTED_OPERATION: 扩图（outpaint）需要可用的像素引擎构建扩展画布与蒙版（${msg}），已按 Fail-Closed 拒绝降级为 img2img。`,
      );
    }
    const decoded = await sharp(input.edit.sourceBytes)
      .rotate()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const srcW = decoded.info.width;
    const srcH = decoded.info.height;
    // Re-validate post-EXIF-rotation actual dimensions before allocating RGBA buffers
    outpaintCanvas({ width: srcW, height: srcH }, edges);
    const srcData = decoded.data;
    const outW = srcW + edges.left + edges.right;
    const outH = srcH + edges.top + edges.bottom;
    const expandedRgba = Buffer.alloc(outW * outH * 4);
    const maskRgba = Buffer.alloc(outW * outH * 4);
    for (let y = 0; y < outH; y++) {
      const inY = y >= edges.top && y < edges.top + srcH;
      const clampedSy = Math.max(0, Math.min(srcH - 1, y - edges.top));
      for (let x = 0; x < outW; x++) {
        const inX = x >= edges.left && x < edges.left + srcW;
        const clampedSx = Math.max(0, Math.min(srcW - 1, x - edges.left));
        const srcIdx = (clampedSy * srcW + clampedSx) * 4;
        const dstIdx = (y * outW + x) * 4;
        expandedRgba[dstIdx] = srcData[srcIdx]!;
        expandedRgba[dstIdx + 1] = srcData[srcIdx + 1]!;
        expandedRgba[dstIdx + 2] = srcData[srcIdx + 2]!;
        expandedRgba[dstIdx + 3] = 255;
        if (!inX || !inY) {
          maskRgba[dstIdx] = 255;
          maskRgba[dstIdx + 1] = 255;
          maskRgba[dstIdx + 2] = 255;
          maskRgba[dstIdx + 3] = 255;
        }
      }
    }
    const expandedPng = await sharp(expandedRgba, {
      raw: { width: outW, height: outH, channels: 4 },
    })
      .png()
      .toBuffer();
    const maskPng = await sharp(maskRgba, { raw: { width: outW, height: outH, channels: 4 } })
      .png()
      .toBuffer();
    const canFullSize = outW <= 2048 && outH <= 2048 && outW * outH <= 1536 * 2048;
    const targetSize = inpaintSize(outW, outH, canFullSize);
    const baseRequest: NovelAiInpaintBaseRequest = {
      action: 'generate',
      model: effectiveModelId,
      input: input.promptText,
      parameters: {
        ...parameters,
        width: targetSize.width,
        height: targetSize.height,
      },
    };
    const prepared = await prepareNovelAiManagedInpaint(
      {
        request: baseRequest,
        source: expandedPng,
        mask: maskPng,
        rect: { x: 0, y: 0, width: outW, height: outH },
        strength: input.extras?.strength ?? 1,
        size: targetSize,
      },
      input.resourcesPath,
    );
    return {
      wireRequest: {
        ...prepared.request,
        parameters: {
          ...prepared.request.parameters,
          n_samples: 1,
        },
      },
    };
  }
  // inpaint via novelAiManagedInpaint.ts
  const sharp = loadNovelAiPixelEngine(input.resourcesPath);
  const meta = await sharp(input.edit.sourceBytes).metadata();
  const rect: NovelAiPixelRect = input.extras?.inpaintRect ?? {
    x: 0,
    y: 0,
    width: meta.width,
    height: meta.height,
  };
  const baseRequest: NovelAiInpaintBaseRequest = {
    action: 'generate',
    model: input.modelId,
    input: input.promptText,
    parameters,
  };
  const prepared = await prepareNovelAiManagedInpaint({
    request: baseRequest,
    source: input.edit.sourceBytes,
    mask: input.edit.maskBytes!,
    rect,
    strength: input.extras?.strength ?? 1,
    fullSize: input.extras?.inpaintFullSize,
  });
  return {
    wireRequest: {
      ...prepared.request,
      parameters: {
        ...prepared.request.parameters,
        n_samples:
          typeof prepared.request.parameters.n_samples === 'number' &&
          Number.isFinite(prepared.request.parameters.n_samples)
            ? prepared.request.parameters.n_samples
            : 1,
      },
    },
    inpaintContext: {
      sourceBytes: input.edit.sourceBytes,
      maskBytes: input.edit.maskBytes!,
      rect: prepared.rect,
      generatedSize: prepared.generated,
    },
  };
}
export async function finalizeNovelAiInpaintComposite(
  generatedBytes: Buffer,
  inpaintContext: NonNullable<
    Awaited<ReturnType<typeof buildNovelAiDispatchRequest>>['inpaintContext']
  >,
): Promise<{ bytes: Buffer; width: number; height: number; mimeType: 'image/png' }> {
  return compositeNovelAiManagedInpaint({
    source: inpaintContext.sourceBytes,
    generated: generatedBytes,
    mask: inpaintContext.maskBytes,
    rect: inpaintContext.rect,
    generatedSize: inpaintContext.generatedSize,
  });
}
/**
 * P1-7: Resolves the effective prompt text for non-NovelAI engines (OpenAI / Gemini / Custom),
 * preferring engine-specific compiled prompts and including character descriptions when present.
 */
export function resolveNonNovelAiPromptText(
  basePrompt: string,
  extras?: VisualProposalDispatchExtras | null,
): string {
  const override = extras?.enginePromptOverride?.trim() || extras?.naturalLanguagePrompt?.trim();
  if (override) return override.slice(0, 16000);
  const chars = extras?.charCaptions ?? [];
  if (chars.length === 0) return basePrompt;
  const charBlock = chars.map((c, idx) => `Character ${idx + 1}: ${c.charCaption}`).join('; ');
  return `${basePrompt}\n${charBlock}`.slice(0, 16000);
}
