import type { ResearchSuspension } from '@closure/shared-contracts';
import type { RunSnapshotSummary } from '../../contracts/run';
import { logger } from '../../logger';
import type { SessionPermissionMode } from '../../runtime/toolPolicy';
import type { ToolContext, ToolResult } from '../../types';
import { findActiveBatchRun, upsertBatchRun } from '../batch-state';
import { isAuthorizedDirectWriteMode } from './paramsAndProjectInput';
import { sanitizeAuthorFacingPauseText } from './workflowAuthorTextSanitizer';

export const STORY_SYNC_REVIEW_CAP = 8;

export function formatStorySyncChapterLabel(label: string): string {
  if (/^\d+$/.test(label)) return `第 ${label} 章`;
  if (label.length > 0) return `章节 ${label}`;
  return '本章';
}

export interface StorySyncOutcome {
  patches: NonNullable<RunSnapshotSummary['storySync']>['patches'];
  stage: {
    state: 'draft' | 'confirmed' | 'failed-no-effect' | 'unknown';
    runId: string;
    stage: 'story-sync';
    reason?: string;
    result?: ToolResult;
  };
  lines: string[];
}

export async function applyStorySyncFeedback(args: {
  summary: RunSnapshotSummary;
  ctx: ToolContext;
  permissionMode: SessionPermissionMode;
  chapterId: string | undefined;
  isPaused: boolean;
}): Promise<StorySyncOutcome | null> {
  const { summary, ctx, permissionMode, isPaused } = args;
  const payload = summary.storySync;
  const mdCount = payload?.settingMdPatches?.length ?? 0;
  if (!payload || (!payload.patches.length && !mdCount && !payload.failedSettingMdPatches?.length))
    return null;
  const patches = structuredClone(payload.patches);
  const draft = (reason: string): StorySyncOutcome => ({
    patches,
    stage: { state: 'draft', runId: payload.runId, stage: 'story-sync', reason },
    lines: [
      '',
      `正文反哺的 ${patches.length + mdCount} 条完整提取已保留在原生草稿（run=${payload.runId}）；本次未派发该阶段：${reason}。不会自动重跑整章。`,
    ],
  });
  const origin = ctx.manualChapter?.author ?? ctx.nativeTurnReference;
  if (isPaused || summary.routeDecision?.decision !== 'accept_as_truth')
    return draft('内容决断尚未完成');
  if (!isAuthorizedDirectWriteMode(permissionMode))
    return draft('需要覆盖实际字段与 story_sync_apply 的当前作者任务范围');
  if (patches.length > STORY_SYNC_REVIEW_CAP)
    return draft(`超过单次 ${STORY_SYNC_REVIEW_CAP} 条的既有落盘上限，全部提取继续保留`);
  if (!origin || !ctx.skillExecutor?.applyChapterStorySync)
    return draft('准确原生章节来源或阶段端口不可用');
  try {
    const result = await ctx.skillExecutor.applyChapterStorySync(
      ctx.sessionId,
      payload,
      origin,
      ctx.abort,
    );
    if (result.metadata?.effectStatus === 'not-dispatched')
      return {
        ...draft(result.output),
        stage: {
          state: 'draft',
          runId: payload.runId,
          stage: 'story-sync',
          reason: result.output,
          result,
        },
      };
    const disposition = result.metadata?.nativeLeafDisposition as { status?: string } | undefined;
    const state =
      disposition?.status === 'confirmed' &&
      result.metadata?.ok !== false &&
      result.metadata?.applied === true
        ? 'confirmed'
        : disposition?.status === 'failed-no-effect'
          ? 'failed-no-effect'
          : 'unknown';
    return {
      patches,
      stage: { state, runId: payload.runId, stage: 'story-sync', result },
      lines: [
        '',
        state === 'confirmed'
          ? `正文反哺阶段已由本次原生效果回执确认（run=${payload.runId}）：${result.output}`
          : `正文反哺阶段结果${state === 'unknown' ? '尚未确认，可能已有部分效果' : '已记录为未执行效果'}（run=${payload.runId}）。完整输出与原生事实已保留：${result.output}。先核对原任务，不自动重复派发或重跑整章。`,
      ],
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      patches,
      stage: { state: 'unknown', runId: payload.runId, stage: 'story-sync', reason },
      lines: [
        '',
        `正文反哺阶段未取得完整完成回执（run=${payload.runId}，stage=story-sync）：${reason}。可能已有部分效果；完整提取与原生检查点仍保留。先核对原任务，不自动重复派发或重跑整章。`,
      ],
    };
  }
}

export const NEEDS_VERIFICATION_DISPLAY_CAP = 5;
const NEEDS_VERIFICATION_QUOTE_MAX_CHARS = 60;

export function truncateQuoteForDisplay(quote: string): string {
  if (quote.length <= NEEDS_VERIFICATION_QUOTE_MAX_CHARS) return quote;
  return `${quote.slice(0, NEEDS_VERIFICATION_QUOTE_MAX_CHARS)}……`;
}

export function formatResearchSuspensionDetail(suspension: ResearchSuspension): string[] {
  const clean = (value: string): string => sanitizeAuthorFacingPauseText(value);
  const lines: string[] = [];
  if (suspension.kind === 'verify_exhausted') {
    lines.push(
      `本章出发核查 ${suspension.rounds} 轮仍未通过（核查缺漏未清）——写手在动笔前的调查简报始终有缺漏未清空，本章挂起：`,
    );
    for (const g of suspension.gaps ?? []) {
      lines.push(`  · 缺漏：${clean(g.desc)}（补查线索：${clean(g.source_hint)}）`);
    }
    if ((suspension.gaps ?? []).length === 0) {
      lines.push('  ·（挂起载荷未附缺漏清单——防御性兜底形态，正常路径不应出现）');
    }
  } else {
    lines.push(
      '本章动笔前自查发现任务卡与资料矛盾 / 写前偏离（写前核查冲突）——结构性问题不带病开写，本章挂起，须作者决断：',
    );
    for (const i of suspension.evidence?.contradictions ?? []) {
      lines.push(`  · 矛盾：${clean(i.desc)}`);
    }
    for (const d of suspension.evidence?.deviations ?? []) {
      lines.push(
        `  · 偏离：${clean(d.scene_ref)}——计划 ${clean(d.plan_says)} / 写手拟 ${clean(d.brief_says)}（${clean(d.reason)}）`,
      );
    }
    if (
      (suspension.evidence?.contradictions ?? []).length === 0 &&
      (suspension.evidence?.deviations ?? []).length === 0
    ) {
      lines.push('  ·（证据清单为空——核查器升级判定，见日志）');
    }
  }
  return lines;
}

export async function markSuspendedChapterInBatch(
  ctx: ToolContext,
  chapterId: string | undefined,
  suspension: ResearchSuspension,
): Promise<string[]> {
  if (!chapterId) return [];
  const active = findActiveBatchRun(ctx.projectPath, ctx.sessionId);
  if (!active) return [];
  const scenes = Object.entries(active.chapterMap)
    .filter(([, ch]) => ch === chapterId)
    .map(([sceneId]) => sceneId);
  if (scenes.length === 0) return [];
  const existing = new Set(active.suspendedSceneIds ?? []);
  if (scenes.every((s) => existing.has(s))) return [];
  try {
    upsertBatchRun(ctx.projectPath, {
      ...active,
      suspendedSceneIds: [...existing, ...scenes.filter((s) => !existing.has(s))],
      updatedAt: Date.now(),
    });
  } catch (err) {
    logger.warn(
      { chapterId, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: batch suspension mark failed → graceful skip（batch_status 对账仍可见挂起章未推进）',
    );
    return [];
  }
  return [
    `批量标记：本章 ${scenes.length} 场已标挂起（${suspension.kind === 'research_contradiction' ? '矛盾/偏离' : '核查未过'}）——批量继续其他章，作者决断后重写本章。`,
  ];
}

interface SuspensionStreakEntry {
  count: number;
  lastAt: number;
}

const SUSPENSION_STREAK_DECAY_MS = 24 * 60 * 60 * 1000;
const suspensionStreaks = new Map<string, SuspensionStreakEntry>();

export function __resetSuspensionStreaks(): void {
  suspensionStreaks.clear();
}

export function __seedSuspensionStreak(
  sessionId: string,
  episodeId: string,
  count: number,
  lastAtAgeMs = 0,
): void {
  suspensionStreaks.set(`${sessionId}:${episodeId}`, { count, lastAt: Date.now() - lastAtAgeMs });
}

export function peekSuspensionStreak(sessionId: string, episodeId: string): number {
  return readSuspensionStreak(sessionId, episodeId);
}

export function readSuspensionStreak(
  sessionId: string,
  episodeId: string,
  now = Date.now(),
): number {
  const key = `${sessionId}:${episodeId}`;
  const entry = suspensionStreaks.get(key);
  if (!entry) return 0;
  if (now - entry.lastAt > SUSPENSION_STREAK_DECAY_MS) {
    suspensionStreaks.delete(key);
    return 0;
  }
  return entry.count;
}

export function clearSuspensionStreak(sessionId: string, episodeId: string): void {
  suspensionStreaks.delete(`${sessionId}:${episodeId}`);
}
