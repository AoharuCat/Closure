/**
 * Story 7.4 cross-chapter feedback ledger tool handlers (design §2.2 / ADR-3).
 *
 * 2 handlers mirroring `worldStateHandlers.ts` for the cross-chapter feedback ledger
 * persistence layer. Each agent tool (agent/src/nodes/feedback-ledger-node.ts) crosses
 * processes via the UNIFIED `toolExecution` channel (remoteToolProxy → handleToolExecute →
 * these handlers). NO dedicated IPC channel / preload method / OrisonDesktopApi entry —
 * same unified-channel pattern as `query_world_state` / `query_story`.
 *
 * projectId is derived from projectDir via `getProject(path.resolve(projectDir))?.projectId`
 * (5-digit registry id, mirror 2.7/2.3/6.6 — NOT meta.id UUID, db-repository §2.7 namespace
 * convention). Handlers delegate to `feedbackLedgerRepository` (write: upsert; read: single
 * entry or all entries for an episode).
 *
 * Malformed params, missing projects and repository failures return explicit failures.
 * Write cancellation preserves the originating abort reason. The chain records individual
 * ledger failures while retaining the manuscript and other successful derived results.
 */
import path from 'node:path';
import {
  feedbackLedgerReadRequestSchema,
  feedbackLedgerWriteRequestSchema,
} from '@closure/shared-contracts';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  readEpisodeFeedback,
  readFeedbackLedger,
  upsertFeedbackLedger,
} from '@closure/storage-engine/db/feedbackLedgerRepository';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { getLogger } from '@closure/shell-core/logger';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { ToolHandler } from './types';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { effectApplied } from './effectEvidence';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

// ── projectId 解析（mirror queryWorldStateHandler / worldStateHandlers）──
function resolveProjectId(projectDir: string): string | null {
  // local_fingerprint == path.resolve(projectDir)（ensureProject 约定，closureHandlers 注释）。
  return getProject(path.resolve(projectDir))?.projectId ?? null;
}

function notRegistered(toolId: string) {
  return {
    title: toolId,
    output: '当前项目未注册到数据库，无法访问反馈账本。',
    metadata: { ok: false, reason: 'project_not_registered' },
  };
}

function invalidParams(toolId: string, message: string) {
  getLogger().warn({ err: message }, `${toolId}: invalid params`);
  return {
    title: toolId,
    output: `参数无效: ${message}`,
    metadata: { ok: false, reason: 'invalid_params' },
  };
}

// ── handlers ──

/**
 * feedback_ledger_write：写入一条 cross-chapter feedback ledger 记录（upsert，composite PK）。
 *
 * Agent feedback-ledger-node（链尾，completeness-verify 后）读 run.artifacts 三 key（review.latest /
 * emotion_verify_result / completeness_verify_result）→ 经本 handler 写 ledger。同 episode 同 key 重跑覆盖。
 * write_chapter 下一章 chain-start 读上一章 ledger 填 feedback var（Step 2 接通）。
 */
export const feedbackLedgerWriteHandler: ToolHandler = async ({ params, projectDir, abort }) => {
  abort.throwIfAborted();
  let parsed: ReturnType<typeof feedbackLedgerWriteRequestSchema.parse>;
  try {
    parsed = feedbackLedgerWriteRequestSchema.parse(params);
  } catch (err) {
    return invalidParams('feedback_ledger_write', err instanceof Error ? err.message : String(err));
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('feedback_ledger_write');

  try {
    await withProjectLock(projectDir, async () => {
      abort.throwIfAborted();
      await assertWorkbenchWriteGuard(projectDir);
      abort.throwIfAborted();
      upsertFeedbackLedger(projectId, parsed.episodeId, parsed.artifactKey, parsed.payload);
    });
    return {
      title: `feedback_ledger_write: ${parsed.episodeId}/${parsed.artifactKey}`,
      output: `已写入反馈账本（episode=${parsed.episodeId}, key=${parsed.artifactKey}）。`,
      metadata: {
        ok: true,
        episodeId: parsed.episodeId,
        artifactKey: parsed.artifactKey,
      },
      ...effectApplied('feedback_ledger_write'),
    };
  } catch (err) {
    abort.throwIfAborted();
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, episodeId: parsed.episodeId, artifactKey: parsed.artifactKey },
      'feedback_ledger_write failed',
    );
    return {
      title: 'feedback_ledger_write',
      output: `反馈账本写入失败: ${msg}`,
      metadata: { ok: false, reason: 'write_failed', error: msg },
    };
  }
};

/**
 * feedback_ledger_read：读 feedback ledger（单 key 或单 episode 全 key）。
 *
 * write_chapter chain-start 读上一章三 artifact 填 feedback var（auditFindings /
 * emotionVerifyFeedback / completenessFeedback）。artifactKey 指定 → 单条；缺省 → 该 episode 全 key 数组。
 *
 * read 永不抛：未注册 / 无记录 / repo 失败 → 友好消息（mirror queryWorldStateHandler）。无记录是常态
 * （第一章 / 新项目）→ ok:true + count:0（caller 见空降级空串 feedback var，mirror Director graceful）。
 */
export const feedbackLedgerReadHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  if (readContext) {
    if (readContext.h.kind === 'unavailable') {
      const rawReason = readContext.h.reason ?? 'unknown';
      return {
        title: 'feedback_ledger_read',
        output: `当前阅读范围不可用（${rawReason}）。请确认阅读范围后再查询反馈账本。`,
        metadata: {
          ok: false,
          reason: `read-context-unavailable:${rawReason}`,
          readContextStatus: 'unavailable',
        },
      };
    }
    if (readContext.pov.kind !== 'author') {
      return {
        title: 'feedback_ledger_read',
        output: `当前视角为「${readContext.pov.kind}」，无权读取作者审读反馈账本（feedback_ledger）。`,
        metadata: {
          ok: false,
          reason: 'author-plan-scope-required',
          readContextStatus: 'unavailable',
        },
      };
    }
  }
  let parsed: ReturnType<typeof feedbackLedgerReadRequestSchema.parse>;
  try {
    parsed = feedbackLedgerReadRequestSchema.parse(params);
  } catch (err) {
    return invalidParams('feedback_ledger_read', err instanceof Error ? err.message : String(err));
  }

  if (readContext?.h.kind === 'chapter-bounded') {
    const allowedEpisodeIds = new Set(
      (readContext.presentationOrder?.orderedEpisodeIds ?? []).slice(
        0,
        Math.max(0, Math.floor(readContext.h.targetOrdinal)) + 1,
      ),
    );
    if (!allowedEpisodeIds.has(parsed.episodeId)) {
      return {
        title: `feedback_ledger_read: ${parsed.episodeId}`,
        output: `当前有界阅读范围不允许读取未来章节 ${parsed.episodeId} 的反馈账本。`,
        metadata: {
          ok: false,
          episodeId: parsed.episodeId,
          reason: 'chapter-not-eligible',
          readContextStatus: 'unavailable',
        },
      };
    }
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('feedback_ledger_read');

  // Session-ceiling dual-track check: never allow caller episodeId to escalate beyond readContext.
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  if (!allowAdult) {
    const adultEpisodeIds = collectAdultProjectEpisodeIds(projectDir);
    if (adultEpisodeIds.has(parsed.episodeId)) {
      return parsed.artifactKey
        ? {
            title: `feedback_ledger_read: ${parsed.episodeId}/${parsed.artifactKey}`,
            output: `未找到反馈账本记录（episode=${parsed.episodeId}, key=${parsed.artifactKey}）。`,
            metadata: {
              ok: true,
              episodeId: parsed.episodeId,
              artifactKey: parsed.artifactKey,
              entry: null,
              allowAdult: false,
            },
          }
        : {
            title: `feedback_ledger_read: ${parsed.episodeId} (0)`,
            output: `未找到反馈账本记录（episode=${parsed.episodeId}）。`,
            metadata: {
              ok: true,
              episodeId: parsed.episodeId,
              count: 0,
              entries: [],
              allowAdult: false,
            },
          };
    }
  }

  try {
    // artifactKey 指定 → 单条；缺省 → 该 episode 全 key 数组。
    if (parsed.artifactKey) {
      const rawEntry = readFeedbackLedger(projectId, parsed.episodeId, parsed.artifactKey);
      const restrictedEntry =
        !allowAdult &&
        rawEntry?.payload &&
        typeof rawEntry.payload === 'object' &&
        !Array.isArray(rawEntry.payload) &&
        isRestrictedJsonRecord(rawEntry.payload as Record<string, unknown>, ADULT_PRUNE_OPTS);
      const entry =
        !rawEntry || restrictedEntry
          ? null
          : allowAdult
            ? rawEntry
            : {
                ...rawEntry,
                payload: pruneRestrictedJsonValue(rawEntry.payload, ADULT_PRUNE_OPTS),
              };
      if (!entry) {
        return {
          title: `feedback_ledger_read: ${parsed.episodeId}/${parsed.artifactKey}`,
          output: `未找到反馈账本记录（episode=${parsed.episodeId}, key=${parsed.artifactKey}）。`,
          metadata: {
            ok: true,
            episodeId: parsed.episodeId,
            artifactKey: parsed.artifactKey,
            entry: null,
            allowAdult,
          },
        };
      }
      return {
        title: `feedback_ledger_read: ${parsed.episodeId}/${parsed.artifactKey}`,
        output: `## ${parsed.episodeId}/${parsed.artifactKey}\n\`\`\`json\n${JSON.stringify(entry.payload ?? null, null, 2)}\n\`\`\``,
        metadata: {
          ok: true,
          episodeId: parsed.episodeId,
          artifactKey: parsed.artifactKey,
          entry,
          allowAdult,
        },
      };
    }
    const rawEntries = readEpisodeFeedback(projectId, parsed.episodeId);
    const entries = allowAdult
      ? rawEntries
      : rawEntries
          .filter(
            (e) =>
              !(
                e.payload &&
                typeof e.payload === 'object' &&
                !Array.isArray(e.payload) &&
                isRestrictedJsonRecord(e.payload as Record<string, unknown>, ADULT_PRUNE_OPTS)
              ),
          )
          .map((e) => ({ ...e, payload: pruneRestrictedJsonValue(e.payload, ADULT_PRUNE_OPTS) }));
    return {
      title: `feedback_ledger_read: ${parsed.episodeId} (${entries.length})`,
      output:
        entries.length > 0
          ? `## ${parsed.episodeId} 反馈账本\n${entries.map((e) => `- ${e.artifactKey}（${e.producedAt}）`).join('\n')}`
          : `未找到反馈账本记录（episode=${parsed.episodeId}）。`,
      metadata: {
        ok: true,
        episodeId: parsed.episodeId,
        count: entries.length,
        entries,
        allowAdult,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, episodeId: parsed.episodeId },
      'feedback_ledger_read failed',
    );
    return {
      title: 'feedback_ledger_read',
      output: `反馈账本读取失败: ${msg}`,
      metadata: { ok: false, reason: 'read_failed', error: msg },
    };
  }
};
