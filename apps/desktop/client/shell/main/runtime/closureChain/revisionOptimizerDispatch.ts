import {
  buildSelectionAnchor,
  normalizeRevisionScope,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type CompileRevisionIntentInput,
  type RevisionIntent,
} from '@closure/shared-contracts';
import { parseRevisionIntent } from '@closure/shared-contracts/agent-tools';
import { getLogger } from '@closure/shell-core/logger';
import type { getAgentRuntime } from '../../ipc/agentIpc/runLeaseRegistry';

export type RevisionOptimizerOutcome =
  | { status: 'ok'; intent: RevisionIntent }
  | { status: 'optimizer-unavailable' }
  | { status: 'dispatch-failed'; message: string }
  | { status: 'parse-failed'; contentLength: number };

const OPTIMIZER_RAW_LOG_CAP = 2000;

export async function dispatchRevisionOptimizerForIpc(
  runtime: ReturnType<typeof getAgentRuntime>,
  input: CompileRevisionIntentInput,
): Promise<RevisionOptimizerOutcome> {
  if (typeof runtime.runAgentWithExplicitSystem !== 'function') {
    return { status: 'optimizer-unavailable' };
  }

  const normalizedScope =
    input.revisionScope !== undefined ? normalizeRevisionScope(input.revisionScope) : undefined;
  const vars: Record<string, string> = {
    selectedPassage: input.selectedPassage,
    userInstruction: input.userInstruction,
    chapterContext: input.chapterContext ?? '',
    auditFindings: input.auditFindings ?? '',
    ...(normalizedScope ? { revisionScope: normalizedScope } : {}),
  };
  try {
    const result = await runtime.runAgentWithExplicitSystem(
      input.sessionId,
      'revision-optimizer-agent',
      vars,
      { allowedTools: [...UNIFIED_RETRIEVAL_TOOL_IDS, 'query_story'] },
    );
    const intent = parseRevisionIntent(result.content);
    if (!intent) {
      getLogger().warn(
        {
          sessionId: input.sessionId,
          contentLength: result.content.length,
          raw: result.content.slice(0, OPTIMIZER_RAW_LOG_CAP),
        },
        'closure:compile-revision-intent: revision-optimizer output failed RevisionIntent parse (raw truncated in log)',
      );
      return { status: 'parse-failed', contentLength: result.content.length };
    }
    const anchor = buildSelectionAnchor(
      input.draftText,
      input.selectedPassage,
      input.selectionFrom,
      input.selectionTo,
      input.anchorContextChars,
    );
    return {
      status: 'ok',
      intent: {
        ...intent,
        scope: { anchor },
        ...(normalizedScope ? { revisionScope: normalizedScope } : {}),
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { sessionId: input.sessionId, err: message },
      'closure:compile-revision-intent: revision-optimizer dispatch failed → graceful null',
    );
    return { status: 'dispatch-failed', message };
  }
}
