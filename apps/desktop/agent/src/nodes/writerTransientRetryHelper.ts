import type { RunSnapshot } from '../contracts/run';
import { logger } from '../logger';
import { isAbortError } from './llm-node';

export const WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS = 8;

const NON_RETRYABLE_WRITER_ERROR_RE =
  /(?:aborted|turn-parent-cancelled|cancel-generation-mismatch|original-request-cancelled|run-budget-|native-model-budget-|source-changed|readonly_tool_failure|missing_required_tools|phase1_parse_failed|writer-output:|invalid_params|schema)/i;
const TRANSIENT_WRITER_TRANSPORT_ERROR_RE =
  /(?:acp-spike-terminal-with-pending-tool|acp-spike-(?:stream|eof|process-exit|disconnected|transport)|ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|socket hang up|stream-premature-close|transport-dropped|unexpected EOF)/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Returns true only for transient transport drops eligible for a single pre-prose auto-retry. */
export function isTransientWriterTransportError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!msg || NON_RETRYABLE_WRITER_ERROR_RE.test(msg)) return false;
  return TRANSIENT_WRITER_TRANSPORT_ERROR_RE.test(msg);
}

export function hasCompleteChapterBrief(chapterBrief: unknown): boolean {
  if (!chapterBrief || typeof chapterBrief !== 'object' || Array.isArray(chapterBrief)) {
    return false;
  }
  const rec = chapterBrief as Record<string, unknown>;
  const hasScenes = Array.isArray(rec.scenes) && rec.scenes.length > 0;
  const hasBeats = Array.isArray(rec.beats) && rec.beats.length > 0;
  const hasGoal =
    isNonEmptyString(rec.goal) ||
    isNonEmptyString(rec.chapterGoal) ||
    isNonEmptyString(rec.summary) ||
    isNonEmptyString(rec.plan) ||
    isNonEmptyString(rec.sceneExecutionContract);
  return hasScenes || hasBeats || hasGoal;
}

export function buildCompleteBriefPhase1BudgetLine(phase1MaxRounds?: number): string {
  return `- **【精简自查预算】** 上方已提供完整的本章规划简报（chapter_brief）。请只针对强制必查维度与真正存在疑问的关键事实做定向核查，并在**同一回合内并行调用相互独立的只读门面**（如同时调用 inspect_world(mode="bundle")、inspect_plot(mode="bundle")、read_chapters(mode="summaries")、recall_story 等），严禁每轮只调 1 个工具串行拉满回合（建议 2–4 轮收束，硬上限 ${phase1MaxRounds ?? WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS} 轮）；拿到关键证据后立即输出调查简报 JSON 并进入写作。`;
}

export async function runWithSingleTransientTransportRetry<T>(input: {
  retryState: { used: boolean };
  signal?: AbortSignal;
  nodeId: string;
  phaseLabel: string;
  canRetryBeforeProse: () => boolean;
  onBeforeRetry?: () => Promise<void> | void;
  onAbort?: () => void;
  onNonRetryableError: (err: unknown) => T;
  runAttempt: () => Promise<T>;
}): Promise<T> {
  for (let attempt = 0; attempt <= 1; attempt += 1) {
    try {
      return await input.runAttempt();
    } catch (err) {
      if (isAbortError(err) || input.signal?.aborted) {
        input.onAbort?.();
        throw err;
      }
      if (
        !input.retryState.used &&
        input.canRetryBeforeProse() &&
        isTransientWriterTransportError(err)
      ) {
        input.retryState.used = true;
        logger.warn(
          {
            nodeId: input.nodeId,
            err: err instanceof Error ? err.message : String(err),
            attempt: attempt + 1,
          },
          `writer-node: ${input.phaseLabel} transient transport drop before prose → single clean auto-retry`,
        );
        await input.onBeforeRetry?.();
        continue;
      }
      return input.onNonRetryableError(err);
    }
  }
  return input.onNonRetryableError(new Error('writer-node: exhausted transient retry'));
}

export function markResearchDegraded(run: RunSnapshot, reason: string): void {
  run.artifacts['research_brief'] = { degraded: true, reason };
  logger.warn({ reason }, 'writer-node: 自查降级 → 单发直写（research_brief 标 degraded）');
}

export function markCastDeclarationDegraded(run: RunSnapshot, reason: string): void {
  run.artifacts['cast_declaration'] = { degraded: true, reason };
  logger.warn({ reason }, 'writer-node: 出场申报降级 → 无申报（保守账由纯代码对拍通道兜底）');
}

export function clearStaleCastDeclaration(run: RunSnapshot, where: string): void {
  if (run.artifacts['cast_declaration'] !== undefined) {
    delete run.artifacts['cast_declaration'];
    logger.info({ where }, 'writer-node: 清 stale cast_declaration（旧申报与本轮重跑互斥）');
  }
}

export function clearStaleSuspension(run: RunSnapshot, where: string): void {
  const research = run.artifacts['research_brief'] as { suspended?: unknown } | undefined;
  if (research !== undefined && research.suspended !== undefined) {
    delete research.suspended;
    logger.info(
      { where },
      'writer-node: 清 stale research_brief.suspended（悬挂态与本轮重跑互斥）',
    );
  }
}

export function escapeInterruptedPartialOutput(raw: string): string {
  return raw.replace(
    /<(\/?)interrupted_partial_output([^>]*)>/gi,
    '&lt;$1interrupted_partial_output$2&gt;',
  );
}
