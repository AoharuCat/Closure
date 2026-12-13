import type { ResolvedModel } from '@closure/shared-contracts';
import { classifyGenerationFailure, ProtocolHttpError, ProtocolSchemaError } from './errors';
import { mergeHeadersCaseInsensitive } from './headers';
import {
  getInsecureDispatcher,
  resolveActiveFetch,
  resolveEffectiveDispatcherForUrl,
} from './http';
import { clientIdentityHeaders } from './nonTextGeneration';
import type { ProtocolCallContext } from './types';
import { withEntryUsageMetering } from './usageSink';

export interface NovelAiImageRequest {
  readonly model: string;
  readonly action: 'generate' | 'img2img' | 'infill';
  readonly input: string;
  readonly parameters: Readonly<Record<string, unknown>> & { readonly n_samples: number };
}

export interface NovelAiAugmentImageRequest {
  readonly req_type: 'bg-removal' | 'lineart' | 'sketch' | 'colorize' | 'emotion' | 'declutter';
  readonly width: number;
  readonly height: number;
  readonly image: string;
  readonly prompt?: string;
  readonly defry?: number;
}

export interface NovelAiUpscaleRequest {
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly scale: 2 | 4;
}

export interface MappedProviderImageDimensions {
  readonly width: number;
  readonly height: number;
  readonly openaiSize: '1024x1536' | '1536x1024' | '1024x1024';
  readonly geminiAspectRatio: '9:16' | '3:4' | '2:3' | '1:1' | '16:9' | '4:3' | '3:2';
}

/**
 * Maps requested canvas dimensions (including `9:16` vertical covers like `768x1344` / `832x1472`)
 * cleanly to provider-native size / aspect ratio specs for NovelAI, OpenAI GPT-Image-1.5, and Gemini.
 */
export function mapAspectDimensionsForProvider(
  width: number,
  height: number,
): MappedProviderImageDimensions {
  const safeW = Math.max(64, Math.round(width / 64) * 64);
  const safeH = Math.max(64, Math.round(height / 64) * 64);
  const ratio = safeW / safeH;

  let openaiSize: MappedProviderImageDimensions['openaiSize'];
  let geminiAspectRatio: MappedProviderImageDimensions['geminiAspectRatio'];
  if (ratio <= 0.62) {
    openaiSize = '1024x1536';
    geminiAspectRatio = '9:16';
  } else if (ratio < 0.72) {
    openaiSize = '1024x1536';
    geminiAspectRatio = '2:3';
  } else if (ratio < 0.9) {
    openaiSize = '1024x1536';
    geminiAspectRatio = '3:4';
  } else if (ratio <= 1.12) {
    openaiSize = '1024x1024';
    geminiAspectRatio = '1:1';
  } else if (ratio < 1.42) {
    openaiSize = '1536x1024';
    geminiAspectRatio = '4:3';
  } else if (ratio < 1.62) {
    openaiSize = '1536x1024';
    geminiAspectRatio = '3:2';
  } else {
    openaiSize = '1536x1024';
    geminiAspectRatio = '16:9';
  }
  return { width: safeW, height: safeH, openaiSize, geminiAspectRatio };
}

/** Explicit NovelAI image transport. Main selects the format; model names never select it. */
export async function requestNovelAiImageBytes(
  model: ResolvedModel,
  request: NovelAiImageRequest,
  ctx: ProtocolCallContext,
): Promise<Uint8Array> {
  if (
    ctx.imageAttemptPolicy !== 'single-dispatch' ||
    model.capability !== 'image' ||
    model.protocol !== 'openai-compatible' ||
    model.modelId !== request.model ||
    !Number.isSafeInteger(request.parameters.n_samples) ||
    request.parameters.n_samples < 1 ||
    request.parameters.n_samples > 3
  ) {
    throw new ProtocolSchemaError(
      'NovelAI image requires an explicit single-dispatch image target and bounded batch',
    );
  }
  const preciseImages = request.parameters.director_reference_images;
  if (preciseImages !== undefined && (!Array.isArray(preciseImages) || preciseImages.length > 16)) {
    throw new ProtocolSchemaError(
      'NovelAI precise references must be an array of at most 16 images',
    );
  }
  return requestNovelAiOperationBytes(
    model,
    request,
    ctx,
    '/ai/generate-image',
    request.parameters.n_samples,
  );
}

/** Single-dispatch NovelAI Director Tool (`/ai/augment-image`: bg-removal, emotion, lineart, sketch, colorize, declutter). */
export async function requestNovelAiAugmentImageBytes(
  model: ResolvedModel,
  request: NovelAiAugmentImageRequest,
  ctx: ProtocolCallContext,
): Promise<Uint8Array> {
  if (
    ctx.imageAttemptPolicy !== 'single-dispatch' ||
    model.capability !== 'image' ||
    model.protocol !== 'openai-compatible' ||
    !request.image ||
    !Number.isSafeInteger(request.width) ||
    !Number.isSafeInteger(request.height) ||
    request.width < 64 ||
    request.height < 64
  ) {
    throw new ProtocolSchemaError(
      'NovelAI augment-image requires an explicit single-dispatch image target and valid dimensions',
    );
  }
  return requestNovelAiOperationBytes(model, request, ctx, '/ai/augment-image', 1);
}

/** Single-dispatch NovelAI Upscale (`/ai/upscale`). */
export async function requestNovelAiUpscaleBytes(
  model: ResolvedModel,
  request: NovelAiUpscaleRequest,
  ctx: ProtocolCallContext,
): Promise<Uint8Array> {
  if (
    ctx.imageAttemptPolicy !== 'single-dispatch' ||
    model.capability !== 'image' ||
    model.protocol !== 'openai-compatible' ||
    !request.image ||
    !Number.isSafeInteger(request.width) ||
    !Number.isSafeInteger(request.height) ||
    (request.scale !== 2 && request.scale !== 4)
  ) {
    throw new ProtocolSchemaError(
      'NovelAI upscale requires an explicit single-dispatch image target and scale 2 or 4',
    );
  }
  return requestNovelAiOperationBytes(model, request, ctx, '/ai/upscale', 1);
}

export interface NovelAiVibeRequest {
  readonly image: string;
  readonly model: string;
  readonly information_extracted: number;
}

/** Raw-Vibe encode is a separate, single native physical attempt, not an image quota grant. */
export async function requestNovelAiVibeBytes(
  model: ResolvedModel,
  request: NovelAiVibeRequest,
  ctx: ProtocolCallContext,
): Promise<Uint8Array> {
  if (
    ctx.imageAttemptPolicy !== 'single-dispatch' ||
    model.capability !== 'image' ||
    model.protocol !== 'openai-compatible' ||
    !request.image ||
    model.modelId !== request.model ||
    !Number.isFinite(request.information_extracted) ||
    request.information_extracted < 0 ||
    request.information_extracted > 1
  ) {
    throw new ProtocolSchemaError(
      'NovelAI Vibe requires a qualified single-dispatch image target and actual operand',
    );
  }
  return requestNovelAiOperationBytes(model, request, ctx, '/ai/encode-vibe', 0);
}

async function requestNovelAiOperationBytes(
  model: ResolvedModel,
  request:
    | NovelAiImageRequest
    | NovelAiVibeRequest
    | NovelAiAugmentImageRequest
    | NovelAiUpscaleRequest,
  ctx: ProtocolCallContext,
  endpoint: '/ai/generate-image' | '/ai/encode-vibe' | '/ai/augment-image' | '/ai/upscale',
  imageCount: number,
): Promise<Uint8Array> {
  return withEntryUsageMetering(
    { model, ctx, imageCount },
    (error) => classifyGenerationFailure(error).kind,
    async () => {
      const headers = new Headers(
        mergeHeadersCaseInsensitive(
          { authorization: `Bearer ${model.apiKey}` },
          clientIdentityHeaders(model),
          model.customHeaders,
        ),
      );
      headers.set('content-type', 'application/json');
      headers.set(
        'accept',
        endpoint === '/ai/encode-vibe' ? 'application/octet-stream' : 'application/zip',
      );
      const targetUrl = `${model.baseUrl.replace(/\/+$/, '')}${endpoint}`;
      const rawDispatcher = model.verifySsl === true ? getInsecureDispatcher() : undefined;
      const effectiveDispatcher = resolveEffectiveDispatcherForUrl(targetUrl, rawDispatcher);
      const init: RequestInit & { dispatcher?: unknown } = {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        signal: ctx.signal,
        ...(effectiveDispatcher !== undefined ? { dispatcher: effectiveDispatcher } : {}),
      };
      // Closed non-streaming endpoints retain the complete response, never the first streamed item.
      const response = await resolveActiveFetch(undefined, effectiveDispatcher !== undefined)(
        targetUrl,
        init,
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProtocolHttpError(
          `NovelAI image request failed with ${response.status}`,
          response.status,
        );
      }
      if (!response.body) throw new ProtocolSchemaError('NovelAI image response is empty');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > 100 * 1024 * 1024) {
            await reader.cancel();
            throw new ProtocolSchemaError('NovelAI image response byte bound');
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    },
  );
}
