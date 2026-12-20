import {
  GOOGLE_SAFETY_CATEGORIES,
  googleConnectionSchema,
  isGoogleProtocol,
  resolveModelInfo,
  type ApiKeyEntry,
  type GoogleConnection,
  type ResolvedModel,
  type TextGenerationRequest,
} from '@closure/shared-contracts';
import { ProtocolCapabilityError, ProtocolSchemaError } from '@closure/model-protocols';
import type { AssistantMessage } from '@earendil-works/pi-ai';

/** Pi's Google converter accepts TYPE_BYTES base64 only; refuse malformed native history instead of dropping its signature. */
export function assertGoogleSignatures(message: AssistantMessage): void {
  if (message.api !== 'google-generative-ai' && message.api !== 'google-vertex') return;
  for (const block of message.content) {
    const signature =
      block.type === 'toolCall'
        ? block.thoughtSignature
        : block.type === 'thinking'
          ? block.thinkingSignature
          : block.type === 'text'
            ? block.textSignature
            : undefined;
    if (signature && (signature.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)))
      throw new ProtocolSchemaError('google-native-thought-signature-invalid');
  }
}

export function googleEndpoint(connection: GoogleConnection, configured?: string): string {
  if (connection.channel === 'gemini-developer')
    return 'https://generativelanguage.googleapis.com/v1beta';
  if (connection.channel === 'vertex') {
    const host =
      connection.location === 'global'
        ? 'aiplatform.googleapis.com'
        : `${connection.location}-aiplatform.googleapis.com`;
    return `https://${host}/v1/projects/${connection.project}/locations/${connection.location}/publishers/google`;
  }
  if (!configured) throw new ProtocolCapabilityError('google-studio-endpoint-required');
  const url = new URL(configured);
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ProtocolCapabilityError('google-studio-endpoint-invalid');
  return url.href.replace(/\/+$/, '');
}

export function resolveGoogleConfig(key: ApiKeyEntry): {
  google: GoogleConnection;
  baseUrl: string;
} {
  const connection = googleConnectionSchema.parse(key.google);
  const expected =
    connection.channel === 'vertex'
      ? 'google-vertex'
      : connection.channel === 'studio-web'
        ? 'google-studio'
        : 'google-generative-ai';
  if (key.protocol !== expected)
    throw new ProtocolCapabilityError('google-channel-protocol-mismatch');
  const baseUrl = googleEndpoint(connection, key.baseUrl);
  if (
    connection.channel !== 'studio-web' &&
    key.baseUrl &&
    key.baseUrl.replace(/\/+$/, '') !== baseUrl
  ) {
    throw new ProtocolCapabilityError('google-selected-endpoint-mismatch');
  }
  return { google: structuredClone(connection), baseUrl };
}

/** Official native API limits for non-studio channels, falling back to registry limits; explicit defaults override per-field. */
export function googleModelLimits(
  modelId: string,
  connection: GoogleConnection,
  defaults?: ApiKeyEntry['models'][number]['defaults'],
): ResolvedModel['limits'] {
  const known =
    connection.channel !== 'studio-web'
      ? ['gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'].includes(modelId)
        ? { contextWindow: 1048576, maxOutputTokens: 65536 }
        : resolveModelInfo(modelId).limits
      : undefined;
  const limits = {
    ...(known ?? {}),
    ...(defaults?.contextWindow === undefined ? {} : { contextWindow: defaults.contextWindow }),
    ...(defaults?.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: defaults.maxOutputTokens }),
  };
  return Object.keys(limits).length ? limits : undefined;
}

export function assertGoogleReady(model: ResolvedModel): GoogleConnection {
  if (!isGoogleProtocol(model.protocol))
    throw new ProtocolCapabilityError('google-protocol-required');
  const { google, baseUrl } = resolveGoogleConfig({
    ...model,
    id: model.keyId,
    name: model.keyId,
    models: [],
  });
  if (model.baseUrl !== baseUrl)
    throw new ProtocolCapabilityError('google-selected-endpoint-mismatch');
  if (Object.keys(model.extraBody ?? {}).length)
    throw new ProtocolCapabilityError(
      'google-extraBody-unsupported: use the explicit Google controls',
    );
  if (model.defaultFrequencyPenalty !== undefined || model.defaultPresencePenalty !== undefined) {
    throw new ProtocolCapabilityError('google-penalty-control-unsupported');
  }
  if (
    Object.keys(model.customHeaders ?? {}).some((name) =>
      /^(authorization|proxy-authorization|x-goog-api-key|x-goog-user-project|host)$/i.test(name),
    )
  ) {
    throw new ProtocolCapabilityError('google-identity-header-override-forbidden');
  }
  if (google.channel === 'vertex' && model.apiKey)
    throw new ProtocolCapabilityError('google-vertex-api-key-forbidden');
  if (google.channel !== 'vertex' && !model.apiKey)
    throw new ProtocolCapabilityError('google-endpoint-api-key-required');
  if (/^Bearer\s/i.test(model.apiKey))
    throw new ProtocolCapabilityError('google-oauth-token-is-not-an-api-key');
  if (google.channel === 'studio-web') {
    const evidence = google.qualification;
    if (
      !evidence ||
      evidence.endpoint.replace(/\/+$/, '') !== baseUrl ||
      evidence.identity !== google.identity
    ) {
      throw new ProtocolCapabilityError('google-studio-native-capabilities-unverified');
    }
  }
  return google;
}

/** Pi serializes native messages/tools/signatures. Only the explicitly supported config is added here. */
export function googlePayload(
  payload: unknown,
  connection: GoogleConnection,
  model: ResolvedModel,
  request: TextGenerationRequest,
  cap: number,
  signal: AbortSignal,
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new ProtocolSchemaError('google-native-payload-missing');
  const original = payload as Record<string, unknown>;
  const config = {
    ...(original.config as Record<string, unknown> | undefined),
    abortSignal: signal,
    maxOutputTokens: cap,
  };
  const body: Record<string, unknown> = { ...original, model: model.modelId, config };
  const settings = config as Record<string, unknown>;
  // GenAI2.21 applies the selected path/version at request scope. In particular,
  // its constructor defaults must not append /v1 after an explicit /v1beta base.
  settings.httpOptions =
    connection.channel === 'vertex'
      ? { apiVersion: 'v1' }
      : { baseUrl: model.baseUrl, apiVersion: '' };
  if (connection.safety)
    settings.safetySettings = GOOGLE_SAFETY_CATEGORIES.map((category) => ({
      category,
      threshold: connection.safety![category],
    }));
  if (model.defaultTopP !== undefined) settings.topP = model.defaultTopP;
  // Thinking is handled by Pi's native Google options, including model-specific off rejection.
  if (request.thinking?.level === 'custom' && !/^\d+$/.test(request.thinking.custom ?? '')) {
    throw new ProtocolCapabilityError('google-custom-thinking-budget-must-be-integer');
  }
  return body;
}

/** Check the actual final SDK body; onPayload alone cannot prove transmission. */
export function verifyGoogleWire(
  connection: GoogleConnection,
  model: ResolvedModel,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  cap: number,
  streaming: boolean,
): void {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const root = `${model.baseUrl}/models/${encodeURIComponent(model.modelId)}`;
  if (
    url.href !== (streaming ? `${root}:streamGenerateContent?alt=sse` : `${root}:generateContent`)
  ) {
    throw new ProtocolCapabilityError(
      `google-outbound-selected-route-mismatch: ${model.apiKey ? url.pathname.replaceAll(model.apiKey, '[redacted]') : url.pathname}`,
    );
  }
  if (typeof init?.body !== 'string')
    throw new ProtocolSchemaError('google-outbound-native-body-required');
  const body = JSON.parse(init.body) as Record<string, unknown>;
  if (connection.safety) {
    const actual = body.safetySettings;
    if (
      !Array.isArray(actual) ||
      actual.length !== GOOGLE_SAFETY_CATEGORIES.length ||
      !GOOGLE_SAFETY_CATEGORIES.every(
        (category) =>
          actual.filter(
            (item) =>
              item?.category === category && item?.threshold === connection.safety![category],
          ).length === 1,
      )
    ) {
      throw new ProtocolCapabilityError('google-safety-profile-not-transmitted');
    }
  }
  if (!Array.isArray(body.contents))
    throw new ProtocolSchemaError('google-outbound-native-history-missing');
  if ((body.generationConfig as { maxOutputTokens?: unknown } | undefined)?.maxOutputTokens !== cap)
    throw new ProtocolCapabilityError('google-output-ceiling-not-transmitted');
}

/** No API cost is inferred for a webpage subscription, or for an unknown model/rate table. */
export function googlePromptPriceBand(
  modelId: string,
  channel: GoogleConnection['channel'],
  promptTokens: number,
  location?: string,
) {
  if (
    channel === 'studio-web' ||
    modelId !== 'gemini-3.1-pro-preview' ||
    (channel === 'vertex' && location !== 'global')
  )
    return undefined;
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0)
    throw new ProtocolSchemaError('google-prompt-token-count-invalid');
  return promptTokens > 200_000
    ? {
        inputPerMillion: 4,
        outputPerMillion: 18,
        basis: 'single-prompt',
        source: 'Google standard USD rates checked 2026-10-31',
      }
    : {
        inputPerMillion: 2,
        outputPerMillion: 12,
        basis: 'single-prompt',
        source: 'Google standard USD rates checked 2026-10-31',
      };
}
