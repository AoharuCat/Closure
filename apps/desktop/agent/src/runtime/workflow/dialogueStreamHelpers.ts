import { ATLAS_READ_TOOL_IDS } from '../../tool/atlas-tools';
import { RESEARCHER_ALLOWED_TOOLS, RESEARCHER_ROLE } from '../../tool/dispatch-researcher';
import { SEARCH_BOOST_ROLES, SEARCH_BOOST_TOOLS } from '../../tool/searchBoostParallel';
import { M2_CORE_READONLY_TOOL_IDS } from '../../agent/agentDefinitions';
import { registry } from '../../tool/registry';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type PiNativeToolSpec,
  type PiNativeTurnTiming,
  type PiNativeUsage,
} from '@closure/shared-contracts';
import {
  ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS,
  METHODOLOGY_AUTO_PINNED_TOOL_IDS,
} from '../activeSkillState';
import {
  filterToolsForPolicy,
  isChainConsultationTool,
  type SessionPermissionMode,
} from '../toolPolicy';
import {
  buildGatewayProgressiveToolSurface,
  resolveGatewayProgressiveTools,
} from '../../gateway/dispatch';
import type { SessionMessage, SessionState, ToolDefinition } from '../../types';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function resolveDialogueProgressiveTools(input: {
  sessionId: string;
  tools: readonly ToolDefinition[];
  explicitAgentAllowedTools?: readonly string[];
  activeSkillAllowedTools?: readonly string[];
  activeSkillKind?: string;
  underlyingMethodologyKind?: string;
  activeSkillActive?: boolean;
}): {
  tools: ToolDefinition[];
  residentBytes: number;
  deferredCount: number;
  progressiveActive: boolean;
} {
  if (
    (input.explicitAgentAllowedTools && input.explicitAgentAllowedTools.length > 0) ||
    !input.tools.some((tool) => tool.id === 'discover_tools')
  ) {
    return {
      tools: [...input.tools],
      residentBytes: 0,
      deferredCount: 0,
      progressiveActive: false,
    };
  }
  const hasMethodologyLayer =
    input.activeSkillKind === 'methodology' || input.underlyingMethodologyKind === 'methodology';
  const autoPinned = hasMethodologyLayer
    ? METHODOLOGY_AUTO_PINNED_TOOL_IDS
    : ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS;
  const pinnedToolIds =
    input.activeSkillActive || input.activeSkillAllowedTools !== undefined || hasMethodologyLayer
      ? Array.from(new Set([...(input.activeSkillAllowedTools ?? []), ...autoPinned]))
      : undefined;
  const tools = resolveGatewayProgressiveTools(input.sessionId, {
    tools: input.tools,
    ...(pinnedToolIds?.length ? { pinnedToolIds } : {}),
  });
  const surface = buildGatewayProgressiveToolSurface(input.sessionId, { tools: input.tools });
  return {
    tools,
    residentBytes: surface.residentBytes,
    deferredCount: surface.deferredCount,
    progressiveActive: true,
  };
}

export interface TurnTelemetryStep {
  readonly usage?: PiNativeUsage;
  readonly timing?: PiNativeTurnTiming;
}

export function accumulateTurnTelemetry(steps: readonly TurnTelemetryStep[]): {
  readonly usage?: PiNativeUsage;
  readonly timing?: PiNativeTurnTiming;
} {
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let totalTokens: number | undefined;
  let thinkingTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let ttftMs: number | undefined;
  let durationMs: number | undefined;
  let streamDurationMs: number | undefined;

  const addFinite = (acc: number | undefined, value: number | undefined): number | undefined => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return acc;
    return (acc ?? 0) + value;
  };

  for (const step of steps) {
    if (step.usage) {
      promptTokens = addFinite(promptTokens, step.usage.promptTokens);
      completionTokens = addFinite(completionTokens, step.usage.completionTokens);
      totalTokens = addFinite(totalTokens, step.usage.totalTokens);
      thinkingTokens = addFinite(thinkingTokens, step.usage.thinkingTokens);
      cacheReadTokens = addFinite(cacheReadTokens, step.usage.cacheReadTokens);
      cacheWriteTokens = addFinite(cacheWriteTokens, step.usage.cacheWriteTokens);
    }
    if (step.timing) {
      if (
        ttftMs === undefined &&
        typeof step.timing.ttftMs === 'number' &&
        Number.isFinite(step.timing.ttftMs) &&
        step.timing.ttftMs >= 0
      ) {
        ttftMs = step.timing.ttftMs;
      }
      durationMs = addFinite(durationMs, step.timing.durationMs);
      streamDurationMs = addFinite(streamDurationMs, step.timing.streamDurationMs);
    }
  }

  const hasUsage =
    promptTokens !== undefined ||
    completionTokens !== undefined ||
    totalTokens !== undefined ||
    thinkingTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined;
  const hasTiming =
    ttftMs !== undefined || durationMs !== undefined || streamDurationMs !== undefined;

  return {
    ...(hasUsage
      ? {
          usage: {
            ...(promptTokens !== undefined ? { promptTokens } : {}),
            ...(completionTokens !== undefined ? { completionTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          },
        }
      : {}),
    ...(hasTiming
      ? {
          timing: {
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(streamDurationMs !== undefined ? { streamDurationMs } : {}),
          },
        }
      : {}),
  };
}

export function shouldCaptureAuthorOperationForMessageKind(
  messageKind: SessionMessage['kind'] | undefined,
): boolean {
  return (
    messageKind === undefined ||
    messageKind === 'bg_completed_event' ||
    messageKind === 'chain_completed_event'
  );
}

export function buildDialogueOperationCapture(args: {
  ctx: WorkflowRuntimeContext;
  session: SessionState;
  intakeMode: SessionPermissionMode;
  messageKind: SessionMessage['kind'] | undefined;
  hasRunPlan: boolean;
}) {
  const { ctx, session, intakeMode, messageKind, hasRunPlan } = args;
  if (!hasRunPlan || !shouldCaptureAuthorOperationForMessageKind(messageKind)) return undefined;
  const { nativeDialogue, projectToolSpecForNative, runtime } = ctx;
  const allExecutionPolicyTools = filterToolsForPolicy({
    tools: registry.all(),
    sessionMode: 'execution',
    creationMode: session.creationMode,
  });
  const initialTools = filterToolsForPolicy({
    tools: registry.all(),
    sessionMode: 'execution',
    creationMode: session.creationMode,
    sessionRole: 'primary',
  });
  const roleToolCandidates = runtime.captureChapterRoleToolCandidates('execution');
  const mainToolIds = new Set(allExecutionPolicyTools.map((tool) => tool.id));
  const researchSearcherTools = allExecutionPolicyTools
    .filter((tool) => (SEARCH_BOOST_TOOLS as readonly string[]).includes(tool.id))
    .map(projectToolSpecForNative);
  const researchReportTools: readonly PiNativeToolSpec[] = [
    ...new Map(researchSearcherTools.map((spec) => [spec.id, spec])).values(),
  ];
  return nativeDialogue?.captureNativeAuthorOperation?.({
    projectPath: session.projectPath,
    permissionMode: intakeMode,
    tools: initialTools.map(projectToolSpecForNative),
    roleToolCandidates: {
      ...Object.fromEntries(
        Object.entries(roleToolCandidates).map(([role, candidates]) => [
          role,
          role === 'director'
            ? candidates
            : candidates.filter(
                (tool) =>
                  mainToolIds.has(tool.id) ||
                  (role === 'chain-mutation' &&
                    ['accept_chapter_candidate', 'record_arc_audit'].includes(tool.id)),
              ),
        ]),
      ),
      'skill-instruction': initialTools
        .filter((tool) => !isChainConsultationTool(tool.id))
        .map(projectToolSpecForNative),
      [RESEARCHER_ROLE]: allExecutionPolicyTools
        .filter((tool) => RESEARCHER_ALLOWED_TOOLS.includes(tool.id))
        .map(projectToolSpecForNative),
      [SEARCH_BOOST_ROLES.searcher]: researchSearcherTools,
      [SEARCH_BOOST_ROLES.summarizer]: [],
      'research-report': researchReportTools,
      'atlas-authoring': allExecutionPolicyTools
        .filter((tool) =>
          ['atlas_operation', ...ATLAS_READ_TOOL_IDS, ...M2_CORE_READONLY_TOOL_IDS].includes(
            tool.id,
          ),
        )
        .map(projectToolSpecForNative),
      'atlas-design': allExecutionPolicyTools
        .filter((tool) =>
          ['atlas_edit', ...ATLAS_READ_TOOL_IDS, ...M2_CORE_READONLY_TOOL_IDS].includes(tool.id),
        )
        .map(projectToolSpecForNative),
      'atlas-sync-review-agent': allExecutionPolicyTools
        .filter((tool) =>
          (
            [
              ...UNIFIED_RETRIEVAL_TOOL_IDS,
              ...ATLAS_READ_TOOL_IDS,
              ...M2_CORE_READONLY_TOOL_IDS,
            ] as readonly string[]
          ).includes(tool.id),
        )
        .map(projectToolSpecForNative),
    },
  });
}
