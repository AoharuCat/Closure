import {
  BLOCKED_CUSTOM_HEADER_NAMES,
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { assertNotShowcaseSandboxBilling } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isSensitiveCustomHeader } from '@closure/shell-core/config/modelKeyFileReader';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { isVirtualBridgeUrl, TAVERN_VIRTUAL_BRIDGE_ORIGIN } from './domainAllowlistGuard';
import {
  mergeAnthropicSystemWithCachePreserved,
  restoreAnthropicWireBodyFromStEnvelope,
  toAnthropicStEnvelopeBody,
} from './anthropicEnvelopeBridge';

export {
  mergeAnthropicSystemWithCachePreserved,
  restoreAnthropicWireBodyFromStEnvelope,
  toAnthropicStEnvelopeBody,
};

/**
 * Pure protocol, secret-stripping, L2 multi-protocol writeback, and trusted-header
 * helpers for the L3 Blind-Injection Onion Bridge.
 */

export type TavernBridgeProtocol = 'openai' | 'google' | 'anthropic';

export const TAVERN_BLINDED_TOKEN_PLACEHOLDER = 'closure-blinded-token';

export type TavernBridgeErrorCode =
  | 'showcase-blocked'
  | 'track-denied'
  | 'secret-leak-blocked'
  | 'invalid-body'
  | 'lane-failed'
  | 'lane-timeout'
  | 'upstream-http-error'
  | 'upstream-network-error'
  | 'aborted';

export class TavernBridgeError extends Error {
  readonly code: TavernBridgeErrorCode;
  readonly laneId?: string;
  readonly httpStatus?: number;

  constructor(
    code: TavernBridgeErrorCode,
    message: string,
    options?: { laneId?: string; httpStatus?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'TavernBridgeError';
    this.code = code;
    if (options?.laneId !== undefined) this.laneId = options.laneId;
    if (options?.httpStatus !== undefined) this.httpStatus = options.httpStatus;
  }
}

export interface TavernVirtualRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface TavernVirtualResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly body: ReadableStream<Uint8Array>;
}

export interface TrustedUpstreamTarget {
  readonly protocol: TavernBridgeProtocol;
  readonly endpointUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly customHeaders?: Record<string, string>;
  readonly endpointVariant?: 'chat_completions' | 'responses' | 'st_chat_completions';
  readonly stream?: boolean;
}

export interface TavernTrackGatePolicy {
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly enabledTracks: {
    readonly allAges: boolean;
    readonly r18: boolean;
  };
  readonly requiresAdultTrack?: boolean;
}

const SENSITIVE_OR_TAMPERABLE_HEADERS = new Set([
  ...BLOCKED_CUSTOM_HEADER_NAMES,
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'anthropic-api-key',
  'openai-api-key',
  'x-auth-token',
  'host',
  'origin',
  'referer',
]);

const FORBIDDEN_BODY_SECRET_KEYS = new Set([
  'apiKey',
  'api_key',
  'accessToken',
  'refreshToken',
  'rawToken',
  'rawKey',
  'password',
  'proxyPassword',
  'encryptedApiKey',
  'encryptedPassword',
]);

export function buildVirtualBridgeUrl(
  target: Pick<TrustedUpstreamTarget, 'protocol' | 'model' | 'endpointVariant' | 'stream'>,
): string {
  if (target.protocol === 'openai') {
    const pathSuffix =
      target.endpointVariant === 'responses' ? '/v1/responses' : '/v1/chat/completions';
    return `${TAVERN_VIRTUAL_BRIDGE_ORIGIN}${pathSuffix}`;
  }
  if (target.protocol === 'google') {
    const safeModel = encodeURIComponent(target.model || 'gemini-2.5-pro');
    const action = target.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return `${TAVERN_VIRTUAL_BRIDGE_ORIGIN}/v1beta/models/${safeModel}:${action}`;
  }
  if (target.endpointVariant === 'st_chat_completions') {
    return `${TAVERN_VIRTUAL_BRIDGE_ORIGIN}/api/backends/chat-completions/generate`;
  }
  return `${TAVERN_VIRTUAL_BRIDGE_ORIGIN}/v1/messages`;
}

export function collectKnownTargetSecrets(target: TrustedUpstreamTarget): string[] {
  const knownSecrets: string[] = [];
  if (target.apiKey && target.apiKey.trim().length >= 4) {
    knownSecrets.push(target.apiKey.trim());
  }
  if (target.customHeaders) {
    for (const [rawName, rawVal] of Object.entries(target.customHeaders)) {
      const name = rawName.trim();
      const lower = name.toLowerCase();
      if (!name || typeof rawVal !== 'string') continue;
      if (SENSITIVE_OR_TAMPERABLE_HEADERS.has(lower) || isSensitiveCustomHeader(name, rawVal)) {
        if (rawVal.trim().length >= 4) knownSecrets.push(rawVal.trim());
      }
    }
  }
  return knownSecrets;
}

export function stripForbiddenKeysFromObject(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value))
    return value.map((item) => stripForbiddenKeysFromObject(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (FORBIDDEN_BODY_SECRET_KEYS.has(k)) continue;
    out[k] = stripForbiddenKeysFromObject(v, depth + 1);
  }
  return out;
}

/**
 * Strips ALL real secrets, real upstream Host, and sensitive custom headers before
 * entering any sandbox lane, substituting only the virtual bridge URL and blinded placeholder.
 */
export function buildBlindedSandboxRequest(
  target: TrustedUpstreamTarget,
  body: Record<string, unknown>,
): { request: TavernVirtualRequest; knownSecrets: string[] } {
  const knownSecrets = collectKnownTargetSecrets(target);
  const safeHeaders: Record<string, string> = { 'content-type': 'application/json' };

  if (target.customHeaders) {
    for (const [rawName, rawVal] of Object.entries(target.customHeaders)) {
      const name = rawName.trim();
      const lower = name.toLowerCase();
      if (!name || typeof rawVal !== 'string') continue;
      if (SENSITIVE_OR_TAMPERABLE_HEADERS.has(lower) || isSensitiveCustomHeader(name, rawVal))
        continue;
      safeHeaders[lower] = rawVal;
    }
  }

  if (target.protocol === 'anthropic') {
    safeHeaders['x-api-key'] = TAVERN_BLINDED_TOKEN_PLACEHOLDER;
    safeHeaders['anthropic-version'] = safeHeaders['anthropic-version'] ?? '2023-06-01';
  } else if (target.protocol === 'google') {
    safeHeaders['x-goog-api-key'] = TAVERN_BLINDED_TOKEN_PLACEHOLDER;
  } else {
    safeHeaders['authorization'] = TAVERN_BLINDED_TOKEN_PLACEHOLDER;
  }

  const sanitizedBody = stripForbiddenKeysFromObject(body) as Record<string, unknown>;
  const request: TavernVirtualRequest = {
    url: buildVirtualBridgeUrl(target),
    method: 'POST',
    headers: safeHeaders,
    body: JSON.stringify(sanitizedBody),
  };

  try {
    assertNoSecretLeakInDto(request, { knownSecrets });
  } catch (err) {
    throw new TavernBridgeError(
      'secret-leak-blocked',
      'Refused to enter sandbox: secret material detected in outbound sandbox envelope.',
      { cause: err },
    );
  }

  return { request, knownSecrets };
}

/**
 * Applies L2 `CHAT_COMPLETION_PROMPT_READY` rewritten chat messages back to OpenAI,
 * Anthropic, or Google request payloads without silently dropping non-OpenAI protocols.
 */
export function applyL2ChatToProtocolBody(
  target: Pick<TrustedUpstreamTarget, 'protocol' | 'endpointVariant'>,
  body: Record<string, unknown>,
  rewrittenChat: readonly Record<string, unknown>[],
): Record<string, unknown> {
  if (target.protocol === 'openai') {
    if (target.endpointVariant === 'responses' && Array.isArray(body.input)) {
      return { ...body, input: rewrittenChat };
    }
    return { ...body, messages: rewrittenChat };
  }

  if (target.protocol === 'anthropic') {
    const systemTexts: string[] = [];
    const messages: Array<Record<string, unknown>> = [];
    for (const m of rewrittenChat) {
      const role = typeof m.role === 'string' ? m.role : 'user';
      const content = typeof m.content === 'string' ? m.content : String(m.content ?? '');
      if (role === 'system') {
        if (content.trim()) systemTexts.push(content);
      } else {
        messages.push({ role: role === 'assistant' ? 'assistant' : 'user', content });
      }
    }
    const mergedSystem = mergeAnthropicSystemWithCachePreserved(body.system, systemTexts);
    return {
      ...body,
      ...(mergedSystem !== undefined ? { system: mergedSystem } : {}),
      messages,
    };
  }

  // Google Gemini native `contents` + `systemInstruction` (preserving non-text parts such as
  // `thoughtSignature`, `inlineData`, `functionCall`, and `functionResponse`).
  const systemParts: Array<Record<string, unknown>> = [];
  const origContents = Array.isArray(body.contents)
    ? (body.contents as Array<{ role?: string; parts?: unknown[] }>)
    : [];
  const nextNonSystem: Array<{ role: string; text: string }> = [];
  for (const m of rewrittenChat) {
    const role = typeof m.role === 'string' ? m.role : 'user';
    const text = typeof m.content === 'string' ? m.content : String(m.content ?? '');
    if (role === 'system') {
      if (text.trim()) systemParts.push({ text });
    } else {
      nextNonSystem.push({ role: role === 'assistant' ? 'model' : 'user', text });
    }
  }
  const turnsAligned =
    origContents.length === nextNonSystem.length &&
    nextNonSystem.every((item, idx) => origContents[idx]?.role === item.role);
  const contents = nextNonSystem.map((item, idx) => {
    const orig = turnsAligned ? origContents[idx] : undefined;
    const origParts = Array.isArray(orig?.parts) ? orig.parts : [];
    const hasRichParts = origParts.some(
      (p) =>
        p &&
        typeof p === 'object' &&
        Object.keys(p as Record<string, unknown>).some((k) => k !== 'text'),
    );
    if (!hasRichParts) {
      return { role: item.role, parts: [{ text: item.text }] };
    }
    let textReplaced = false;
    const nextParts: unknown[] = [];
    for (const p of origParts) {
      const rec = p && typeof p === 'object' ? (p as Record<string, unknown>) : null;
      const isVisibleTextPart =
        rec !== null && typeof rec.text === 'string' && rec.thought !== true;
      if (isVisibleTextPart) {
        if (!textReplaced) {
          nextParts.push({ ...rec, text: item.text });
          textReplaced = true;
        }
      } else {
        nextParts.push(p);
      }
    }
    if (!textReplaced && item.text) {
      nextParts.push({ text: item.text });
    }
    return { role: item.role, parts: nextParts };
  });
  return {
    ...body,
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
  };
}

/**
 * Main-process Fail-Closed dual-track + `00000` showcase policy enforcement.
 */
export function assertBridgeTrackAndShowcaseAllowed(
  projectId: string,
  projectDir: string | undefined,
  policy: TavernTrackGatePolicy,
): void {
  assertNotShowcaseSandboxBilling({ projectId, projectDir });
  const allowAdult = doesEffectiveRatingTrackAllowAdult(policy.effectiveRatingTrack);
  if (policy.requiresAdultTrack && !allowAdult) {
    throw new TavernBridgeError(
      'track-denied',
      `Fail-Closed: adult-scoped tavern asset denied under rating track "${policy.effectiveRatingTrack}".`,
    );
  }
  const trackEnabled = allowAdult
    ? policy.enabledTracks.r18 === true
    : policy.enabledTracks.allAges === true;
  if (!trackEnabled) {
    throw new TavernBridgeError(
      'track-denied',
      `Fail-Closed: tavern-compat is disabled for effective track "${policy.effectiveRatingTrack}".`,
    );
  }
}

/**
 * Second Security Gate: drops tampered Host/Auth/Cookie headers, deduplicates all keys
 * in lowercase, and blind-injects real credentials strictly per protocol.
 */
export function buildTrustedUpstreamHeaders(
  sandboxReq: TavernVirtualRequest,
  target: TrustedUpstreamTarget,
): {
  headers: Record<string, string>;
  tamperedHostIgnored: boolean;
  tamperedHeadersDropped: string[];
} {
  const tamperedHostIgnored = !isVirtualBridgeUrl(sandboxReq.url);
  const tamperedHeadersDropped: string[] = [];

  for (const [rawName, rawVal] of Object.entries(sandboxReq.headers ?? {})) {
    const lower = rawName.trim().toLowerCase();
    if (!lower) continue;
    if (SENSITIVE_OR_TAMPERABLE_HEADERS.has(lower) || isSensitiveCustomHeader(rawName, rawVal)) {
      const isExpectedPlaceholder =
        rawVal === TAVERN_BLINDED_TOKEN_PLACEHOLDER &&
        (lower === 'authorization' || lower === 'x-api-key' || lower === 'x-goog-api-key');
      if (!isExpectedPlaceholder) tamperedHeadersDropped.push(lower);
    }
  }

  // Always normalize keys to lowercase so customHeaders can never duplicate with blind-injected headers.
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const protocolAuthHeader =
    target.protocol === 'openai'
      ? 'authorization'
      : target.protocol === 'anthropic'
        ? 'x-api-key'
        : 'x-goog-api-key';

  if (target.customHeaders) {
    for (const [rawName, rawVal] of Object.entries(target.customHeaders)) {
      const name = rawName.trim();
      const lower = name.toLowerCase();
      if (!name || typeof rawVal !== 'string') continue;
      if (BLOCKED_CUSTOM_HEADER_NAMES.has(lower)) continue;
      if (lower === protocolAuthHeader && target.apiKey.trim()) continue;
      if (/[\r\n\0]/.test(name) || /[\r\n\0]/.test(rawVal)) continue;
      headers[lower] = rawVal;
    }
  }

  const trimmedKey = target.apiKey.trim();
  if (target.protocol === 'openai') {
    if (trimmedKey) headers['authorization'] = `Bearer ${trimmedKey}`;
  } else if (target.protocol === 'anthropic') {
    if (trimmedKey) headers['x-api-key'] = trimmedKey;
    if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
  } else if (target.protocol === 'google') {
    if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;
  }

  return { headers, tamperedHostIgnored, tamperedHeadersDropped };
}
