import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  isReadOnlyAgentCapability,
  resolveAgentCapabilityMode,
  type BatchRunState,
} from '@closure/shared-contracts';
import { getSession, getSessionCapabilityMode, sessionExistsOnDisk } from '../agent/session';
import { logger } from '../logger';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import type { ToolContext } from '../types';
import { findActiveBatchRunForProject, rebindActiveBatchSession } from './batch-state';

export interface LandableBatchChapter {
  id: string;
  sections?: Array<{ content_file?: string }>;
}

export interface BatchWorldRadarSummaryLike {
  worldStateEnabled: boolean;
  chapterSummaryCount: number;
  staleSummaryEpisodeIds: string[];
  missingDraftedEpisodeIds: string[];
  derivedPatchCount: number;
  activeAmendmentCount: number;
  recentAmendments: Array<{
    subjectId: string;
    path: string;
    op: string;
    value: unknown;
    storyTime?: number;
  }>;
  customTableCount: number;
  customTablesSummaryLines: string[];
}

export function chapterProseLanded(
  projectPath: string,
  chapters: readonly LandableBatchChapter[],
  chapterId: string,
): boolean {
  const chapter = chapters.find((ch) => ch.id === chapterId);
  if (!chapter?.sections?.length) return false;
  const resolvedProject = path.resolve(projectPath);
  for (const section of chapter.sections) {
    const contentFile =
      typeof section?.content_file === 'string' ? section.content_file : undefined;
    if (!contentFile || contentFile.length === 0) continue;
    const resolvedContent = path.resolve(resolvedProject, contentFile);
    const withinProject =
      resolvedContent === resolvedProject || resolvedContent.startsWith(resolvedProject + path.sep);
    if (!withinProject) {
      logger.warn(
        { projectPath, contentFile, chapterId },
        'batch tools: content_file escapes project dir → treat this section as not landed',
      );
      continue;
    }
    if (existsSync(resolvedContent)) return true;
  }
  return false;
}

export function ownedOrOrphanBatch(run: { sessionId?: string }, ctx: ToolContext): boolean {
  if (run.sessionId === undefined || run.sessionId === ctx.sessionId) return true;
  return !sessionExistsOnDisk(ctx.projectPath, run.sessionId);
}

export function liveGearSuffix(ctx: ToolContext, batchGear: string): string {
  const live = getSession(ctx.sessionId)?.participationGear;
  return live !== undefined && live !== batchGear ? `，会话当前档位=${live}（已切档）` : '';
}

export function formatBatchWorldRadarLines(radar: BatchWorldRadarSummaryLike): string[] {
  if (!radar.worldStateEnabled) return [];
  const out: string[] = [];
  out.push(
    `世界状态与章节摘要雷达：已物化摘要=${radar.chapterSummaryCount} 章` +
      `${radar.staleSummaryEpisodeIds.length > 0 ? `（陈旧待刷: ${radar.staleSummaryEpisodeIds.join(', ')}）` : ''}` +
      `${radar.missingDraftedEpisodeIds.length > 0 ? `（已落稿缺摘要: ${radar.missingDraftedEpisodeIds.join(', ')}）` : ''}；` +
      `派生切片补丁=${radar.derivedPatchCount} 条，作者修正覆盖=${radar.activeAmendmentCount} 条。`,
  );
  for (const am of radar.recentAmendments.slice(0, 4)) {
    out.push(`  · [世界修正] ${am.subjectId}${am.path} (${am.op}) = ${JSON.stringify(am.value)}`);
  }
  if (radar.customTableCount > 0) {
    out.push(
      `自定义系统表雷达（共 ${radar.customTableCount} 张，严守非突破章 Compact HUD 纪律）：`,
    );
    for (const line of radar.customTablesSummaryLines) {
      out.push(`  · ${line}`);
    }
  }
  return out;
}

export function canPersistBatchInSession(projectPath: string, sessionId: string): boolean {
  if (isShowcaseSandboxPath(projectPath)) return false;
  const session = getSession(sessionId);
  if (!session || session.sessionRole === 'child') return false;
  const permissionMode = session.permissionMode;
  const behaviorMode = session.behaviorMode ?? 'normal';
  if (behaviorMode === 'discuss') return false;
  if (permissionMode !== 'execution' && permissionMode !== 'auto') return false;
  const capabilityMode =
    getSessionCapabilityMode(sessionId) ??
    resolveAgentCapabilityMode({
      permissionMode,
      behaviorMode,
      hasActiveExecutionGrant: true,
    });
  return !isReadOnlyAgentCapability(capabilityMode);
}

export function isChildBatchCaller(sessionId: string): boolean {
  return getSession(sessionId)?.sessionRole === 'child';
}

export type ForeignBatchStatusResolution =
  | { kind: 'none' }
  | { kind: 'readonly'; batch: BatchRunState; ownerSessionId?: string }
  | { kind: 'took-over'; batch: BatchRunState; previousSessionId?: string }
  | { kind: 'refused'; output: string; metadata: Record<string, unknown> };

export function resolveForeignBatchForStatus(input: {
  projectPath: string;
  sessionId: string;
  takeover?: boolean;
  canPersist: boolean;
}): ForeignBatchStatusResolution {
  if (isChildBatchCaller(input.sessionId)) {
    return {
      kind: 'refused',
      output: '子代理会话不允许跨会话查看或接管主会话批量任务。',
      metadata: { ok: false, reason: 'child-session-forbidden' },
    };
  }
  const foreignRun = findActiveBatchRunForProject(input.projectPath);
  if (!foreignRun) return { kind: 'none' };
  const ownerSessionId = foreignRun.sessionId;
  if (input.takeover !== true) {
    return { kind: 'readonly', batch: foreignRun, ownerSessionId };
  }
  if (!input.canPersist) {
    return {
      kind: 'refused',
      output: `当前会话未具备执行写入权限（仅 execution/auto 主会话允许接管），禁止接管其他会话的活跃批量（batchId=${foreignRun.batchId}）。`,
      metadata: {
        ok: false,
        reason: 'takeover-permission-denied',
        ownedByOtherSession: true,
        ownerSessionId,
        batchId: foreignRun.batchId,
      },
    };
  }
  const rebound = rebindActiveBatchSession(input.projectPath, input.sessionId);
  if (!rebound.ok) {
    return {
      kind: 'refused',
      output: '接管活跃批量失败（batches.json 不可读或已无活跃批量）。',
      metadata: { ok: false, reason: rebound.reason },
    };
  }
  return {
    kind: 'took-over',
    batch: rebound.batch,
    previousSessionId: rebound.previousSessionId,
  };
}

export type ForeignBatchEndResolution =
  | { kind: 'none' }
  | { kind: 'took-over'; batch: BatchRunState; previousSessionId?: string }
  | { kind: 'refused'; reason: string; output: string; metadata?: Record<string, unknown> };

export function resolveForeignBatchForEnd(input: {
  projectPath: string;
  sessionId: string;
  outcome: 'done' | 'aborted';
  takeover?: boolean;
}): ForeignBatchEndResolution {
  if (isChildBatchCaller(input.sessionId)) {
    return {
      kind: 'refused',
      reason: 'child-session-forbidden',
      output: '子代理会话不允许接管或结束主会话批量任务。',
      metadata: { ok: false, reason: 'child-session-forbidden' },
    };
  }
  const foreignRun = findActiveBatchRunForProject(input.projectPath);
  if (!foreignRun) return { kind: 'none' };
  if (input.takeover !== true) {
    return {
      kind: 'refused',
      reason: 'owned-by-other-session',
      output: `当前活跃批量（batchId=${foreignRun.batchId}，进度 ${foreignRun.doneSceneIds.length}/${foreignRun.orderedSceneIds.length} 场）由其他会话（sessionId=${foreignRun.sessionId}）持有。为防误操作，请确认后传入 takeover: true（如 end_batch({ outcome: "${input.outcome}", takeover: true })）显式接管并收口。`,
      metadata: {
        ok: false,
        reason: 'owned-by-other-session',
        ownedByOtherSession: true,
        ownerSessionId: foreignRun.sessionId,
        batchId: foreignRun.batchId,
      },
    };
  }
  const rebound = rebindActiveBatchSession(input.projectPath, input.sessionId);
  if (!rebound.ok) {
    return { kind: 'refused', reason: rebound.reason, output: '接管活跃批量失败，请稍后重试。' };
  }
  return {
    kind: 'took-over',
    batch: rebound.batch,
    previousSessionId: rebound.previousSessionId,
  };
}
