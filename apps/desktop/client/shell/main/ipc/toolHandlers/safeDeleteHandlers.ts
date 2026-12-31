/**
 * SafeDelete & Chapter Rollback tool handlers —
 * `delete_impact_preview`, `propose_safe_delete`, `propose_chapter_rollback`.
 *
 * CRITICAL INVARIANT: All three handlers are strictly read-only. `propose_safe_delete`
 * and `propose_chapter_rollback` emit structured author-confirmation proposal envelopes
 * (`requiresAuthorConfirmation: true`, `executed: false`) and NEVER execute destructive
 * deletions or rollbacks directly, even when the agent runs in `auto` mode.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { type DeleteTarget } from '@closure/shared-contracts';
import {
  atlasCollectionNameSchema,
  deleteTargetKindSchema,
  deleteTargetSchema,
} from '@closure/shared-contracts/server';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { previewDeleteImpact } from '../safeDelete/analysisSignals';
import { executeChapterRollback } from '../safeDelete/executeChapterRollback';
import { deleteReassignmentsSchema, extendedChapterDeletePolicySchema } from '../safeDeleteSchemas';
import type { ToolHandler } from './types';

function resolveSafeDeleteAllowAdult(projectPath: string, readContext: unknown): boolean {
  return (
    !isShowcaseSandboxTarget({ projectDir: projectPath }) &&
    resolveProjectEffectiveRatingTrack(projectPath, { readContext }).allowAdult
  );
}

const targetOrFlatInputSchema = z
  .object({
    target: deleteTargetSchema.optional(),
    kind: deleteTargetKindSchema.optional(),
    id: z.string().min(1).optional(),
    collection: atlasCollectionNameSchema.optional(),
    label: z.string().optional(),
  })
  .refine((v) => Boolean(v.target || (v.kind && v.id)), {
    message: 'Must provide either `target: { kind, id }` or top-level `kind` and `id`.',
  });

export const deleteImpactPreviewParamsSchema = z
  .object({
    target: deleteTargetSchema.optional(),
    kind: deleteTargetKindSchema.optional(),
    id: z.string().min(1).optional(),
    collection: atlasCollectionNameSchema.optional(),
    label: z.string().optional(),
    confirmUnlockLocked: z.boolean().optional(),
    allowNonLatestChapterRemove: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.target || (v.kind && v.id)), {
    message: 'Must provide either `target: { kind, id }` or top-level `kind` and `id`.',
  });

export const proposeSafeDeleteParamsSchema = z
  .object({
    target: deleteTargetSchema.optional(),
    kind: deleteTargetKindSchema.optional(),
    id: z.string().min(1).optional(),
    collection: atlasCollectionNameSchema.optional(),
    label: z.string().optional(),
    chapterPolicy: extendedChapterDeletePolicySchema.optional(),
    confirmUnlockLocked: z.boolean().optional(),
    reassignments: deleteReassignmentsSchema.optional(),
    reason: z.string().optional(),
  })
  .refine((v) => Boolean(v.target || (v.kind && v.id)), {
    message: 'Must provide either `target: { kind, id }` or top-level `kind` and `id`.',
  });

export const proposeChapterRollbackParamsSchema = z.object({
  chapterId: z.string().min(1).optional(),
  policy: z.enum(['rollback_latest_keep_episode', 'rollback_latest_with_episode']).optional(),
  reason: z.string().optional(),
});

function extractDeleteTarget(raw: z.infer<typeof targetOrFlatInputSchema>): DeleteTarget {
  if (raw.target) return raw.target;
  return deleteTargetSchema.parse({
    kind: raw.kind,
    id: raw.id,
    ...(raw.collection ? { collection: raw.collection } : {}),
    ...(raw.label ? { label: raw.label } : {}),
  });
}

export const deleteImpactPreviewHandler: ToolHandler = async (ctx) => {
  const parsed = deleteImpactPreviewParamsSchema.parse(ctx.params ?? {});
  const projectPath = path.resolve(ctx.projectDir);
  assertSafePath(projectPath);
  const target = extractDeleteTarget(parsed);
  const allowAdult = resolveSafeDeleteAllowAdult(projectPath, ctx.readContext);

  const report = await previewDeleteImpact({
    projectPath,
    target,
    confirmUnlockLocked: parsed.confirmUnlockLocked,
    allowNonLatestChapterRemove: parsed.allowNonLatestChapterRemove,
    allowAdult,
  });

  const lines = [
    `删除影响预览（只读扫描，未执行任何修改）：`,
    `- 目标：${report.target.kind}:${report.target.id}${report.target.label ? ` (${report.target.label})` : ''}`,
    `- 存在性：${report.exists ? '存在' : '未找到'}`,
    `- 概览：${report.summaryZh}`,
    ...(report.blockedReason ? [`- 阻断提示：${report.blockedReason}`] : []),
    ...(report.recommendedSoftAction
      ? [
          `- 建议软操作（${report.recommendedSoftAction.action}）：${report.recommendedSoftAction.summaryZh}`,
        ]
      : []),
    ...(report.recommendedChapterPolicy
      ? [`- 推荐章节策略：${report.recommendedChapterPolicy}`]
      : []),
  ];

  return {
    title: `delete_impact_preview: ${report.target.kind}:${report.target.id}`,
    output: lines.join('\n'),
    metadata: {
      ok: true,
      readOnly: true,
      executed: false,
      target: report.target,
      report,
    },
  };
};

export const proposeSafeDeleteHandler: ToolHandler = async (ctx) => {
  const parsed = proposeSafeDeleteParamsSchema.parse(ctx.params ?? {});
  const projectPath = path.resolve(ctx.projectDir);
  assertSafePath(projectPath);
  const target = extractDeleteTarget(parsed);
  const proposalId = `delprop_${randomUUID()}`;
  const reason = (parsed.reason ?? '').trim();
  const allowAdult = resolveSafeDeleteAllowAdult(projectPath, ctx.readContext);

  const report = await previewDeleteImpact({
    projectPath,
    target,
    confirmUnlockLocked: parsed.confirmUnlockLocked,
    allowNonLatestChapterRemove: Boolean(parsed.chapterPolicy),
    allowAdult,
  });

  const effectivePolicy = parsed.chapterPolicy ?? report.recommendedChapterPolicy;
  const lines = [
    `已生成安全删除确认卡（等待作者确认，尚未删除任何文件或数据）：`,
    `- 提议编号：${proposalId}`,
    `- 目标：${target.kind}:${target.id}${target.label ? `「${target.label}」` : ''}`,
    `- 影响评估：${report.summaryZh}`,
    ...(effectivePolicy ? [`- 章节处理策略：${effectivePolicy}`] : []),
    ...(report.blockedReason ? [`- 风险/阻断说明：${report.blockedReason}`] : []),
    ...(reason ? [`- 提议原因：${reason}`] : []),
    `请作者在界面确认卡片中审阅级联范围并点击「确认删除」后执行（执行前会自动创建 Git 锚点与 .closure/trash 备份）。`,
  ];

  return {
    title: `propose_safe_delete: ${target.kind}:${target.id}`,
    output: lines.join('\n'),
    metadata: {
      ok: true,
      proposalType: 'safe_delete_proposal',
      type: 'safe_delete_proposal',
      proposalId,
      requiresAuthorConfirmation: true,
      executed: false,
      target,
      ...(effectivePolicy ? { chapterPolicy: effectivePolicy } : {}),
      ...(parsed.confirmUnlockLocked !== undefined
        ? { confirmUnlockLocked: parsed.confirmUnlockLocked }
        : {}),
      ...(parsed.reassignments ? { reassignments: parsed.reassignments } : {}),
      reason,
      report,
    },
  };
};

export const proposeChapterRollbackHandler: ToolHandler = async (ctx) => {
  const parsed = proposeChapterRollbackParamsSchema.parse(ctx.params ?? {});
  const projectPath = path.resolve(ctx.projectDir);
  assertSafePath(projectPath);
  const policy = parsed.policy ?? 'rollback_latest_keep_episode';
  const proposalId = `rbprop_${randomUUID()}`;
  const reason = (parsed.reason ?? '').trim();
  const allowAdult = resolveSafeDeleteAllowAdult(projectPath, ctx.readContext);

  const dryPreview = await executeChapterRollback({
    projectPath,
    chapterId: parsed.chapterId,
    policy,
    operationId: proposalId,
    dryRun: true,
    allowAdult,
  });

  if (!dryPreview.ok) {
    return {
      title: `propose_chapter_rollback: unavailable`,
      output: `无法生成末章回滚确认卡：${dryPreview.error ?? 'unknown-error'}`,
      metadata: {
        ok: false,
        proposalType: 'chapter_rollback_proposal',
        type: 'chapter_rollback_proposal',
        proposalId,
        requiresAuthorConfirmation: true,
        executed: false,
        policy,
        error: dryPreview.error ?? 'unknown-error',
      },
    };
  }

  const report = await previewDeleteImpact({
    projectPath,
    target: { kind: 'chapter', id: dryPreview.chapterId },
    allowAdult,
  });

  const lines = [
    `已生成末章干净回滚确认卡（等待作者确认，尚未删除任何文件或数据）：`,
    `- 提议编号：${proposalId}`,
    `- 目标末章：${dryPreview.chapterId}（关联集纲：${dryPreview.episodeIds.join(', ') || '无'}）`,
    `- 回滚策略：${policy === 'rollback_latest_keep_episode' ? '回滚末章并保留集纲为待写状态' : '连同关联集纲一并移除'}`,
    `- 预计清理引用：移除 ${dryPreview.removedRefs.length} 项，更新 ${dryPreview.updatedRefs.length} 项（并同步清理章摘要 #summary、正文切片、世界状态与自定义系统表增量）`,
    ...(reason ? [`- 提议原因：${reason}`] : []),
    `请作者在界面确认卡片中点击「确认回滚末章」后执行（回滚前会自动保存 Git 锚点与 .closure/trash 快照）。`,
  ];

  return {
    title: `propose_chapter_rollback: ${dryPreview.chapterId}`,
    output: lines.join('\n'),
    metadata: {
      ok: true,
      proposalType: 'chapter_rollback_proposal',
      type: 'chapter_rollback_proposal',
      proposalId,
      requiresAuthorConfirmation: true,
      executed: false,
      chapterId: dryPreview.chapterId,
      episodeIds: dryPreview.episodeIds,
      policy,
      removedRefs: dryPreview.removedRefs,
      updatedRefs: dryPreview.updatedRefs,
      reason,
      report,
    },
  };
};
