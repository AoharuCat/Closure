import {
  applyDecisionActions,
  findDanglingSuperseded,
  storyDecisionsUpdateRequestSchema,
  type StoryDecision,
} from '@closure/shared-contracts';
import {
  nativeFormalProjectMutation,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { applyNativeFormalSource } from './nativeFormalSourceApply';
import { preflightAndApplyFieldPatches } from './nativeCreativeFieldApply';
import type { ToolHandler } from './types';

/** Replay the existing native list rules, retaining provenance and author-only protection. */
export const storyDecisionsUpdateHandler: ToolHandler = async (ctx) => {
  const parsed = storyDecisionsUpdateRequestSchema.safeParse(ctx.params);
  if (!parsed.success)
    return {
      title: 'story_decisions_update',
      output: `创作决策更新被拒：${parsed.error.issues[0]?.message ?? '请求无效'}。`,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: 'invalid-action-schema',
        nativeLeafDisposition: { status: 'failed-no-effect' },
      },
    };
  const { actions } = parsed.data;
  if (
    parsed.data.force ||
    actions.some((action) => action.op !== 'drop' && action.decision.source === 'user')
  )
    return {
      title: 'story_decisions_update',
      output:
        '创作决策未改动：source:user 或 force 必须由真实作者编辑入口提交，模型工具不能自授作者身份。',
      metadata: {
        ok: false,
        applied: false,
        reason: 'genuine-author-entry-required',
        nativeLeafDisposition: { status: 'failed-no-effect' },
      },
    };
  let docForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    docForTrack = (loadProject(ctx.projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    docForTrack = null;
  }
  const decisionTargetIds = actions.map((action) =>
    action.op === 'drop' ? action.id : action.decision.id,
  );
  const trackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir: ctx.projectDir,
    doc: docForTrack,
    payload: actions,
    readContext: ctx.readContext,
    targetIds: decisionTargetIds,
    fieldLabel: 'story_decisions_update',
  });
  if (!trackGuard.allowed) {
    return {
      title: 'story_decisions_update',
      output: trackGuard.message!,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: trackGuard.reason,
        nativeLeafDisposition: { status: 'failed-no-effect' },
      },
    };
  }
  return applyNativeFormalSource(
    ctx,
    'story_decisions_update',
    [{ domain: 'field', id: 'story_decisions' }],
    async (writer) => {
      const current =
        (writer.before.doc.novel as { story_decisions?: StoryDecision[] } | undefined)
          ?.story_decisions ?? [];
      const dry = applyDecisionActions(current, actions, {
        nowISO: new Date().toISOString(),
        force: false,
      });
      if (!dry.ok)
        return {
          output: `创作决策更新被守卫拒绝：${dry.error}。`,
          noEffect: true,
          metadata: { ok: false },
        };
      const sync = await import('../../sync');
      await writer.assertCurrent();
      let started = false;
      try {
        preflightAndApplyFieldPatches(
          sync,
          ctx.projectDir,
          {
            runId: `story-decisions-${Date.now()}`,
            createdAt: new Date().toISOString(),
            patches: [
              {
                field: 'story_decisions',
                action: 'set',
                data: { actions, force: false },
                fieldVersion: 0,
                generatedBy: 'story_decisions_update',
              },
            ],
          },
          () => {
            started = true;
            writer.markEffectStarted();
          },
        );
      } catch (error) {
        if (started) {
          // The real repository can save metadata before reporting replay failure.
          // Retain a proven partial transition, then leave this occurrence unknown.
          const after = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
          if (after.sha256 !== writer.before.sha256)
            await writer.recordMutation(
              nativeFormalProjectMutation('story-decisions', { before: writer.before, after }),
            );
        }
        throw error;
      }
      const after = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
      await writer.recordMutation(
        nativeFormalProjectMutation('story-decisions', { before: writer.before, after }),
      );
      const landed =
        (after.doc.novel as { story_decisions?: StoryDecision[] } | undefined)?.story_decisions ??
        [];
      const warnings = findDanglingSuperseded(landed);
      return {
        output: `创作决策已登记并落盘（${actions.length} 项操作）。${warnings.length ? ` 悬空引用：${warnings.map((value) => `${value.id}->${value.supersededBy}`).join('；')}。` : ''}`,
        metadata: { actionCount: actions.length, warnings },
      };
    },
  );
};
