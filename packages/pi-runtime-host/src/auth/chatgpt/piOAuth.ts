import { createHash } from 'node:crypto';
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { OAuthAuth, OpenAIChatGPTAttempt, OpenAIChatGPTOptions } from '@earendil-works/pi-ai';
import {
  ChatGPTFault,
  checkAbort,
  publicError,
  reportChatGPTFailure,
  oauthFailureSourceCode,
  type ChatGPTFailurePhase,
  type ChatGPTOAuthFailureFacts,
} from './errors';
import { AUTHORIZE_URL, RESOURCE, credentialSchema, type ChatGPTCredential } from './types';

export type ChatGPTAttemptContext = OpenAIChatGPTAttempt;
export type ChatGPTPiOptions = OpenAIChatGPTOptions;
/** Actual public Pi v1 interaction and local-refresh transport, retaining credential parsing at ingress. */
export type ChatGPTPiOAuthPort = Pick<
  OAuthAuth,
  'chatGPTDesktopInterfaceVersion' | 'login' | 'refresh'
>;
export interface ChatGPTOAuthDriver {
  login(input: {
    hostId: string;
    registration?: { clientId: string; idTokenHint?: string };
    enablePlan: boolean;
    signal: AbortSignal;
    onIssuedClient(clientId: string): Promise<void>;
    onBrowserFallback?(fallback: {
      readonly reasonCode: string;
      readonly authorizeUrl: string;
    }): void;
  }): Promise<{ credential: ChatGPTCredential; nonce: string }>;
  refresh(credential: ChatGPTCredential, signal: AbortSignal): Promise<ChatGPTCredential>;
}

/** Extracts a finite, sanitized machine code for browser-launch failures (never leaks secrets or raw URLs). */
export function classifyChatGPTExternalOpenReasonCode(error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : String(error ?? '');
  const bracketed = /\[(EXTERNAL_OPEN_[A-Z0-9_]+)\]/.exec(rawMessage);
  if (bracketed?.[1]) return bracketed[1];
  const errnoCode = (error as NodeJS.ErrnoException | undefined)?.code;
  if (process.platform === 'linux') {
    const isHeadless = !process.env.DISPLAY?.trim() && !process.env.WAYLAND_DISPLAY?.trim();
    const isMissingXdgOpen = errnoCode === 'ENOENT' || /\bENOENT\b/i.test(rawMessage);
    if (isHeadless) return 'EXTERNAL_OPEN_LINUX_HEADLESS';
    if (isMissingXdgOpen) return 'EXTERNAL_OPEN_XDG_OPEN_MISSING';
    return 'EXTERNAL_OPEN_LINUX_FAILED';
  }
  return 'EXTERNAL_OPEN_FAILED';
}

export function validateChatGPTAttempt(attempt: ChatGPTAttemptContext): void {
  const uri = new URL(attempt.redirectUri);
  if (
    uri.protocol !== 'http:' ||
    uri.hostname !== '127.0.0.1' ||
    !uri.port ||
    uri.pathname !== '/auth/callback' ||
    uri.search ||
    uri.hash ||
    uri.username ||
    uri.password ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(attempt.verifier) ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(attempt.nonce) ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(attempt.state) ||
    createHash('sha256').update(attempt.verifier).digest('base64url') !== attempt.challenge
  )
    throw new ChatGPTFault('invalid-callback');
}
export function validateChatGPTAuthorizationURL(
  value: string,
  attempt: ChatGPTAttemptContext,
  hostId: string,
  registration?: { clientId: string; idTokenHint?: string },
  consent = false,
): void {
  const url = new URL(value);
  if (`${url.origin}${url.pathname}` !== AUTHORIZE_URL || url.username || url.password || url.hash)
    throw new ChatGPTFault('invalid-callback');
  const expected: Record<string, string> = {
    client_id: registration?.clientId ?? 'dynamic_agent_client',
    ext_agent_host_id: `urn:uuid:${hostId}`,
    response_type: 'code',
    redirect_uri: attempt.redirectUri,
    resource: RESOURCE,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: attempt.challenge,
    code_challenge_method: 'S256',
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    ...(!registration ? { agent_name_hint: 'Closure' } : {}),
    ...(registration?.idTokenHint ? { id_token_hint: registration.idTokenHint } : {}),
    ...(consent ? { prompt: 'consent' } : {}),
  };
  if (
    [...url.searchParams.keys()].some(
      (key) => !Object.hasOwn(expected, key) || url.searchParams.getAll(key).length !== 1,
    ) ||
    Object.entries(expected).some(([key, item]) => url.searchParams.get(key) !== item)
  )
    throw new ChatGPTFault('invalid-callback');
}

const TERMINAL_OAUTH_CODES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
  'invalid_client',
]);
const TRANSIENT_REFRESH_CODES = new Set<ChatGPTFault['code']>([
  'timeout',
  'network',
  'temporarily-unavailable',
]);

function classifyRefreshError(error: unknown, signal: AbortSignal): ChatGPTFault {
  checkAbort(signal);
  if (error instanceof ChatGPTFault) return error;
  const record =
    error && typeof error === 'object'
      ? (error as { code?: unknown; status?: unknown; oauthCode?: unknown })
      : undefined;
  if (typeof record?.oauthCode === 'string' && TERMINAL_OAUTH_CODES.has(record.oauthCode)) {
    return new ChatGPTFault('reauth-required');
  }
  if (record?.status === 401) return new ChatGPTFault('reauth-required');
  if (record?.status === 429) return new ChatGPTFault('usage-limit');
  if (typeof record?.status === 'number' && record.status >= 500)
    return new ChatGPTFault('temporarily-unavailable');
  if (record?.code === 'openai-oauth-timeout') return new ChatGPTFault('timeout');
  if (record?.code === 'openai-oauth-network') return new ChatGPTFault('network');
  if (record?.code === 'openai-oauth-invalid-response') return new ChatGPTFault('invalid-response');
  return new ChatGPTFault('operation-failed');
}

export function createPiChatGPTOAuthDriver(options: {
  openExternal(url: string): Promise<void>;
  fetch: typeof fetch;
  oauth?: ChatGPTPiOAuthPort;
}): ChatGPTOAuthDriver {
  if (!options.oauth) registerBunOAuthFlows();
  const oauth = options.oauth ?? openaiProvider().auth!.oauth!;
  function requireInterface() {
    if (oauth.chatGPTDesktopInterfaceVersion !== 1)
      throw new ChatGPTFault('integration-unavailable');
  }
  return {
    async login(input) {
      requireInterface();
      checkAbort(input.signal);
      let attempt: ChatGPTAttemptContext | undefined,
        issued: string | undefined,
        browser: Promise<void> | undefined;
      const controller = new AbortController(),
        signal = AbortSignal.any([
          input.signal,
          controller.signal,
          AbortSignal.timeout(5 * 60_000),
        ]);
      let phase: ChatGPTFailurePhase = 'oauth-start';
      let browserState: ChatGPTOAuthFailureFacts['browserState'] = 'not-requested';
      const reportFailure = (failurePhase: ChatGPTFailurePhase, error: unknown): void => {
        reportChatGPTFailure(failurePhase, publicError(error), {
          sourceCode: oauthFailureSourceCode(error),
          attemptValidated: attempt !== undefined,
          browserState,
          issuedClientObserved: issued !== undefined,
        });
      };
      try {
        const result = await oauth.login(
          {
            signal,
            prompt: (interaction) => {
              const pendingSignal = AbortSignal.any([
                signal,
                ...(interaction.signal ? [interaction.signal] : []),
              ]);
              return new Promise((_resolve, reject) => {
                const abort = () => {
                  pendingSignal.removeEventListener('abort', abort);
                  try {
                    checkAbort(pendingSignal);
                  } catch (error) {
                    reject(error);
                  }
                };
                pendingSignal.addEventListener('abort', abort, { once: true });
                if (pendingSignal.aborted) abort();
              });
            },
            notify: (event) => {
              if (event.type !== 'auth_url') return;
              try {
                checkAbort(signal);
                if (!attempt || !event.url || browser) throw new ChatGPTFault('invalid-callback');
                phase = 'oauth-authorize';
                validateChatGPTAuthorizationURL(
                  event.url,
                  attempt,
                  input.hostId,
                  input.registration,
                  input.enablePlan,
                );
                phase = 'oauth-browser';
                browserState = 'pending';
                const authorizeUrl = event.url;
                const recordBrowserFallback = (openError: unknown) => {
                  browserState = 'rejected';
                  reportFailure('oauth-browser', openError);
                  if (!signal.aborted) {
                    input.onBrowserFallback?.({
                      reasonCode: classifyChatGPTExternalOpenReasonCode(openError),
                      authorizeUrl,
                    });
                  }
                };
                let rawBrowser: Promise<void>;
                try {
                  rawBrowser = Promise.resolve(options.openExternal(authorizeUrl));
                } catch (syncError) {
                  recordBrowserFallback(syncError);
                  browser = Promise.resolve();
                  return;
                }
                // Pi's notify is synchronous. When launching the browser fails after authorizeUrl
                // validation, keep the local 127.0.0.1 callback server alive and surface a read-only
                // browserFallback URL instead of aborting the attempt.
                browser = rawBrowser.then(
                  () => {
                    browserState = 'resolved';
                  },
                  (openError) => {
                    recordBrowserFallback(openError);
                  },
                );
              } catch (error) {
                if (!browser && browserState === 'pending') browserState = 'rejected';
                controller.abort();
                throw error;
              }
            },
          },
          {
            getDeviceId: () => input.hostId,
            agentName: 'Closure',
            openaiChatGPT: {
              ...input.registration,
              consent: input.enablePlan,
              callbackPort: 0,
              fetch: options.fetch,
              async onAttempt(value) {
                checkAbort(signal);
                if (attempt) throw new ChatGPTFault('invalid-callback');
                phase = 'oauth-attempt';
                validateChatGPTAttempt(value);
                attempt = { ...value };
                phase = 'oauth-start';
              },
              async onIssuedClient(clientId) {
                checkAbort(signal);
                if (
                  !attempt ||
                  issued ||
                  !clientId.trim() ||
                  clientId === 'dynamic_agent_client' ||
                  (input.registration && clientId !== input.registration.clientId)
                )
                  throw new ChatGPTFault('identity-mismatch');
                phase = 'oauth-issued-client';
                await input.onIssuedClient(clientId);
                checkAbort(signal);
                issued = clientId;
                phase = 'oauth-start';
              },
            },
          },
        );
        if (browser) {
          let abort!: () => void;
          try {
            await Promise.race([
              browser,
              new Promise<never>((_resolve, reject) => {
                abort = () => {
                  try {
                    checkAbort(signal);
                  } catch (error) {
                    reject(error);
                  }
                };
                signal.addEventListener('abort', abort, { once: true });
                if (signal.aborted) abort();
              }),
            ]);
          } finally {
            signal.removeEventListener('abort', abort);
          }
        }
        checkAbort(signal);
        phase = 'oauth-result';
        const credential = credentialSchema.safeParse(result);
        if (
          !attempt ||
          !browser ||
          !issued ||
          !credential.success ||
          credential.data.clientId !== issued
        )
          throw new ChatGPTFault('invalid-identity');
        return { credential: credential.data, nonce: attempt.nonce };
      } catch (error) {
        reportFailure(phase, error);
        throw error;
      } finally {
        controller.abort();
      }
    },
    async refresh(credential, signal) {
      requireInterface();
      checkAbort(signal);
      for (let attemptIndex = 0; attemptIndex < 2; attemptIndex++) {
        try {
          const result = credentialSchema.parse(
            await oauth.refresh(credential, signal, { fetch: options.fetch }),
          );
          checkAbort(signal);
          if (result.clientId !== credential.clientId) throw new ChatGPTFault('identity-mismatch');
          return result;
        } catch (error) {
          const fault = classifyRefreshError(error, signal);
          if (attemptIndex === 0 && !signal.aborted && TRANSIENT_REFRESH_CODES.has(fault.code))
            continue;
          throw fault;
        }
      }
      throw new ChatGPTFault('operation-failed');
    },
  };
}
