import type { ChatGPTError } from '@closure/shared-contracts';
import { chatGPTErrorSchema } from '@closure/shared-contracts/contracts/chatgpt';
import { getLogger } from '@closure/shell-core/logger';

/** Static codes only: never attach an OAuth response, token, callback URL or cause. */
export class ChatGPTFault extends Error {
  constructor(readonly code: ChatGPTError) {
    super(code);
    this.name = 'ChatGPTFault';
  }
}
export function publicError(error: unknown): ChatGPTError {
  return error instanceof ChatGPTFault ? error.code : 'operation-failed';
}
const failurePhases = [
  'ipc-trust',
  'ipc-service',
  'ipc-action',
  'ipc-response',
  'service-ready',
  'service-action',
  'service-snapshot',
  'store-ready',
  'store-read',
  'store-change',
  'store-encrypt',
  'store-write',
  'store-readback',
  'login-store',
  'login-oauth',
  'login-issued-client',
  'login-identity',
  'login-commit',
  'oauth-start',
  'oauth-attempt',
  'oauth-authorize',
  'oauth-browser',
  'oauth-issued-client',
  'oauth-result',
] as const;
export type ChatGPTFailurePhase = (typeof failurePhases)[number];

const oauthSourceCodes = [
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'openai-oauth-device-id-required',
  'openai-oauth-invalid-options',
  'openai-oauth-invalid-client',
  'openai-oauth-invalid-callback',
  'openai-oauth-authorization-rejected',
  'openai-oauth-callback-unavailable',
  'openai-oauth-cancelled',
  'openai-oauth-timeout',
  'openai-oauth-network',
  'openai-oauth-token-rejected',
  'openai-oauth-invalid-response',
  'openai-oauth-hook-failed',
] as const;
export function oauthFailureSourceCode(
  error: unknown,
): (typeof oauthSourceCodes)[number] | 'other' {
  try {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return oauthSourceCodes.find((value) => value === code) ?? 'other';
  } catch {
    // Inspecting a diagnostic field cannot replace the authentication failure.
    return 'other';
  }
}
const browserStates = ['not-requested', 'pending', 'resolved', 'rejected'] as const;
export interface ChatGPTOAuthFailureFacts {
  sourceCode: ReturnType<typeof oauthFailureSourceCode>;
  attemptValidated: boolean;
  browserState: (typeof browserStates)[number];
  issuedClientObserved: boolean;
}

/** Failure-only finite fields. Never pass the exception, URL or account into diagnostics. */
export function reportChatGPTFailure(
  phase: ChatGPTFailurePhase,
  code: ChatGPTError,
  facts?: ChatGPTOAuthFailureFacts,
): void {
  try {
    if (!failurePhases.includes(phase) || !chatGPTErrorSchema.safeParse(code).success) return;
    if (
      facts &&
      (typeof facts.attemptValidated !== 'boolean' ||
        typeof facts.issuedClientObserved !== 'boolean' ||
        !browserStates.includes(facts.browserState) ||
        !(
          facts.sourceCode === 'other' ||
          oauthSourceCodes.some((value) => value === facts.sourceCode)
        ))
    )
      return;
    // Rebuild only fixed fields; neither extra properties nor the original error enter either sink.
    const fields = {
      phase,
      code,
      ...(facts
        ? {
            sourceCode: facts.sourceCode,
            attemptValidated: facts.attemptValidated,
            browserState: facts.browserState,
            issuedClientObserved: facts.issuedClientObserved,
          }
        : {}),
    };
    const mirror = JSON.stringify({ message: 'ChatGPT action failed', ...fields }) + '\n';
    try {
      getLogger().warn(fields, 'ChatGPT action failed');
    } catch {
      /* A private-file logger failure must not prevent the finite stderr observation. */
    }
    // Packaged logger has no console sink. Manual owner filters this fixed event in memory.
    process.stderr.write(mirror);
  } catch {
    /* Diagnostics cannot replace the original failure or change authentication. */
  }
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new ChatGPTFault(
      signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
        ? 'timeout'
        : 'cancelled',
    );
}
