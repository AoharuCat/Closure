import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isStrictOneshotRole, isZeroToolIsolatedRole } from '../../agent/agentDefinitions';
import { compileSharedStoryContext, formatRadarWatermark } from '../../context/sharedStoryContext';
import { hydrateCappedChildSharedStoryContext } from '../toolResultBudget';
import { RESEARCHER_ROLE } from '../../tool/dispatch-researcher';
import { COUNCIL_MEMBER_ROLE } from '../../tool/dispatch-council';
import {
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ROLE,
} from '../../tool/chain-consultation-tools';
import { researchToolPolicy } from '@closure/shared-contracts/server';
import { classifyTool } from '../toolPolicy';
import {
  type ExplicitChildTerminal,
  type SessionMessage,
  type SessionState,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../../types';
import { getRuntimeIncidentAgentHooks } from './sessionStateProvidersAndRadar';

export const DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS = 60;
export const BG_RESUME_FALLBACK_TOTAL_MAX_CHARS = 16_000;

export function reportBgFailedIncident(info: {
  projectPath?: string;
  parentSessionId: string;
  taskId: string;
  role: string;
  error: string;
  notify?: 'toast' | 'wake' | 'silent';
  autoResumeCount: number;
}): boolean {
  try {
    return getRuntimeIncidentAgentHooks()?.onBgTaskFailed?.(info) === true;
  } catch {
    return false;
  }
}

/**
 * Canonical deduplication key `(runId, eventKind, nodeId, revision)` for the
 * 5 real-time DeepInquiry Leader milestones to prevent high-frequency spam.
 */
export function buildLeaderMilestoneDedupeKey(input: {
  readonly runId: string;
  readonly eventKind: import('@closure/shared-contracts').LeaderMilestoneEventKind;
  readonly nodeId?: string;
  readonly revision?: number;
}): string {
  const cleanRunId = input.runId.trim();
  const cleanNodeId = input.nodeId?.trim() || 'root';
  const rev =
    typeof input.revision === 'number' && Number.isFinite(input.revision)
      ? Math.max(0, Math.trunc(input.revision))
      : 0;
  return `deep-inquiry:${input.eventKind}:${cleanRunId}:${cleanNodeId}:rev${rev}`;
}

/** Tail-keeping bounded transcript builder for non-native `bg_task_resume` fallback recovery. */
export function buildBoundedBgResumeTranscript(
  messages: readonly SessionMessage[],
  maxTotalChars: number = BG_RESUME_FALLBACK_TOTAL_MAX_CHARS,
): string {
  const entries = messages
    .filter((m) => m.role === 'assistant' || m.role === 'tool')
    .map((m) =>
      m.role === 'tool' && m.toolResults?.length
        ? m.toolResults
            .map(
              (tr) =>
                `[tool:${tr.toolName}] ${typeof tr.output === 'string' ? tr.output.slice(0, 1200) : ''}`,
            )
            .join('\n')
        : `[assistant] ${m.content.slice(0, 1200)}`,
    )
    .filter((line) => line.trim().length > 0);
  if (entries.length === 0) return '';
  const joined = entries.join('\n');
  if (joined.length <= maxTotalChars) return joined;
  const effectiveBudget = Math.max(256, maxTotalChars - 72);
  const keptReversed: string[] = [];
  for (let i = entries.length - 1, used = 0; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const sep = keptReversed.length > 0 ? 1 : 0;
    if (used + sep + entry.length <= effectiveBudget) {
      keptReversed.push(entry);
      used += sep + entry.length;
    } else if (keptReversed.length === 0) {
      keptReversed.push(entry.slice(-effectiveBudget));
      break;
    } else break;
  }
  const omittedCount = Math.max(0, entries.length - keptReversed.length);
  const kept = keptReversed.reverse();
  if (omittedCount === 0) return kept.join('\n').slice(-maxTotalChars);
  const combined = `[... 省略较早 ${omittedCount} 条历史记录，仅保留最近回执 ...]\n${kept.join('\n')}`;
  return combined.length <= maxTotalChars ? combined : combined.slice(-maxTotalChars);
}

/**
 * Deterministic task fingerprint for `runAgentWithExplicitSystem` sync retry receipt isolation.
 * Ensures two distinct tasks sharing the same `(parentSessionId, role)` never collide on retry keys.
 */
export function buildExplicitChildRetryKeySalt(input: {
  role: string;
  vars: Record<string, string>;
  allowedTools?: readonly string[];
  modelOverride?: string;
  sceneTag?: string;
  discussionMemberId?: string;
  discussionPlanId?: string;
  researchRequestId?: string;
}): string {
  const sortedVars = Object.keys(input.vars)
    .sort()
    .map((key) => [key, input.vars[key]]);
  return createHash('sha256')
    .update(
      JSON.stringify({
        role: input.role,
        vars: sortedVars,
        allowedTools: input.allowedTools ?? null,
        modelOverride: input.modelOverride ?? null,
        sceneTag: input.sceneTag ?? null,
        discussionMemberId: input.discussionMemberId ?? null,
        discussionPlanId: input.discussionPlanId ?? null,
        researchRequestId: input.researchRequestId ?? null,
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 32);
}

export interface CollectedReadonlyToolEvidence {
  toolId: string;
  round: number;
  summary: string;
}

export function isAdjudicatorRole(role: string): boolean {
  const normalized = role.trim();
  return normalized === 'adjudicator-agent' || normalized === 'adjudicator';
}

/** Determines whether a child subagent system prompt includes the `## Available Skills` section. */
export function shouldIncludeSkillsForChild(input: {
  readonly isZeroOrOneshot: boolean;
  readonly effectiveAllowedToolIds?: readonly string[];
  readonly policyVisibleToolIds: readonly string[];
  readonly hasRegisteredCandidates: boolean;
}): boolean {
  if (input.isZeroOrOneshot) return false;
  if (input.effectiveAllowedToolIds !== undefined) {
    if (!input.effectiveAllowedToolIds.includes('skill')) return false;
    return input.hasRegisteredCandidates ? input.policyVisibleToolIds.includes('skill') : true;
  }
  return input.hasRegisteredCandidates ? input.policyVisibleToolIds.includes('skill') : true;
}

export function isReadonlyRoundLimitFailure(
  terminal: ExplicitChildTerminal | undefined,
  error: unknown,
): boolean {
  if (terminal?.reason === 'max-rounds') return true;
  const errMsg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const combined = `${terminal?.error ?? ''} ${errMsg}`;
  return (
    combined.includes('cli-native-visible-round-limit-exceeded') ||
    combined.includes('turn-round-budget-exceeded')
  );
}

export function isNonRecoverableControlError(error: unknown, abort: AbortSignal): boolean {
  if (abort.aborted) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return true;
  const msg = error.message;
  return (
    msg === 'aborted' ||
    msg === 'unanswered: aborted' ||
    msg.includes('native-enhanced-dialogue-goal-pending') ||
    /(?:run-budget-|native-model-budget-)/.test(msg) ||
    /(?:turn-parent-cancelled|turn-parent-cancel-generation-mismatch|turn-original-cancel-generation-mismatch|native-session-parent-cancel-generation-mismatch|native-original-request-cancelled|native-budget-original-cancelled)/.test(
      msg,
    )
  );
}

export function buildReadonlyEvidenceFallback(
  role: string,
  records: readonly CollectedReadonlyToolEvidence[],
  maxRounds: number,
): string {
  const items = records
    .slice(0, 48)
    .map((rec, idx) => `${idx + 1}. [${rec.toolId} · 第 ${rec.round} 轮] ${rec.summary}`);
  return [
    `## 只读子代理实证汇总兜底（${role}）`,
    `该子任务在完成最终文字归纳前触达轮次上限（${maxRounds} 轮），但已取得 ${records.length} 条真实工具返回。以下内容严格摘自本轮已落袋的真实工具实证，未编造任何未查证事实，供主流程直接采信：`,
    '',
    '### 已取得的真实工具实证',
    ...items,
    '',
    '### 限制说明',
    '因在最后汇总前触达轮次上限，以上为原始实证摘录；如仍有未覆盖的具体缺口可针对该缺口定向补查。',
  ].join('\n');
}

function shouldSkipPlainTextConvergenceSuffix(toolId: string): boolean {
  return Boolean(researchToolPolicy(toolId));
}

export function isReadonlyConvergenceEligible(args: {
  role: string;
  operationRole?: string;
  isChainConsultationChild: boolean;
  hasDiscussionClaim: boolean;
  candidateTools: readonly ToolDefinition[];
  hasCustomResearchTools: boolean;
}): boolean {
  if (args.hasCustomResearchTools) return false;
  if (args.candidateTools.length === 0) return false;
  if (isZeroToolIsolatedRole(args.role) || isStrictOneshotRole(args.role)) return false;
  if (
    args.hasDiscussionClaim ||
    args.isChainConsultationChild ||
    args.role === COUNCIL_MEMBER_ROLE ||
    args.role === CHAIN_COUNCIL_MEMBER_ROLE ||
    args.role === CHAIN_RESEARCHER_ROLE ||
    args.operationRole === CHAIN_COUNCIL_MEMBER_ROLE ||
    args.operationRole === CHAIN_RESEARCHER_ROLE ||
    args.role === RESEARCHER_ROLE
  ) {
    return true;
  }
  return args.candidateTools.every((tool) => classifyTool(tool.id) === 'read');
}

export function createReadonlyConvergenceGuard(args: {
  role: string;
  maxRounds: number;
  tools: readonly ToolDefinition[];
}) {
  const observedRounds = new Set<string>();
  const evidence: CollectedReadonlyToolEvidence[] = [];
  let fallbackRoundSeq = 0;

  const isFinalRoundDisabled = (): boolean =>
    args.maxRounds >= 2 && observedRounds.size >= args.maxRounds - 1;

  const wrappedTools: ToolDefinition[] = args.tools.map((tool) => ({
    ...tool,
    async execute(params: unknown, toolCtx: ToolContext): Promise<ToolResult> {
      const roundKey =
        toolCtx.nativeTurnReference?.toolOccurrence?.sourceMessageId ??
        `call:${++fallbackRoundSeq}`;
      const isNewRound = !observedRounds.has(roundKey);
      if (isNewRound && isFinalRoundDisabled()) {
        return {
          title: tool.id,
          output: `[最终轮次已禁工具：已达只读子代理最大工具轮次（${observedRounds.size}/${args.maxRounds}），本轮不再执行工具调用。请立即严格基于前序工具已返回的真实证据输出最终结论，严禁继续调用工具或编造未查证事实！]`,
          metadata: {
            ok: false,
            reason: 'readonly-final-round-tools-disabled',
            readonlyFinalRoundGuidance: true,
            observedRounds: observedRounds.size,
            maxRounds: args.maxRounds,
          },
        };
      }

      const result = await tool.execute(params, toolCtx);
      observedRounds.add(roundKey);

      const meta = result.metadata ?? {};
      const isSubstantiveSuccess =
        !result.output.startsWith('Error:') &&
        meta.ok !== false &&
        !meta.error &&
        result.output.trim().length > 0;
      if (isSubstantiveSuccess && evidence.length < 60) {
        const compact = result.output.replace(/\s+/g, ' ').trim().slice(0, 2000);
        if (compact) {
          evidence.push({
            toolId: tool.id,
            round: observedRounds.size,
            summary: compact,
          });
        }
      }

      if (args.maxRounds < 2 || shouldSkipPlainTextConvergenceSuffix(tool.id)) {
        return result;
      }
      if (observedRounds.size >= args.maxRounds - 1) {
        return {
          ...result,
          output: `${result.output}\n\n[温和收尾提醒：本只读子任务已接近防死循环安全上限（${observedRounds.size}/${args.maxRounds} 轮），请基于已取得的完整真实工具证据整理并输出最终结论。]`,
        };
      }
      return result;
    },
  }));

  return {
    wrappedTools,
    getEvidence: (): readonly CollectedReadonlyToolEvidence[] => evidence,
    getObservedRounds: (): number => observedRounds.size,
    isFinalRoundDisabled,
  };
}

export async function syncChildSharedStoryContext(
  childSession: SessionState,
  role: string,
): Promise<void> {
  if (!childSession.projectPath) return;
  if (isZeroToolIsolatedRole(role) || isStrictOneshotRole(role)) return;
  if (!existsSync(path.join(childSession.projectPath, 'project.yaml'))) return;
  try {
    const capped = await hydrateCappedChildSharedStoryContext({
      compile: async () => {
        const shared = await compileSharedStoryContext({
          projectPath: childSession.projectPath!,
          sessionId: childSession.id,
        });
        return {
          pinnedItems: shared.pinnedItems,
          formattedL1: shared.formattedL1,
          watermark: formatRadarWatermark(shared.watermark),
        };
      },
    });
    if (capped.items.length > 0) childSession.pinnedContext = capped.items;
  } catch {
    // Best-effort shared context hydration; never block subagent execution
  }
}
