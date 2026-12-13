import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  decisionConnectionSchema,
  decisionRequestSchema,
  type DecisionQuestion,
  type DecisionRequest,
} from '@closure/shared-contracts';
import {
  DecisionProtocolError,
  type DecisionKey,
  type DecisionPrepareOptions,
  type PreparedDecisionRequest,
  type PreparedSemifJob,
} from './types';

export const SEMIF_SOURCE_REVISION = '23cf1f39fc9534fe81437200959b6dfc7106e45a';
export const LLAMA_DECISION_SOURCE_REVISION = '3ba1ce0e28d991800e1585b7d3533f77213939d6';
function fail(code: string): never {
  throw new DecisionProtocolError(code);
}
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

function imageBytes(image: { b64Json: string; mimeType: string }) {
  // Buffer's base64 decoder is permissive; reject non-canonical/truncated input.
  const b64 = image.b64Json;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64))
    fail('image-base64');
  const bytes = Buffer.from(b64, 'base64');
  if (!bytes.length || bytes.toString('base64') !== b64) fail('image-base64');
  let mime: string | undefined;
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    mime = 'image/png';
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = 'image/jpeg';
  else if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) mime = 'image/gif';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    mime = 'image/webp';
  else if (bytes.toString('ascii', 0, 2) === 'BM') mime = 'image/bmp';
  else if (['49492a00', '4d4d002a'].includes(bytes.subarray(0, 4).toString('hex')))
    mime = 'image/tiff';
  else if (bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) mime = 'image/heic';
    else if (['mif1', 'msf1'].includes(brand)) mime = 'image/heif';
  }
  if (!mime) fail('image-format-unrecognized');
  return { data: b64, mime, byteLength: bytes.length };
}

function prepareSemif(
  request: DecisionRequest,
  key: DecisionKey,
  options: DecisionPrepareOptions,
): PreparedSemifJob {
  const connection = decisionConnectionSchema.parse(key.decision);
  if (connection.backend !== 'semif') return fail('backend-binding');
  const runtime = options.semif;
  if (
    !runtime ||
    !connection.modelPath ||
    !isAbsolute(connection.modelPath) ||
    !request.modelRevision
  )
    fail('semif-local-model-and-runtime-required');
  if (
    !isAbsolute(connection.executable) ||
    !isAbsolute(runtime.inputPath) ||
    !isAbsolute(runtime.outputPath) ||
    runtime.inputPath.toLowerCase() === runtime.outputPath.toLowerCase()
  )
    fail('semif-private-paths-required');
  if (
    !['cpu', 'cuda'].includes(runtime.device) ||
    !['bfloat16', 'float16', 'float32'].includes(runtime.dtype)
  )
    fail('semif-runtime');
  const maxTokens = runtime.maxTokens ?? 4096;
  if (!positiveInteger(maxTokens) || !Number.isSafeInteger(maxTokens * request.questions.length))
    fail('semif-token-limit');
  if (request.input.some((part) => part.type !== 'text')) fail('semif-text-only');
  const state = request.input.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
  const rows = request.questions.map((question) => {
    if (question.type === 'score') return fail('semif-score-unsupported');
    const choices = question.type === 'choice' ? question.choices : ['true', 'false'];
    if (choices.length > 16) fail('semif-option-limit');
    return {
      id: question.id,
      state,
      question: question.type === 'noul' ? question.claim : question.instructions,
      options: choices.map((choice) => ({ id: choice, description: choice })),
    };
  });
  return {
    transport: 'semif-cli',
    sourceRevision: SEMIF_SOURCE_REVISION,
    request,
    executable: connection.executable,
    modelPath: connection.modelPath,
    inputPath: runtime.inputPath,
    outputPath: runtime.outputPath,
    maxTokens,
    device: runtime.device,
    dtype: runtime.dtype,
    env: { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    args: [
      '--mode',
      'direct',
      '--backend',
      'torch',
      '--model',
      connection.modelPath,
      '--revision',
      request.modelRevision,
      '--input',
      runtime.inputPath,
      '--output',
      runtime.outputPath,
      '--max-tokens',
      String(maxTokens),
      '--device',
      runtime.device,
      '--dtype',
      runtime.dtype,
    ],
    inputJsonl: rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    billing: {
      httpCalls: 0,
      questionCount: rows.length,
      inputAccounting: 'full-input-per-question',
      upperBound: {
        measurement: 'estimated',
        decisions: rows.length,
        inputTokens: rows.length * maxTokens,
      },
    },
  };
}

/** Pure preparation only: no fetch, process, queue, retry, or cross-request cache. */
export function prepareDecisionRequest(
  input: DecisionRequest,
  key: DecisionKey,
  options: DecisionPrepareOptions = {},
): PreparedDecisionRequest {
  const request = decisionRequestSchema.parse(input);
  const connection = decisionConnectionSchema.parse(key.decision);
  if (
    key.protocol !== 'openai-compatible' ||
    key.id !== request.model.keyId ||
    connection.backend !== request.backend
  )
    fail('connection-binding');
  if (request.backend === 'semif') return prepareSemif(request, key, options);
  if (connection.backend === 'semif') return fail('backend-binding');
  const backend = request.backend;
  const google = backend === 'google-decisions';
  const openrouter = backend === 'openrouter-decisions';
  const liquid = backend === 'liquid-systemone';
  const typesafe = backend === 'typesafe-systemone';
  const local = backend === 'llama-systemone';
  const endpoint = new URL(connection.endpoint);
  // endpoint is the full dedicated endpoint, never key.baseUrl or a chat route.
  const normalizedPath = endpoint.pathname.replace(/\/$/, '');
  if (openrouter) {
    if (!normalizedPath.endsWith('/decisions')) fail('endpoint-path');
  } else {
    const path = google
      ? '/v1beta/decisions'
      : liquid
        ? '/decisions/v1/systemone'
        : '/v1/systemone';
    if (normalizedPath !== path) fail('endpoint-path');
  }
  if (google && request.model.modelId !== 'gemini-decision-1') fail('google-model-unsupported');
  if (liquid && !['d1.1', 'd1-ultra'].includes(request.model.modelId))
    fail('liquid-model-unsupported');
  const llama = options.llama;
  if (
    local &&
    (!llama ||
      llama.modelId !== request.model.modelId ||
      llama.serverRevision !== LLAMA_DECISION_SOURCE_REVISION ||
      !positiveInteger(llama.maxChoices) ||
      llama.maxChoices < 2)
  )
    fail('llama-qualification-required');
  if (google && request.questions.length > 1000) fail('google-question-limit');
  const scoreCriteria: Record<string, string[]> = Object.create(null);
  const questions = Object.fromEntries(
    request.questions.map((question) => {
      if (google && !/^[A-Za-z0-9_-]{1,64}$/.test(question.id)) fail('google-question-id');
      if (local && !llama!.questionTypes.includes(question.type)) fail('llama-question-type');
      let wire: Record<string, unknown>;
      if (question.type === 'noul') wire = { type: 'noul', instructions: question.claim };
      else if (question.type === 'choice') {
        const max = local ? Math.min(llama!.maxChoices, 255) : 255;
        if (question.choices.length > max) fail('choice-limit');
        if (
          google &&
          question.choices.some(
            (choice) =>
              choice.length > 128 ||
              Buffer.byteLength(choice) > 512 ||
              /[\p{Cc}\p{Zl}\p{Zp}]|[^\S ]/u.test(choice),
          )
        )
          fail('google-choice-key');
        wire = {
          type: 'choice',
          instructions: question.instructions,
          criteria: Object.fromEntries(question.choices.map((choice) => [choice, choice])),
        };
      } else {
        const criteria =
          options.scoreCriteria?.[question.id] ?? (openrouter ? question.criteria : undefined);
        const maxLevels = google || openrouter ? 255 : 10;
        if (
          !criteria ||
          criteria.length < 2 ||
          criteria.length > maxLevels ||
          (local && criteria.length > llama!.maxChoices) ||
          criteria.some((level) => typeof level !== 'string' || !level.trim()) ||
          question.min !== 0 ||
          question.max !== criteria.length - 1
        )
          fail('score-ordinal-criteria-required');
        scoreCriteria[question.id] = [...criteria];
        wire = { type: 'score', instructions: question.instructions, criteria: [...criteria] };
      }
      return [question.id, wire];
    }),
  );
  const images = request.input
    .filter((part) => part.type === 'image')
    .map((part) => imageBytes(part.image));
  const supported =
    google || openrouter
      ? [
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/heic',
          'image/heif',
          'image/gif',
          'image/bmp',
          'image/tiff',
        ]
      : typesafe
        ? ['image/png', 'image/jpeg']
        : local
          ? (llama!.imageMimeTypes ?? [])
          : ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (images.some((image) => !supported.includes(image.mime))) fail('image-format-unsupported');
  if (typesafe && images.length && options.typesafeImageModelQualified !== true)
    fail('typesafe-image-qualification-required');
  if ((liquid || local) && images.length > 8) fail('image-count-limit');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!local && (!key.apiKey?.trim() || /[\r\n]/.test(key.apiKey))) fail('api-key-required');
  if (google) headers['x-goog-api-key'] = key.apiKey!;
  else if (key.apiKey) {
    if (/[\r\n]/.test(key.apiKey)) fail('api-key-invalid');
    headers.Authorization = `Bearer ${key.apiKey}`;
  }
  if (openrouter) {
    headers['HTTP-Referer'] = 'https://closure.studio';
    headers['X-Title'] = 'Closure Studio';
  }
  const body: Record<string, unknown> = { model: request.model.modelId, questions };
  if (google || openrouter) {
    let imageIndex = 0;
    body.input = request.input.map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      const image = images[imageIndex++];
      return { type: 'image', data: image.data, mime_type: image.mime };
    });
    if (images.reduce((sum, image) => sum + image.byteLength, 0) > 100 * 1024 * 1024) {
      fail(google ? 'google-media-size' : 'openrouter-media-size');
    }
  } else if (typesafe && images.length) {
    const assets: Record<string, unknown> = {};
    const privateText = JSON.stringify(request);
    let index = 0;
    body.state = request.input.map((part) => {
      if (part.type === 'text') return part.text;
      let marker: string;
      do {
        marker = randomUUID();
      } while (privateText.includes(marker));
      const image = images[index++];
      assets[marker] = {
        type: 'image',
        format: image.mime === 'image/png' ? 'png' : 'jpeg',
        data_base64: image.data,
      };
      return marker;
    });
    body.assets = assets;
    headers['TypeSafe-Danger-Zone-Images'] = 'true';
  } else {
    const text = request.input.filter((part) => part.type === 'text').map((part) => part.text);
    body.state = text.length === 1 ? text[0] : text;
    if (images.length)
      body.images = images.map((image) => `data:${image.mime};base64,${image.data}`);
  }
  if (liquid && Buffer.byteLength(JSON.stringify(body)) >= 4_500_000) fail('liquid-body-size');
  return {
    transport: 'http',
    method: 'POST',
    url: endpoint.href,
    headers,
    body,
    request,
    scoreCriteria,
    billing: {
      httpCalls: 1,
      questionCount: request.questions.length,
      inputAccounting: google
        ? 'shared-input-once'
        : liquid
          ? 'full-input-per-question'
          : 'unknown',
      upperBound: {
        measurement: 'estimated',
        decisions: request.questions.length,
        ...(google ? { inputTokens: 262144 } : {}),
      },
    },
  };
}
