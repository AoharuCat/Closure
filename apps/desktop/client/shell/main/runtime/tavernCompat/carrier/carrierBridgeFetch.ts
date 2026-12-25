import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  TavernBridgeError,
  executeBlindOnionBridge,
  type TavernBridgeDiagnostics,
  type TavernBridgeLaneAdapter,
} from '../sandbox';
import { extractL2ChatMessagesFromWireBody } from './carrierHelpers';
import type { TavernAttemptPrepContext } from './carrierAttemptPrep';

/**
 * Leaf helper building the blind-onion `fetch` wrapper used during L3 tavern sandbox attempts.
 * Preserves Vertex OAuth redaction, response_format passthrough, and strict zero-secret-leak guard.
 */
export function createTavernBridgeFetchWrapper(
  ctx: TavernAttemptPrepContext,
  lanes: readonly TavernBridgeLaneAdapter[],
  reqResponseFormat: unknown,
  onDiagnostics: (diag: TavernBridgeDiagnostics) => void,
): (baseUpstream: typeof globalThis.fetch) => typeof globalThis.fetch {
  const { input, binding, knownSecrets } = ctx;
  return (baseUpstream: typeof globalThis.fetch): typeof globalThis.fetch =>
    async (fetchInput, fetchInit) => {
      const endpointUrl =
        fetchInput instanceof URL
          ? fetchInput.href
          : typeof Request !== 'undefined' && fetchInput instanceof Request
            ? fetchInput.url
            : String(fetchInput);
      const rawBody =
        typeof fetchInit?.body === 'string'
          ? (JSON.parse(fetchInit.body) as Record<string, unknown>)
          : {};
      if (
        ctx.bridgeProtocol !== 'google' &&
        reqResponseFormat !== undefined &&
        rawBody.response_format === undefined
      ) {
        rawBody.response_format = reqResponseFormat;
      }
      const vertexAuth =
        input.resolved.protocol === 'google-vertex' && fetchInit?.headers
          ? new Headers(fetchInit.headers).get('authorization')?.trim() || undefined
          : undefined;
      if (vertexAuth) {
        for (const s of [vertexAuth, vertexAuth.replace(/^Bearer\s+/i, '').trim()]) {
          if (s.length >= 4 && !knownSecrets.includes(s)) knownSecrets.push(s);
        }
      }
      const endpointVariant = endpointUrl.endsWith('/responses') ? 'responses' : 'chat_completions';
      const l2ChatMessages = extractL2ChatMessagesFromWireBody(
        ctx.bridgeProtocol!,
        endpointVariant,
        rawBody,
      );
      if (vertexAuth) {
        try {
          assertNoSecretLeakInDto({ rawBody, l2ChatMessages }, { knownSecrets });
        } catch (err) {
          throw new TavernBridgeError(
            'secret-leak-blocked',
            'Refused to enter sandbox: OAuth token detected in outbound payload.',
            { cause: err },
          );
        }
      }
      const dispatcher = (fetchInit as { dispatcher?: unknown } | undefined)?.dispatcher;
      const bridgeRes = await executeBlindOnionBridge({
        projectId: ctx.projectId,
        projectDir: ctx.projectPath,
        lanes,
        body: rawBody,
        signal: fetchInit?.signal ?? input.signal,
        target: {
          protocol: ctx.bridgeProtocol!,
          endpointUrl,
          model: input.resolved.modelId,
          apiKey: input.resolved.apiKey,
          customHeaders: input.resolved.customHeaders,
          stream: Boolean(rawBody.stream) || endpointUrl.includes('streamGenerateContent'),
          endpointVariant,
        },
        trackPolicy: {
          effectiveRatingTrack: ctx.effectiveRatingTrack,
          enabledTracks: binding.enabledTracks,
        },
        ...(l2ChatMessages ? { l2ChatMessages } : {}),
        upstreamFetch: async (url, init) => {
          const hdrs = new Headers(init?.headers);
          if (vertexAuth && !hdrs.has('authorization')) hdrs.set('authorization', vertexAuth);
          return baseUpstream(url, {
            ...init,
            headers: hdrs,
            ...(fetchInit?.redirect ? { redirect: fetchInit.redirect } : {}),
            ...(dispatcher !== undefined ? { dispatcher } : {}),
          } as RequestInit);
        },
      });
      onDiagnostics(bridgeRes.diagnostics);
      return new Response(bridgeRes.body, {
        status: bridgeRes.status,
        statusText: bridgeRes.statusText,
        headers: bridgeRes.headers,
      });
    };
}
