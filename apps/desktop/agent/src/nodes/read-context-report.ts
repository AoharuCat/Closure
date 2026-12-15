import { createHash } from 'node:crypto';
import {
  compileReportSchema,
  estimateTextTokens,
  type CompileReadContext,
  type NativeReadContext,
  type PiNativeChapterSourceBasis,
  type PiNativeChildInput,
  type PiNativeChildResult,
  type PiNativeOneShotResult,
} from '@closure/shared-contracts';
import { currentChainNodeScope } from '../runtime/chainNodeScope';

const hash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Mutates only the existing compile_report artifact. Native originals/entries keep the actual payloads. */
export function createReadContextReport(
  artifacts: Record<string, unknown>,
  context?: NativeReadContext,
  basis?: PiNativeChapterSourceBasis,
) {
  if (!context) return undefined;
  const existing = compileReportSchema.safeParse(artifacts.compile_report);
  const prepared: CompileReadContext = {
    version: 1,
    context_sha256: context.contextSha256,
    presentation_order_sha256: context.presentationOrder.witnessSha256,
    ...(context.binding
      ? {
          source_witness_sha256: context.binding.sourceWitnessSha256,
          input_entry_id: context.binding.inputEntryId,
          input_sha256: context.binding.inputSha256,
        }
      : {}),
    ...(basis ? { source_basis_sha256: hash(basis) } : {}),
    scope: {
      h: JSON.stringify(context.h),
      t: JSON.stringify(context.t),
      pov: JSON.stringify(context.pov),
    },
    prepared_sources: [
      ...['settings_context', 'style_context', 'chapter_brief_input', 'scene_graph'].map(
        (artifact) => ({
          artifact,
          purpose: 'author-planning-reference',
          state: Object.hasOwn(artifacts, artifact)
            ? ('prepared' as const)
            : ('unavailable' as const),
          ...(Object.hasOwn(artifacts, artifact) ? { sha256: hash(artifacts[artifact]) } : {}),
          reason: Object.hasOwn(artifacts, artifact)
            ? 'prepared-reference-not-model-delivery'
            : 'source-not-prepared',
        }),
      ),
      ...['world_state_snapshot', 'cognition_snapshot', 'presence_signal'].map((artifact) => ({
        artifact,
        purpose: 'qualified-narrative-projection',
        state:
          context.t.kind === 'unknown'
            ? ('omitted' as const)
            : Object.hasOwn(artifacts, artifact)
              ? ('prepared' as const)
              : ('unavailable' as const),
        ...(Object.hasOwn(artifacts, artifact) ? { sha256: hash(artifacts[artifact]) } : {}),
        reason:
          context.t.kind === 'unknown'
            ? 'story-time-unknown'
            : Object.hasOwn(artifacts, artifact)
              ? 'qualified-at-frozen-h-t-pov'
              : 'projection-not-prepared',
      })),
    ],
    inputs:
      existing.success && existing.data.read_context?.context_sha256 === context.contextSha256
        ? existing.data.read_context.inputs
        : [],
  };
  artifacts.compile_report = {
    ...(existing.success
      ? existing.data
      : {
          segments: [{ name: 'prepared-context-not-token-compiled', token_estimate: 0 }],
          total: 0,
          overloaded: false,
        }),
    read_context: prepared,
  };
  function begin(
    input: Omit<
      CompileReadContext['inputs'][number],
      'input_sha256' | 'token_estimate' | 'status' | 'reason'
    >,
    payload: unknown,
  ) {
    const scope = currentChainNodeScope();
    const fact: CompileReadContext['inputs'][number] = {
      ...input,
      ...(scope?.chainRunId ? { run_id: scope.chainRunId } : {}),
      ...(scope ? { node_id: scope.chainNodeId } : {}),
      input_sha256: hash(payload),
      token_estimate: estimateTextTokens(JSON.stringify(payload)),
      status: 'prepared-delivery-unverified',
      reason: 'native-dispatch-not-yet-confirmed',
    };
    // The compiler replaces token segments but preserves this same report object.
    prepared.inputs.push(fact);
    return fact;
  }
  return {
    beginOneShot(
      input: {
        invocationKey: string;
        attempt: number;
        role: string;
        systemPrompt: string;
        userContent: unknown;
        history: unknown;
        maxOutputTokens?: number;
      },
      sourceRevisions: Readonly<Record<string, string>>,
    ) {
      return begin(
        {
          recipe: 'native-chapter-one-shot-v1',
          invocation_key: input.invocationKey,
          attempt: input.attempt,
          role: input.role,
          source_revisions_sha256: hash(sourceRevisions),
          ...(input.maxOutputTokens ? { output_reserve: input.maxOutputTokens } : {}),
        },
        {
          systemPrompt: input.systemPrompt,
          userContent: input.userContent,
          history: input.history,
        },
      );
    },
    completeOneShot(fact: CompileReadContext['inputs'][number], result: PiNativeOneShotResult) {
      if (!result.nativeEntryId) return;
      Object.assign(fact, {
        status: 'native-answer-committed',
        native_entry_id: result.nativeEntryId,
        model_ref: { ...result.modelRef },
        replayed: result.replayed,
        ...(result.operation ? { operation: { ...result.operation } } : {}),
        reason: result.replayed
          ? 'existing-native-answer-reused-no-new-delivery'
          : 'native-answer-links-exact-input-and-source-receipts',
      });
    },
    beginChild(input: PiNativeChildInput) {
      const fact = begin(
        {
          recipe: 'native-chapter-child-initial-v1',
          role: input.operation?.role ?? input.role,
          invocation_key: input.operation?.invocationKey ?? input.requestId,
          attempt: input.operation?.attempt ?? 1,
          native_request_id: input.requestId,
          ...(input.operation ? { operation: { ...input.operation.ref } } : {}),
          source_revisions_sha256: hash(
            input.operation?.sourceRevisions ?? input.sourceRevisions ?? {},
          ),
        },
        {
          systemPrompt: input.systemPrompt,
          taskPrompt: input.taskPrompt,
          tools: input.tools,
          contextContinuation: input.contextContinuation,
        },
      );
      return (result: PiNativeChildResult) => {
        if (result.status !== 'completed') return;
        Object.assign(fact, {
          status: 'native-child-completed',
          native_conversation_id: result.nativeConversationId,
          ...(result.operation ? { operation: { ...result.operation } } : {}),
          ...(result.committedRounds === undefined
            ? {}
            : { committed_rounds: result.committedRounds }),
          reason:
            'initial-input-only-subsequent-model-recipes-tool-evidence-and-coverage-in-native-conversation',
        });
      };
    },
  };
}

/**
 * Merges `nextReport` with the live validated `read_context` reference from `previous`, so
 * `createReadContextReport`'s `prepared.inputs.push(fact)` continues populating the active
 * `compile_report` artifact across subsequent chapter-chain nodes.
 */
export function preserveCompileReportReadContext<T extends Record<string, unknown>>(
  previous: unknown,
  nextReport: T,
): T & { read_context?: CompileReadContext } {
  const parsed = compileReportSchema.safeParse(previous);
  if (!parsed.success || !parsed.data.read_context) return nextReport;
  const liveReadContext =
    typeof previous === 'object' && previous !== null && 'read_context' in previous
      ? (previous as { read_context?: CompileReadContext }).read_context
      : undefined;
  return {
    ...nextReport,
    read_context: liveReadContext ?? parsed.data.read_context,
  };
}
