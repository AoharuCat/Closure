import {
  extractProjectPostWriteDepth,
  type ChapterBrief,
  type PostWriteDepthAxis,
} from '@closure/shared-contracts';
import { CHAIN_RUN_ACTIVE_ERROR_PREFIX, deriveCheckpointPolicy } from '../contracts/run';
import { logger } from '../logger';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ToolContext } from '../types';
import {
  resolveChapterChainPostWriteMode,
  type ChapterChainPostWriteMode,
} from '../nodes/chapter-chain';
import {
  TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY,
  TAVERN_SOVEREIGNTY_ARTIFACT_KEY,
  resolveEffectiveRelaxedAuditDimensions,
  type TavernSovereigntyRuntimeOptions,
} from '../runtime/tavernSovereignty';

export const WRITE_CHAPTER_POST_WRITE_MODE_DESCRIPTION =
  "可选：写后提取档位（默认 full_5axis 完整5轴）。仅当项目偏好 creative_preferences.post_write_depth === 'adaptive' 且本章为纯日常过渡/低状态变动短章时，才可显式传 'compact_budgeted'（<=2 LLM，15 项落盘目标与完整链 100% 一致）；项目偏好为 'full' 时一律硬锁定为 'full_5axis'，即使传入也不会降级。";

export function applySessionPostWriteModeArtifact(
  initialArtifacts: Record<string, unknown>,
  inputPostWriteMode: ChapterChainPostWriteMode | undefined,
  creativePreferences: unknown,
): void {
  const projectPostWriteDepth = extractProjectPostWriteDepth(creativePreferences);
  if (inputPostWriteMode !== undefined || projectPostWriteDepth === 'full') {
    initialArtifacts['post_write_mode'] = resolveChapterChainPostWriteMode({
      ...(inputPostWriteMode ? { postWriteMode: inputPostWriteMode } : {}),
      ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
    });
  }
}

export function applySessionTavernSovereigntyArtifacts(
  initialArtifacts: Record<string, unknown>,
  tavernSovereignty: TavernSovereigntyRuntimeOptions | null | undefined,
): void {
  if (
    !tavernSovereignty?.enabled ||
    initialArtifacts[TAVERN_SOVEREIGNTY_ARTIFACT_KEY] !== undefined
  )
    return;
  initialArtifacts[TAVERN_SOVEREIGNTY_ARTIFACT_KEY] = tavernSovereignty;
  const relaxedAuditDimensions = resolveEffectiveRelaxedAuditDimensions(tavernSovereignty);
  if (
    relaxedAuditDimensions.length > 0 &&
    initialArtifacts[TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY] === undefined
  ) {
    initialArtifacts[TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY] = relaxedAuditDimensions;
  }
}

export function buildChapterChainPostWriteOptions(
  inputPostWriteMode: ChapterChainPostWriteMode | undefined,
  creativePreferences: unknown,
): {
  postWriteMode?: ChapterChainPostWriteMode;
  projectPostWriteDepth?: PostWriteDepthAxis;
} {
  const projectPostWriteDepth = extractProjectPostWriteDepth(creativePreferences);
  return {
    ...(inputPostWriteMode ? { postWriteMode: inputPostWriteMode } : {}),
    ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
  };
}

export function parseChainRunActiveHolder(errors: string[] | undefined): string | undefined {
  const busy = (errors ?? []).find((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX));
  if (!busy) return undefined;
  const match = /^chain_run_active\|heldBy=(.+)$/.exec(busy);
  return match ? match[1] : undefined;
}

export function briefFromChapterBriefInput(
  snapshot: { artifacts?: Record<string, unknown> } | undefined,
): ChapterBrief | undefined {
  const input = snapshot?.artifacts?.['chapter_brief_input'];
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  if ('brief' in obj && obj.brief && typeof obj.brief === 'object')
    return obj.brief as ChapterBrief;
  return obj as ChapterBrief;
}

export const LEGACY_PAUSE_STAGES_BY_NODE: Partial<Record<string, 'draft' | 'verdict'>> = {
  'draft-writer-agent': 'draft',
  'route-agent': 'verdict',
};

function liveCheckpointStages(): Set<string> {
  return new Set<string>([
    ...deriveCheckpointPolicy('auto').pauseStages,
    ...deriveCheckpointPolicy('suggest').pauseStages,
    ...deriveCheckpointPolicy('readonly').pauseStages,
  ]);
}

export function isDiscardedLegacyPause(
  snapshot:
    | {
        status?: string;
        currentNodeId?: string | null;
        escalatePause?: true;
        artifacts?: Record<string, unknown>;
      }
    | undefined,
): boolean {
  if (!snapshot || snapshot.status !== 'paused') return false;
  if (snapshot.escalatePause === true) return false;
  const nodeId = typeof snapshot.currentNodeId === 'string' ? snapshot.currentNodeId : null;
  if (!nodeId) return false;
  const stage = LEGACY_PAUSE_STAGES_BY_NODE[nodeId];
  if (stage === undefined) return false;
  if (nodeId === 'draft-writer-agent') {
    const suspended = (
      snapshot.artifacts?.['research_brief'] as { suspended?: unknown } | undefined
    )?.suspended;
    return suspended === undefined && !liveCheckpointStages().has('draft');
  }
  return (
    Object.prototype.hasOwnProperty.call(snapshot.artifacts ?? {}, 'chapter_accept') &&
    !liveCheckpointStages().has('verdict')
  );
}

/**
 * Supersedes a `brief-reviewer` escalate pause once the author answered the authoritative
 * `ask_author` planning gate with a Leader handover choice, clearing both native SQLite
 * and in-memory pause snapshots so `<EscalateAdjudicationCard>` never double-pops.
 */
export async function supersedePlanEscalatePauseForLeaderHandover(
  ctx: ToolContext,
  runId?: string,
): Promise<void> {
  try {
    await ctx.skillExecutor?.cancelChapterOperation?.(ctx.sessionId, ctx.projectPath, runId);
  } catch (err) {
    logger.warn(
      { sessionId: ctx.sessionId, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: cancelChapterOperation during plan escalate handover failed; continuing clearChainSnapshot',
    );
  }
  ctx.skillExecutor?.clearChainSnapshot?.(ctx.sessionId);
  ctx.emitChainEvent?.({
    type: 'chain-node-done',
    data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'aborted' },
  });
}
