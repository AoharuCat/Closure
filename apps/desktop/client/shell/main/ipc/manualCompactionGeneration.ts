import { createHash, randomUUID } from 'node:crypto';
import type { ManualCompactionOptions, WorkflowRuntime } from '@closure/desktop-agent';
import {
  buildCompactionInstructions,
  extractVerbalConstraintsFromSummary,
  extractVerbalConstraintsFromTexts,
} from '@closure/pi-runtime-host/runtime/lcm/summarizerPrompt';
import {
  captureRoutedNativeOperation,
  runRoutedNativeSessionCompaction,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';

const MANUAL_COMPACTION_TARGET_TOKENS = 2_000;

const sourceHash = (session: NonNullable<ReturnType<WorkflowRuntime['getSession']>>) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        session.id,
        session.projectPath,
        session.messages,
        session.contextState?.compactedSummary ?? null,
      ]),
    )
    .digest('hex');

function buildManualCompactionInstructionsForSession(
  session: NonNullable<ReturnType<WorkflowRuntime['getSession']>>,
): string {
  const priorSummary = session.contextState?.compactedSummary;
  const priorConstraints = extractVerbalConstraintsFromSummary(priorSummary);
  const userConstraints = extractVerbalConstraintsFromTexts(
    session.messages
      .filter(
        (msg) =>
          msg.role === 'user' &&
          msg.kind !== 'session_state_note' &&
          typeof msg.content === 'string',
      )
      .map((msg) => msg.content),
  );
  const mergedConstraints = [...new Set([...priorConstraints, ...userConstraints])];
  return buildCompactionInstructions({
    targetTokens: MANUAL_COMPACTION_TARGET_TOKENS,
    condensed: Boolean(priorSummary?.trim()),
    ...(mergedConstraints.length > 0 ? { verbatimConstraints: mergedConstraints } : {}),
  });
}

export function createManualCompactionGeneration(
  runtime: WorkflowRuntime,
  sessionId: string,
  abort: AbortSignal,
): {
  options: ManualCompactionOptions;
  finish: () => Promise<void>;
} {
  const session = runtime.getSession(sessionId);
  if (!session) throw new Error('native-manual-compaction-session-unavailable');
  const basis = sourceHash(session);
  const compactionInstructions = buildManualCompactionInstructionsForSession(session);
  const validateSource = () => {
    abort.throwIfAborted();
    const current = runtime.getSession(sessionId);
    if (!current || current.status === 'running' || sourceHash(current) !== basis)
      throw new Error('native-manual-compaction-source-stale');
  };
  validateSource();
  const requestId = `manual-compaction:${sessionId}:${randomUUID()}`;
  const capture = captureRoutedNativeOperation({
    projectPath: session.projectPath,
    authorIntake: true,
    roles: {
      contextSummary: { slot: 'configured-default', apiDefaults: { maxOutputTokens: 4096 } },
    },
  });
  return {
    options: {
      abort,
      validateSource,
      nativeCompact: async () => {
        validateSource();
        const result = await runRoutedNativeSessionCompaction({
          projectPath: session.projectPath,
          sessionId,
          requestId,
          capture,
          instructions: compactionInstructions,
          sourceRevisions: { manual_compaction_source: basis },
          validateSource,
          abort,
        });
        validateSource();
        if (result.status === 'error') throw new Error(result.error);
        if (result.status === 'aborted')
          throw new DOMException('manual-compaction-stopped', 'AbortError');
        const metrics = result as { usedTokens?: number; windowTokens?: number | null };
        return {
          changed: result.changed,
          compactedCount: result.compactedCount,
          ...(typeof metrics.usedTokens === 'number' && Number.isFinite(metrics.usedTokens)
            ? { usedTokens: metrics.usedTokens }
            : {}),
          ...(typeof metrics.windowTokens === 'number' &&
          Number.isSafeInteger(metrics.windowTokens) &&
          metrics.windowTokens > 0
            ? { windowTokens: metrics.windowTokens }
            : {}),
        };
      },
    },
    // The native port owns its bounded cancellation lifecycle; no detached helper process is retained.
    finish: async () => undefined,
  };
}
