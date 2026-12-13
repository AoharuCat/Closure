import type {
  EmbeddingRequest,
  EmbeddingResponse,
  ImageGenerationRequest,
  ImageGenerationResponse,
  ResolvedModel,
} from '@closure/shared-contracts';
import {
  base64ToBlob,
  getInsecureDispatcher,
  normalizeBaseUrl,
  postJson,
  postMultipart,
} from './http';
import { mergeHeadersCaseInsensitive } from './headers';
import { normalizeImageResponse, type ImageNormalizeOptions } from './imageNormalize';
import { classifyGenerationFailure, ProtocolHttpError } from './errors';
import { withRetry } from './retry';
import { withPolicyRetry } from './withPolicyRetry';
import type { ProtocolCallContext } from './types';
import { withEntryUsageMetering } from './usageSink';

// An explicit custom User-Agent takes precedence regardless of header casing.
export function clientIdentityHeaders(model: ResolvedModel): Record<string, string> {
  if (model.clientUserAgent === undefined) return {};
  for (const name of Object.keys(model.customHeaders ?? {})) {
    if (name.toLowerCase() === 'user-agent') return {};
  }
  return { 'User-Agent': model.clientUserAgent };
}

/**
 * Protocol-level hard invariant (Wave A1 / M-P1-05):
 * All non-idempotent paid media generation/editing operations (image / video / audio)
 * are permanently excluded from `withRetry` and execute at most ONCE (`maxAttempts: 1`),
 * regardless of whether the caller explicitly sets `ctx.imageAttemptPolicy`.
 */
export const NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS = 1 as const;

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason !== undefined
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

type OpenAiImageResponse = {
  data?: Array<{ url?: string; b64_json?: string; b64Json?: string; base64?: string }>;
};

export type ImageProtocolCallContext = ProtocolCallContext & ImageNormalizeOptions;

function optionalBearerAuthHeader(apiKey: string): Record<string, string> {
  return apiKey.trim() ? { authorization: `Bearer ${apiKey}` } : {};
}

export async function generateImage(
  model: ResolvedModel,
  request: ImageGenerationRequest,
  ctx?: ImageProtocolCallContext,
): Promise<ImageGenerationResponse> {
  // C3.1（D1 拍板）：记行 + image_count 张数列——图像 API 无 token 信号，token 列如实
  // 全 ABSENT（usageOf 缺省），张数是唯一可如实记的量纲。taskType 走 ctx 通道（网关
  // handler 标 'image-gen'，W3 接线）。分派 generateFromPrompt/editImage 两路罩在同一
  // 行内（一条逻辑调用恒一行）。
  return withEntryUsageMetering(
    { model, ctx, imageCount: request.n ?? 1 },
    (err) => classifyGenerationFailure(err).kind,
    () =>
      request.image ? editImage(model, request, ctx) : generateFromPrompt(model, request, ctx),
  );
}

async function generateFromPrompt(
  model: ResolvedModel,
  request: ImageGenerationRequest,
  ctx?: ImageProtocolCallContext,
): Promise<ImageGenerationResponse> {
  throwIfAborted(ctx?.signal);
  const baseUrl = normalizeBaseUrl(model.baseUrl);
  const body: Record<string, unknown> = {
    model: model.modelId,
    prompt: request.prompt,
    n: request.n ?? 1,
    response_format: 'b64_json',
  };
  if (request.size) body.size = request.size;
  if (request.quality) body.quality = request.quality;
  if (request.background) body.background = request.background;
  if (request.outputFormat) body.output_format = request.outputFormat;

  // Hard invariant: compile-time locked single dispatch ({ idempotent: false, maxAttempts: 1 }).
  const raw = await withPolicyRetry(
    () =>
      postJson<OpenAiImageResponse>({
        url: `${baseUrl}/images/generations`,
        headers: mergeHeadersCaseInsensitive(
          optionalBearerAuthHeader(model.apiKey),
          clientIdentityHeaders(model),
          model.customHeaders,
        ),
        body,
        signal: ctx?.signal,
        dispatcher: model.verifySsl === true ? getInsecureDispatcher() : undefined,
      }),
    { idempotent: false, maxAttempts: NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS, signal: ctx?.signal },
  );
  return buildImageResponse(model, raw, ctx);
}

async function editImage(
  model: ResolvedModel,
  request: ImageGenerationRequest,
  ctx?: ImageProtocolCallContext,
): Promise<ImageGenerationResponse> {
  if (!request.image || !('b64Json' in request.image))
    throw new ProtocolHttpError('editImage requires base64 image input', 500);
  throwIfAborted(ctx?.signal);
  const baseUrl = normalizeBaseUrl(model.baseUrl);

  const form = new FormData();
  form.set('model', model.modelId);
  form.set('prompt', request.prompt);
  form.set('image', base64ToBlob(request.image.b64Json, request.image.mimeType), 'image.png');
  if (request.mask && 'b64Json' in request.mask) {
    form.set('mask', base64ToBlob(request.mask.b64Json, request.mask.mimeType), 'mask.png');
  }
  if (request.n !== undefined) form.set('n', String(request.n));
  if (request.size) form.set('size', request.size);

  // Hard invariant: compile-time locked single dispatch ({ idempotent: false, maxAttempts: 1 }).
  const raw = await withPolicyRetry(
    () =>
      postMultipart<OpenAiImageResponse>({
        url: `${baseUrl}/images/edits`,
        headers: mergeHeadersCaseInsensitive(
          optionalBearerAuthHeader(model.apiKey),
          clientIdentityHeaders(model),
          model.customHeaders,
        ),
        formData: form,
        signal: ctx?.signal,
        dispatcher: model.verifySsl === true ? getInsecureDispatcher() : undefined,
      }),
    { idempotent: false, maxAttempts: NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS, signal: ctx?.signal },
  );
  return buildImageResponse(model, raw, ctx);
}

async function buildImageResponse(
  model: ResolvedModel,
  raw: OpenAiImageResponse,
  ctx?: ImageProtocolCallContext,
): Promise<ImageGenerationResponse> {
  const response: ImageGenerationResponse = {
    model: model.modelId,
    images: (raw.data ?? []).map((img) => ({
      url: img.url,
      b64Json: img.b64_json ?? img.b64Json ?? img.base64,
    })),
  };
  return normalizeImageResponse(response, {
    imageFetch: ctx?.imageFetch,
    signal: ctx?.signal,
    maxImageBytes: ctx?.maxImageBytes,
  });
}

// ── Embeddings (direct HTTP POST /embeddings) ──
// Kept as direct HTTP, same as image generation — the Vercel AI SDK has no
// embedding helper we route through. Single-path OpenAI /v1/embeddings format:
// every embed endpoint (including self-hosted/localhost) serves this shape, and
// Anthropic offers no embeddings API, so — unlike generateText — we do NOT
// branch on model.protocol.

type OpenAiEmbeddingResponse = {
  data?: Array<{ embedding?: number[] }>;
  model?: string;
  usage?: { prompt_tokens?: number; total_tokens?: number };
};

export async function generateEmbeddings(
  model: ResolvedModel,
  request: EmbeddingRequest,
  ctx?: ProtocolCallContext,
): Promise<EmbeddingResponse> {
  // C3.1：计量 wrapper（design §1）——usage {promptTokens,totalTokens} 有则记，
  // outputTokens 端点不报恒 ABSENT（CR-18 缺席≠0）；taskType 走 ctx 通道（'kb-index-embed'
  // / 'kb-query-embed' 等由调用方透传，W3 接线）。
  return withEntryUsageMetering(
    { model, ctx, usageOf: (r) => r.usage },
    (err) => classifyGenerationFailure(err).kind,
    () => generateEmbeddingsInternal(model, request, ctx),
  );
}

async function generateEmbeddingsInternal(
  model: ResolvedModel,
  request: EmbeddingRequest,
  ctx?: ProtocolCallContext,
): Promise<EmbeddingResponse> {
  const baseUrl = normalizeBaseUrl(model.baseUrl);
  const dispatch = () =>
    postJson<OpenAiEmbeddingResponse>({
      url: `${baseUrl}/embeddings`,
      headers: mergeHeadersCaseInsensitive(
        optionalBearerAuthHeader(model.apiKey),
        clientIdentityHeaders(model),
        model.customHeaders,
      ),
      body: { model: model.modelId, input: request.input },
      signal: ctx?.signal,
      dispatcher: model.verifySsl === true ? getInsecureDispatcher() : undefined,
    });
  const raw =
    ctx?.embeddingAttemptPolicy === 'single-dispatch'
      ? await dispatch()
      : await withRetry(dispatch, { signal: ctx?.signal });
  // OpenAI returns data[] in input order — preserve it so callers can zip
  // embeddings back to their source texts by index.
  const embeddings = (raw.data ?? []).map((d) => d.embedding ?? []);
  return {
    model: raw.model ?? model.modelId,
    embeddings,
    usage: raw.usage
      ? {
          promptTokens: raw.usage.prompt_tokens,
          totalTokens: raw.usage.total_tokens,
        }
      : undefined,
  };
}
