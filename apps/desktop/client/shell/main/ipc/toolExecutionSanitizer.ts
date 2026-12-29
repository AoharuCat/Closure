import {
  readLeaderPersonaConfig,
  sanitizePersonaQuirksFromPayload,
  shouldSanitizeToolArgs,
} from '@closure/desktop-agent';

/**
 * Single-gate persona sanitizer middleware for tool execution.
 * Closes non-native bridge bypasses and strips persona quirks from write/plan/memory/inquiry args.
 */
export async function sanitizeToolExecutionParams<T>(
  toolId: string,
  params: T,
  context: { projectDir: string; sessionId: string },
): Promise<T> {
  if (!shouldSanitizeToolArgs(toolId) || params === undefined || params === null) {
    return params;
  }
  try {
    const persona = await readLeaderPersonaConfig({
      projectPath: context.projectDir,
      sessionId: context.sessionId,
    });
    return sanitizePersonaQuirksFromPayload(params, persona).value;
  } catch {
    return sanitizePersonaQuirksFromPayload(params).value;
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}
