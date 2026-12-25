import { ShowcaseSandboxReadonlyError } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  applyL2ChatToProtocolBody,
  assertBridgeTrackAndShowcaseAllowed,
  buildBlindedSandboxRequest,
  buildTrustedUpstreamHeaders,
  buildVirtualBridgeUrl,
  collectKnownTargetSecrets,
  mergeAnthropicSystemWithCachePreserved,
  restoreAnthropicWireBodyFromStEnvelope,
  stripForbiddenKeysFromObject,
  TAVERN_BLINDED_TOKEN_PLACEHOLDER,
  TavernBridgeError,
  toAnthropicStEnvelopeBody,
  type TavernBridgeErrorCode,
  type TavernBridgeProtocol,
  type TavernTrackGatePolicy,
  type TavernVirtualRequest,
  type TavernVirtualResponse,
  type TrustedUpstreamTarget,
} from './bridgeProtocolHelpers';

export {
  applyL2ChatToProtocolBody,
  assertBridgeTrackAndShowcaseAllowed,
  buildBlindedSandboxRequest,
  buildTrustedUpstreamHeaders,
  buildVirtualBridgeUrl,
  mergeAnthropicSystemWithCachePreserved,
  restoreAnthropicWireBodyFromStEnvelope,
  TAVERN_BLINDED_TOKEN_PLACEHOLDER,
  TavernBridgeError,
  toAnthropicStEnvelopeBody,
  type TavernBridgeErrorCode,
  type TavernBridgeProtocol,
  type TavernTrackGatePolicy,
  type TavernVirtualRequest,
  type TavernVirtualResponse,
  type TrustedUpstreamTarget,
};

/**
 * L3 Blind-Injection Three-Protocol Virtual Fetch/SSE Onion Bridge.
 *
 * Security invariants (RFC §4.3 & §6):
 * 1. Secret Blindness: real secrets NEVER enter L2 `dispatchPromptReady` or L3 `runFetchHop`
 *    (verified by `assertNoSecretLeakInDto` before every sandbox boundary).
 * 2. Single-Use Upstream Lock: `coreUpstreamHop` executes at most ONCE per bridge call,
 *    preventing malicious plugins from amplifying upstream requests/billing.
 * 3. Main-Process Second Security Gate: unconditionally drops tampered Host/Auth/Cookie headers,
 *    enforces `00000` & dual-track Fail-Closed, and blind-injects credentials strictly toward
 *    the user-configured provider endpoint.
 */

export const DEFAULT_BRIDGE_MAX_BODY_BYTES = 24 * 1024 * 1024;
export const DEFAULT_SANDBOX_PREPROCESS_TIMEOUT_MS = 15_000;
export const DEFAULT_LANE_TIMEOUT_MS = 120_000;

export interface TavernBridgeLaneAdapter {
  readonly laneId: string;
  readonly isIsolatedLane: boolean;
  readonly scriptIds: readonly string[];
  dispatchPromptReady?(
    chat: Array<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>>;
  runFetchHop(
    request: TavernVirtualRequest,
    nextHop: (req: TavernVirtualRequest, signal?: AbortSignal) => Promise<TavernVirtualResponse>,
    signal?: AbortSignal,
  ): Promise<TavernVirtualResponse>;
  formatMessage?(
    text: string,
    stage: 'beforeRegex' | 'afterRegex',
    meta?: Record<string, unknown>,
  ): Promise<string>;
}

export interface BlindBridgeExecuteRequest {
  readonly projectId: string;
  readonly projectDir?: string;
  readonly target: TrustedUpstreamTarget;
  readonly trackPolicy: TavernTrackGatePolicy;
  readonly body: Record<string, unknown>;
  readonly l2ChatMessages?: Array<Record<string, unknown>>;
  readonly lanes: readonly TavernBridgeLaneAdapter[];
  readonly upstreamFetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly maxBodyBytes?: number;
  readonly laneTimeoutMs?: number;
  readonly sandboxPreprocessTimeoutMs?: number;
  /** Default `'st_envelope'` wraps Anthropic requests into `/api/backends/chat-completions/generate` (`chat_completion_source:'claude'`) inside sandbox and restores `/v1/messages` before upstream. */
  readonly anthropicEnvelopeMode?: 'st_envelope' | 'raw';
  readonly runPostFormatters?: boolean;
}

export interface TavernBridgeDiagnostics {
  readonly protocol: TavernBridgeProtocol;
  readonly virtualUrl: string;
  readonly lanesTraversed: readonly string[];
  readonly tamperedHostIgnored: boolean;
  readonly tamperedHeadersDropped: readonly string[];
  readonly upstreamStatus: number;
  readonly l2PromptReadyApplied: boolean;
  readonly elapsedMs: number;
}

export interface BlindBridgeExecuteResult {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly body: ReadableStream<Uint8Array>;
  readonly diagnostics: TavernBridgeDiagnostics;
  collectText(): Promise<string>;
}

function toReadableStream(resp: Response): ReadableStream<Uint8Array> {
  if (resp.body) return resp.body;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

function responseHeadersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') out[key] = value;
  });
  return out;
}

async function readStreamToUtf8(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  const onAbort = (): void => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw new TavernBridgeError('aborted', 'Stream collection aborted.');
      const { done, value } = await reader.read();
      if (done) break;
      if (value) parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export async function executeBlindOnionBridge(
  req: BlindBridgeExecuteRequest,
): Promise<BlindBridgeExecuteResult> {
  const startedAt = Date.now();

  try {
    assertBridgeTrackAndShowcaseAllowed(req.projectId, req.projectDir, req.trackPolicy);
  } catch (err) {
    if (err instanceof ShowcaseSandboxReadonlyError) {
      throw new TavernBridgeError('showcase-blocked', err.message, { cause: err });
    }
    throw err;
  }

  if (req.signal?.aborted) {
    throw new TavernBridgeError('aborted', 'Bridge request aborted before dispatch.');
  }

  const maxBodyBytes = req.maxBodyBytes ?? DEFAULT_BRIDGE_MAX_BODY_BYTES;
  const sandboxPreprocessTimeoutMs =
    req.sandboxPreprocessTimeoutMs ??
    (req.laneTimeoutMs !== undefined
      ? Math.min(req.laneTimeoutMs, DEFAULT_SANDBOX_PREPROCESS_TIMEOUT_MS)
      : DEFAULT_SANDBOX_PREPROCESS_TIMEOUT_MS);
  const upstreamFetch = req.upstreamFetch ?? globalThis.fetch;
  const preKnownSecrets = collectKnownTargetSecrets(req.target);

  // L2 `CHAT_COMPLETION_PROMPT_READY` forward pass — strictly secret-verified before entering sandbox.
  let workingBody: Record<string, unknown> = { ...req.body };
  let l2PromptReadyApplied = false;
  if (Array.isArray(req.l2ChatMessages) && req.lanes.length > 0) {
    let currentChat = req.l2ChatMessages.map(
      (m) => stripForbiddenKeysFromObject(m) as Record<string, unknown>,
    );
    try {
      assertNoSecretLeakInDto(currentChat, { knownSecrets: preKnownSecrets });
    } catch (err) {
      throw new TavernBridgeError(
        'secret-leak-blocked',
        'Refused to enter L2 sandbox: secret material detected in chat messages.',
        { cause: err },
      );
    }
    let anyL2Ran = false;
    for (const lane of req.lanes) {
      if (typeof lane.dispatchPromptReady === 'function') {
        currentChat = await lane.dispatchPromptReady(currentChat, req.signal);
        anyL2Ran = true;
      }
    }
    if (anyL2Ran) {
      workingBody = applyL2ChatToProtocolBody(req.target, workingBody, currentChat);
      l2PromptReadyApplied = true;
    }
  }

  const usingAnthropicStEnvelope =
    req.target.protocol === 'anthropic' &&
    req.lanes.length > 0 &&
    req.anthropicEnvelopeMode !== 'raw';
  const originalAnthropicBody = usingAnthropicStEnvelope ? workingBody : null;
  const sandboxTarget: TrustedUpstreamTarget = usingAnthropicStEnvelope
    ? { ...req.target, endpointVariant: 'st_chat_completions' }
    : req.target;
  const sandboxBody = usingAnthropicStEnvelope
    ? toAnthropicStEnvelopeBody(workingBody)
    : workingBody;

  const { request: initialBlindedRequest, knownSecrets } = buildBlindedSandboxRequest(
    sandboxTarget,
    sandboxBody,
  );

  let tamperedHostIgnored = false;
  const tamperedHeadersSet = new Set<string>();
  let upstreamStatus = 0;
  let coreUpstreamConsumed = false;
  const lanesTraversed: string[] = [];
  const activePreprocessTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearAllPreprocessTimers = (): void => {
    for (const t of activePreprocessTimers) clearTimeout(t);
    activePreprocessTimers.clear();
  };

  const coreUpstreamHop = async (
    finalSandboxReq: TavernVirtualRequest,
    hopSignal?: AbortSignal,
  ): Promise<TavernVirtualResponse> => {
    // Sandbox preprocessing is finished; clear preprocess timers so upstream streaming follows gateway abort signal.
    clearAllPreprocessTimers();
    if (coreUpstreamConsumed) {
      throw new TavernBridgeError(
        'lane-failed',
        'Single-use upstream bridge dispatch already consumed.',
      );
    }
    coreUpstreamConsumed = true;

    try {
      assertBridgeTrackAndShowcaseAllowed(req.projectId, req.projectDir, req.trackPolicy);
    } catch (err) {
      if (err instanceof ShowcaseSandboxReadonlyError) {
        throw new TavernBridgeError('showcase-blocked', err.message, { cause: err });
      }
      throw err;
    }

    if (hopSignal?.aborted || req.signal?.aborted) {
      throw new TavernBridgeError('aborted', 'Bridge request aborted before upstream send.');
    }

    let bodyStr = typeof finalSandboxReq.body === 'string' ? finalSandboxReq.body : '';
    const byteLen = Buffer.byteLength(bodyStr, 'utf8');
    if (byteLen > maxBodyBytes) {
      throw new TavernBridgeError(
        'invalid-body',
        `Transformed request body (${byteLen} bytes) exceeds limit (${maxBodyBytes} bytes).`,
      );
    }
    let parsedSandboxBody: unknown;
    try {
      parsedSandboxBody = JSON.parse(bodyStr);
    } catch (cause) {
      throw new TavernBridgeError(
        'invalid-body',
        'Sandbox produced malformed JSON body; refusing upstream send.',
        { cause },
      );
    }
    if (
      usingAnthropicStEnvelope &&
      originalAnthropicBody &&
      parsedSandboxBody &&
      typeof parsedSandboxBody === 'object' &&
      !Array.isArray(parsedSandboxBody)
    ) {
      const restoredAnthropic = stripForbiddenKeysFromObject(
        restoreAnthropicWireBodyFromStEnvelope(
          parsedSandboxBody as Record<string, unknown>,
          originalAnthropicBody,
        ),
      );
      bodyStr = JSON.stringify(restoredAnthropic);
      const restoredByteLen = Buffer.byteLength(bodyStr, 'utf8');
      if (restoredByteLen > maxBodyBytes) {
        throw new TavernBridgeError(
          'invalid-body',
          `Restored Anthropic request body (${restoredByteLen} bytes) exceeds limit (${maxBodyBytes} bytes).`,
        );
      }
    }

    const trusted = buildTrustedUpstreamHeaders(finalSandboxReq, req.target);
    if (trusted.tamperedHostIgnored) tamperedHostIgnored = true;
    for (const h of trusted.tamperedHeadersDropped) tamperedHeadersSet.add(h);

    let upstreamResp: Response;
    try {
      upstreamResp = await upstreamFetch(req.target.endpointUrl, {
        method: 'POST',
        headers: trusted.headers,
        body: bodyStr,
        signal: hopSignal ?? req.signal,
      });
    } catch (cause) {
      if (hopSignal?.aborted || req.signal?.aborted) {
        throw new TavernBridgeError('aborted', 'Upstream fetch aborted.', { cause });
      }
      throw new TavernBridgeError(
        'upstream-network-error',
        'Upstream provider network request failed.',
        { cause },
      );
    }

    upstreamStatus = upstreamResp.status;
    return {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers: responseHeadersToRecord(upstreamResp.headers),
      body: toReadableStream(upstreamResp),
    };
  };

  let pipeline: (r: TavernVirtualRequest, sig?: AbortSignal) => Promise<TavernVirtualResponse> =
    coreUpstreamHop;
  for (let i = req.lanes.length - 1; i >= 0; i -= 1) {
    const lane = req.lanes[i]!;
    const next = pipeline;
    pipeline = async (incomingReq, sig) => {
      lanesTraversed.push(lane.laneId);
      const laneController = new AbortController();
      const onOuterAbort = (): void => laneController.abort(sig?.reason);
      if (sig) {
        if (sig.aborted)
          throw new TavernBridgeError('aborted', 'Aborted before lane execution.', {
            laneId: lane.laneId,
          });
        sig.addEventListener('abort', onOuterAbort, { once: true });
      }
      const timer = setTimeout(
        () =>
          laneController.abort(
            new TavernBridgeError(
              'lane-timeout',
              `Lane "${lane.laneId}" sandbox preprocessing timed out.`,
              {
                laneId: lane.laneId,
              },
            ),
          ),
        sandboxPreprocessTimeoutMs,
      );
      activePreprocessTimers.add(timer);
      try {
        return await lane.runFetchHop(incomingReq, next, laneController.signal);
      } catch (err) {
        if (err instanceof TavernBridgeError) throw err;
        if (
          laneController.signal.aborted &&
          laneController.signal.reason instanceof TavernBridgeError
        ) {
          throw laneController.signal.reason;
        }
        if (sig?.aborted) {
          throw new TavernBridgeError('aborted', `Lane "${lane.laneId}" aborted.`, {
            laneId: lane.laneId,
            cause: err,
          });
        }
        throw new TavernBridgeError(
          'lane-failed',
          `Sandbox lane "${lane.laneId}" failed: ${err instanceof Error ? err.message : String(err)}`,
          { laneId: lane.laneId, cause: err },
        );
      } finally {
        clearTimeout(timer);
        activePreprocessTimers.delete(timer);
        sig?.removeEventListener('abort', onOuterAbort);
      }
    };
  }

  const finalResp = await pipeline(initialBlindedRequest, req.signal);

  const diagnostics: TavernBridgeDiagnostics = {
    protocol: req.target.protocol,
    virtualUrl: initialBlindedRequest.url,
    lanesTraversed,
    tamperedHostIgnored,
    tamperedHeadersDropped: [...tamperedHeadersSet],
    upstreamStatus: upstreamStatus || finalResp.status,
    l2PromptReadyApplied,
    elapsedMs: Date.now() - startedAt,
  };
  assertNoSecretLeakInDto(diagnostics, { knownSecrets });

  const collectText = async (): Promise<string> => {
    let text = await readStreamToUtf8(finalResp.body, req.signal);
    if (req.runPostFormatters && req.lanes.length > 0) {
      for (const stage of ['beforeRegex', 'afterRegex'] as const) {
        for (const lane of req.lanes) {
          if (typeof lane.formatMessage === 'function') {
            text = await lane.formatMessage(text, stage, { isUser: false, isSystem: false });
          }
        }
      }
    }
    return text;
  };

  return {
    status: finalResp.status,
    statusText: finalResp.statusText,
    headers: finalResp.headers,
    body: finalResp.body,
    diagnostics,
    collectText,
  };
}
