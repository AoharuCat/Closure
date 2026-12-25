/**
 * Wave 1B · Direct Lightweight Director Tool & ImageOp (`outpaint` / `upscale` / `enhance`) Runner.
 *
 * Security & Resilience Invariants:
 * - Single-dispatch paid calls (`imageAttemptPolicy: 'single-dispatch'`).
 * - Enforces `reserveImageConnection` mutual exclusion & `unknown`-outcome lock before remote dispatch.
 * - Enforces `assertWritableSafePath` + `assertStrictlyInside` + `registerSelfWrite` on every disk write.
 * - `outpaint` builds a real expanded canvas + alpha mask via `loadNovelAiPixelEngine` + `prepareNovelAiManagedInpaint`
 *   and dispatches `action: 'infill'` against `INPAINT_MODELS[model.modelId]` (Fail-Closed, never falls back to `img2img`).
 */
import { createHash, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  requestNovelAiAugmentImageBytes,
  requestNovelAiImageBytes,
  requestNovelAiUpscaleBytes,
} from '@closure/model-protocols';
import { fitGenerationSize } from '@closure/novelai-core/generationSize';
import { INPAINT_MODELS, inpaintSize } from '@closure/novelai-core/inpaint';
import { outpaintCanvas } from '@closure/novelai-core/outpaint';
import type {
  DirectorToolRunInput,
  ImageOpRunInput,
  ModelConfig,
  ModelRef,
  ResolvedModel,
  VisualAssetRecord,
  VisualProviderEngine,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  getVisualAsset,
  recordVisualDerivation,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { registerSelfWriteViaPort as registerSelfWrite } from '@closure/shell-core/core/l4MediaPorts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { assertStrictlyInside, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { reserveImageConnection, waitForImageConnection } from './imageOperationConnection';
import type { EffectiveVisualPlan } from './imageOperationPacing';
import { parseNovelAiImageResponse } from './novelAiImageResponse';
import {
  prepareNovelAiManagedInpaint,
  type NovelAiInpaintBaseRequest,
} from './novelAiManagedInpaint';
import { loadNovelAiPixelEngine } from './novelAiManagedPixels';
import { resolveConfiguredImageTargetStrict } from './visualPipelineExecutionHelpers';

export interface DirectVisualOpDeps {
  readonly readModelConfig?: () => ModelConfig;
  readonly resolveModelRef?: (ref: ModelRef, config: ModelConfig) => ResolvedModel;
  readonly requestAugment?: typeof requestNovelAiAugmentImageBytes;
  readonly requestUpscale?: typeof requestNovelAiUpscaleBytes;
  readonly requestGenerate?: typeof requestNovelAiImageBytes;
  /** Optional resourcesPath override for `loadNovelAiPixelEngine` / `prepareNovelAiManagedInpaint`. */
  readonly resourcesPath?: string;
}

function buildDirectVisualPlan(
  operation: EffectiveVisualPlan['operation'],
  purpose: string,
  sourceAssetId: string,
): EffectiveVisualPlan {
  return {
    subject: sourceAssetId,
    scene: purpose,
    purpose,
    composition: purpose,
    outfit: '',
    lighting: '',
    style: '',
    references: sourceAssetId,
    operation,
    detailChange: 'major',
  };
}

function resolveNovelAiTarget(
  engine: string | undefined,
  deps: DirectVisualOpDeps,
  projectPath?: string,
): ResolvedModel {
  const config = (deps.readModelConfig ?? readModelConfigFromDisk)();
  const resolveRef = deps.resolveModelRef ?? resolveModel;
  const preferredEngine = (
    engine && engine.startsWith('novelai_') ? engine : 'novelai_v5_full'
  ) as VisualProviderEngine;
  const target = resolveConfiguredImageTargetStrict(
    preferredEngine,
    config,
    resolveRef,
    projectPath,
  );
  if (!target || target.imageApi !== 'novelai') {
    throw new Error(
      'VISUAL_PROVIDER_NOT_CONFIGURED: 未配置可用的 NovelAI 生图连接或 API Key，无法执行轻量导演/精修工具。',
    );
  }
  return target.resolved;
}

function loadSourceAssetChecked(
  projectId: string,
  projectDir: string,
  assetId: string,
  allowAdult: boolean,
): {
  asset: VisualAssetRecord;
  bytes: Buffer;
} {
  const asset = getVisualAsset(projectId, assetId);
  if (!asset || asset.deletedAt !== null) {
    throw new Error(`VISUAL_OP_SOURCE_NOT_FOUND: 源图片资产不存在或已删除：${assetId}`);
  }
  if (asset.rail === 'adult_only' && !allowAdult) {
    throw new Error(
      'VISUAL_OP_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止对 adult_only 资产执行导演/精修操作。',
    );
  }
  const abs = path.resolve(projectDir, asset.relativePath);
  assertStrictlyInside(projectDir, abs);
  if (!fs.existsSync(abs)) {
    throw new Error(`VISUAL_OP_SOURCE_FILE_MISSING: 源图片文件缺失：${asset.relativePath}`);
  }
  return { asset, bytes: fs.readFileSync(abs) };
}

function persistDerivedImages(input: {
  projectId: string;
  projectDir: string;
  parentAsset: VisualAssetRecord;
  derivationKind: VisualAssetRecord['derivationKind'];
  originKind: VisualAssetRecord['originKind'];
  subdir: string;
  prefix: string;
  images: readonly { b64Json?: string; mimeType?: string }[];
  width: number;
  height: number;
  metadata?: Record<string, unknown>;
}): VisualAssetRecord[] {
  assertWritableSafePath(input.projectDir);
  const saved: VisualAssetRecord[] = [];
  for (let i = 0; i < input.images.length; i++) {
    const b64 = input.images[i]?.b64Json;
    if (!b64) continue;
    const bytes = Buffer.from(b64, 'base64');
    const relPath = `assets/images/${input.subdir}/${input.prefix}-${Date.now()}-${i + 1}.png`;
    const absPath = path.resolve(input.projectDir, relPath);
    assertStrictlyInside(input.projectDir, absPath);
    assertWritableSafePath(absPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    registerSelfWrite(absPath);
    atomicWriteFileSync(absPath, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const upserted = upsertVisualAsset({
      projectId: input.projectId,
      sha256,
      relativePath: relPath,
      mimeType: 'image/png',
      byteLength: bytes.byteLength,
      width: input.width,
      height: input.height,
      originKind: input.originKind,
      parentAssetId: input.parentAsset.assetId,
      derivationKind: input.derivationKind,
      ratingScope: input.parentAsset.rail,
      metadataSource: 'png_text',
      metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
      deduplicateBySha256: false,
    });
    recordVisualDerivation({
      projectId: input.projectId,
      parentAssetId: input.parentAsset.assetId,
      childAssetId: upserted.asset.assetId,
      derivationKind: input.derivationKind,
      paramsJson: input.metadata ? JSON.stringify(input.metadata) : null,
    });
    saved.push(upserted.asset);
  }
  return saved;
}

async function runUnderImageConnectionLock<T>(input: {
  model: ResolvedModel;
  callId: string;
  plan: EffectiveVisualPlan;
  signal?: AbortSignal;
  dispatch: () => Promise<T>;
}): Promise<T> {
  const connectionId = input.model.keyId || input.model.baseUrl || input.model.modelId;
  const owner = { callId: input.callId };
  let reservation = reserveImageConnection(connectionId, owner);
  while (reservation.kind === 'busy') {
    if (input.signal) {
      await waitForImageConnection(reservation.done, input.signal);
    } else {
      await reservation.done;
    }
    reservation = reserveImageConnection(connectionId, owner);
  }
  if (reservation.kind === 'unknown') {
    throw new Error(
      `VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE: 生图连接 "${connectionId}" 存在未核对的远端调用状态（unknown），已按 Fail-Closed 拒绝自动继续发包。`,
    );
  }
  if (input.signal?.aborted) {
    reservation.finish('not-sent', Date.now(), input.plan);
    throw new Error('VISUAL_OP_ABORTED: 生图操作在发包前已中止。');
  }
  try {
    const result = await input.dispatch();
    reservation.finish('completed', Date.now(), input.plan);
    return result;
  } catch (err) {
    reservation.finish('unknown', Date.now(), input.plan);
    throw err;
  }
}

/**
 * Builds an expanded RGBA canvas PNG (edge-clamped borders around the original image)
 * and a matching RGBA alpha mask PNG (alpha=255 on newly expanded edges, alpha=0 on preserved interior)
 * using the managed pixel engine, then prepares a true NovelAI `action: 'infill'` `-inpainting` payload.
 */
async function buildOutpaintInfillPayload(input: {
  model: ResolvedModel;
  sourceBytes: Buffer;
  sourceWidth: number;
  sourceHeight: number;
  edges: { top: number; right: number; bottom: number; left: number };
  promptText: string;
  negativePrompt: string;
  steps: number;
  cfgScale: number;
  seed: number;
  strength: number;
  resourcesPath?: string;
}): Promise<{
  wireRequest: {
    action: 'infill';
    model: string;
    input: string;
    parameters: Record<string, unknown> & { n_samples: number };
  };
  width: number;
  height: number;
}> {
  if (!Object.hasOwn(INPAINT_MODELS, input.model.modelId)) {
    throw new Error(
      `VISUAL_PIPELINE_UNSUPPORTED_OPERATION: 模型 "${input.model.modelId}" 不支持 NovelAI outpaint/infill 扩图协议，已按 Fail-Closed 拒绝执行。`,
    );
  }
  const canvas = outpaintCanvas(
    { width: input.sourceWidth, height: input.sourceHeight },
    input.edges,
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

  const decoded = await sharp(input.sourceBytes)
    .rotate()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const srcW = decoded.info.width;
  const srcH = decoded.info.height;
  const srcData = decoded.data;
  const outW = srcW + input.edges.left + input.edges.right;
  const outH = srcH + input.edges.top + input.edges.bottom;

  const expandedRgba = Buffer.alloc(outW * outH * 4);
  const maskRgba = Buffer.alloc(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const inY = y >= input.edges.top && y < input.edges.top + srcH;
    const clampedSy = Math.max(0, Math.min(srcH - 1, y - input.edges.top));
    for (let x = 0; x < outW; x++) {
      const inX = x >= input.edges.left && x < input.edges.left + srcW;
      const clampedSx = Math.max(0, Math.min(srcW - 1, x - input.edges.left));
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

  const expandedPng = await sharp(expandedRgba, { raw: { width: outW, height: outH, channels: 4 } })
    .png()
    .toBuffer();
  const maskPng = await sharp(maskRgba, { raw: { width: outW, height: outH, channels: 4 } })
    .png()
    .toBuffer();
  const canFullSize = outW <= 2048 && outH <= 2048 && outW * outH <= 1536 * 2048;
  const targetSize = inpaintSize(outW, outH, canFullSize);

  const baseRequest: NovelAiInpaintBaseRequest = {
    action: 'generate',
    model: input.model.modelId,
    input: input.promptText,
    parameters: {
      params_version: 4,
      width: targetSize.width,
      height: targetSize.height,
      steps: input.steps,
      scale: input.cfgScale,
      sampler: 'k_euler_ancestral',
      noise_schedule: 'karras',
      n_samples: 1,
      seed: input.seed,
      prompt: input.promptText,
      negative_prompt: input.negativePrompt,
      v4_prompt: {
        caption: { base_caption: input.promptText, char_captions: [] },
        use_coords: false,
        use_order: true,
      },
      v4_negative_prompt: {
        caption: { base_caption: input.negativePrompt, char_captions: [] },
        legacy_uc: false,
      },
    },
  };
  const prepared = await prepareNovelAiManagedInpaint(
    {
      request: baseRequest,
      source: expandedPng,
      mask: maskPng,
      rect: { x: 0, y: 0, width: outW, height: outH },
      strength: input.strength,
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
    width: prepared.generated.width,
    height: prepared.generated.height,
  };
}
/**
 * Direct lightweight NovelAI Director Tool runner (`bg-removal` returning up to 3 variants,
 * 24 `emotion`, `lineart`, `sketch`, `colorize`, `declutter`).
 */
export async function runDirectorToolDirect(
  req: DirectorToolRunInput,
  ctx: { projectDir: string; allowAdult: boolean; signal?: AbortSignal; deps?: DirectVisualOpDeps },
): Promise<{ ok: true; tool: DirectorToolRunInput['tool']; assets: VisualAssetRecord[] }> {
  assertWritableSafePath(ctx.projectDir);
  const deps = ctx.deps ?? {};
  const model = resolveNovelAiTarget(req.engine, deps, ctx.projectDir);
  const { asset: sourceAsset, bytes: sourceBytes } = loadSourceAssetChecked(
    req.projectId,
    ctx.projectDir,
    req.sourceAssetId,
    ctx.allowAdult,
  );
  const effectivePrompt =
    req.tool === 'emotion' && req.emotion
      ? `${req.emotion};;${(req.prompt ?? '').trim()}`
      : req.prompt?.trim() || undefined;
  const callId = `director:${req.tool}:${randomUUID()}`;
  const rawZip = await runUnderImageConnectionLock({
    model,
    callId,
    plan: buildDirectVisualPlan('edit', `director:${req.tool}`, sourceAsset.assetId),
    signal: ctx.signal,
    dispatch: () =>
      (deps.requestAugment ?? requestNovelAiAugmentImageBytes)(
        model,
        {
          req_type: req.tool,
          width: sourceAsset.width,
          height: sourceAsset.height,
          image: sourceBytes.toString('base64'),
          ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
          ...(req.defry !== undefined ? { defry: req.defry } : {}),
        },
        {
          signal: ctx.signal,
          callId,
          taskType: 'image-gen',
          imageAttemptPolicy: 'single-dispatch',
        },
      ),
  });
  const expectedCount = req.tool === 'bg-removal' ? 3 : 1;
  const parsed = await parseNovelAiImageResponse(Buffer.from(rawZip), model.modelId, expectedCount);
  const saved = persistDerivedImages({
    projectId: req.projectId,
    projectDir: ctx.projectDir,
    parentAsset: sourceAsset,
    derivationKind: 'director_op',
    originKind: 'director_op',
    subdir: 'visual-director-tools',
    prefix: req.tool,
    images: parsed.images,
    width: sourceAsset.width,
    height: sourceAsset.height,
    metadata: {
      tool: req.tool,
      emotion: req.emotion ?? null,
      defry: req.defry ?? null,
      prompt: req.prompt ?? '',
    },
  });
  return { ok: true, tool: req.tool, assets: saved };
}
/**
 * Direct lightweight `outpaint` / `upscale` / `enhance` runner.
 */
export async function runImageOpDirect(
  req: ImageOpRunInput,
  ctx: { projectDir: string; allowAdult: boolean; signal?: AbortSignal; deps?: DirectVisualOpDeps },
): Promise<{ ok: true; operation: ImageOpRunInput['operation']; assets: VisualAssetRecord[] }> {
  assertWritableSafePath(ctx.projectDir);
  const deps = ctx.deps ?? {};
  const model = resolveNovelAiTarget(req.engine, deps, ctx.projectDir);
  const { asset: sourceAsset, bytes: sourceBytes } = loadSourceAssetChecked(
    req.projectId,
    ctx.projectDir,
    req.sourceAssetId,
    ctx.allowAdult,
  );
  const callId = `imageop:${req.operation}:${randomUUID()}`;
  const callCtx = {
    signal: ctx.signal,
    callId,
    taskType: 'image-gen' as const,
    imageAttemptPolicy: 'single-dispatch' as const,
  };
  if (req.operation === 'upscale') {
    const scale: 2 | 4 = req.scale === 2 ? 2 : 4;
    const rawZip = await runUnderImageConnectionLock({
      model,
      callId,
      plan: buildDirectVisualPlan('edit', `upscale:${scale}x`, sourceAsset.assetId),
      signal: ctx.signal,
      dispatch: () =>
        (deps.requestUpscale ?? requestNovelAiUpscaleBytes)(
          model,
          {
            image: sourceBytes.toString('base64'),
            width: sourceAsset.width,
            height: sourceAsset.height,
            scale,
          },
          callCtx,
        ),
    });
    const parsed = await parseNovelAiImageResponse(Buffer.from(rawZip), model.modelId, 1);
    const saved = persistDerivedImages({
      projectId: req.projectId,
      projectDir: ctx.projectDir,
      parentAsset: sourceAsset,
      derivationKind: 'upscale',
      originKind: 'upscaled',
      subdir: 'visual-ops',
      prefix: `upscale-${scale}x`,
      images: parsed.images,
      width: sourceAsset.width * scale,
      height: sourceAsset.height * scale,
      metadata: { operation: 'upscale', scale },
    });
    return { ok: true, operation: 'upscale', assets: saved };
  }
  const seed = req.seed ?? randomInt(0, 0x100000000);
  const promptText = req.prompt?.trim() || 'masterpiece, best quality';
  const negativePrompt = req.negativePrompt?.trim() || 'lowres, bad quality, worst quality';
  if (req.operation === 'outpaint') {
    const edges = req.edges ?? { top: 0, right: 0, bottom: 0, left: 0 };
    const strength = req.strength ?? 1;
    const preparedOutpaint = await buildOutpaintInfillPayload({
      model,
      sourceBytes,
      sourceWidth: sourceAsset.width,
      sourceHeight: sourceAsset.height,
      edges,
      promptText,
      negativePrompt,
      steps: req.steps ?? 28,
      cfgScale: req.cfgScale ?? 5.5,
      seed,
      strength,
      resourcesPath: deps.resourcesPath,
    });
    const infillTarget: ResolvedModel = { ...model, modelId: preparedOutpaint.wireRequest.model };
    const rawZip = await runUnderImageConnectionLock({
      model: infillTarget,
      callId,
      plan: buildDirectVisualPlan('inpaint', 'outpaint', sourceAsset.assetId),
      signal: ctx.signal,
      dispatch: () =>
        (deps.requestGenerate ?? requestNovelAiImageBytes)(
          infillTarget,
          preparedOutpaint.wireRequest,
          callCtx,
        ),
    });
    const parsed = await parseNovelAiImageResponse(Buffer.from(rawZip), infillTarget.modelId, 1);
    const saved = persistDerivedImages({
      projectId: req.projectId,
      projectDir: ctx.projectDir,
      parentAsset: sourceAsset,
      derivationKind: 'outpaint',
      originKind: 'outpaint',
      subdir: 'visual-ops',
      prefix: 'outpaint',
      images: parsed.images,
      width: preparedOutpaint.width,
      height: preparedOutpaint.height,
      metadata: { operation: 'outpaint', model: infillTarget.modelId, strength, seed, edges },
    });
    return { ok: true, operation: 'outpaint', assets: saved };
  }
  // enhance via single-dispatch NovelAI img2img
  const mag = req.magnitude ?? 2;
  const scaleNum = typeof req.scale === 'number' ? req.scale : 1.5;
  const fitted = fitGenerationSize(
    Math.round(sourceAsset.width * scaleNum),
    Math.round(sourceAsset.height * scaleNum),
  );
  const strength = req.strength ?? [0.2, 0.4, 0.5, 0.6, 0.7][Math.min(4, Math.max(0, mag - 1))]!;
  const noise = req.noise ?? [0, 0, 0, 0.1, 0.1][Math.min(4, Math.max(0, mag - 1))]!;
  const rawZip = await runUnderImageConnectionLock({
    model,
    callId,
    plan: buildDirectVisualPlan('edit', 'enhance', sourceAsset.assetId),
    signal: ctx.signal,
    dispatch: () =>
      (deps.requestGenerate ?? requestNovelAiImageBytes)(
        model,
        {
          model: model.modelId,
          action: 'img2img',
          input: promptText,
          parameters: {
            params_version: 4,
            width: fitted.width,
            height: fitted.height,
            steps: req.steps ?? 28,
            scale: req.cfgScale ?? 5.5,
            sampler: 'k_euler_ancestral',
            noise_schedule: 'karras',
            n_samples: 1,
            seed,
            extra_noise_seed: seed,
            image: sourceBytes.toString('base64'),
            strength,
            noise,
            prompt: promptText,
            negative_prompt: negativePrompt,
            v4_prompt: {
              caption: { base_caption: promptText, char_captions: [] },
              use_coords: false,
              use_order: true,
            },
            v4_negative_prompt: {
              caption: { base_caption: negativePrompt, char_captions: [] },
              legacy_uc: false,
            },
          },
        },
        callCtx,
      ),
  });
  const parsed = await parseNovelAiImageResponse(Buffer.from(rawZip), model.modelId, 1);
  const saved = persistDerivedImages({
    projectId: req.projectId,
    projectDir: ctx.projectDir,
    parentAsset: sourceAsset,
    derivationKind: 'enhance',
    originKind: 'generated',
    subdir: 'visual-ops',
    prefix: 'enhance',
    images: parsed.images,
    width: fitted.width,
    height: fitted.height,
    metadata: { operation: 'enhance', strength, noise, seed, scale: req.scale ?? null },
  });
  return { ok: true, operation: 'enhance', assets: saved };
}
