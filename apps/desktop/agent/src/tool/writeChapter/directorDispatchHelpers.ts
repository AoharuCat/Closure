import {
  collectCreatedSceneIds,
  expandAtomicEditOp,
  parseDirectorAtomicEdits,
  parseDirectorStoryDecisions,
  validateAtomicEditOps,
  type ChapterChainProjectInput,
  type CharacterCardForTwistAudit,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import { resolveDirectorEpisodeOutlineContext } from '../../runtime/storyContextCompiler';
import type { ToolContext } from '../../types';
import { formatCompactPromptKv } from '../../utils/compactPromptKv';
import { registry } from '../registry';
import type { PrevEpisodeFeedback } from './adjudicatorAndPrevFeedback';
import {
  proposalAnchorsExistingScene,
  type DirectorAtomicEditResult,
} from './directorEditsAndEnrichment';

function formatArcFeedbackPayload(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim();
  if (!payload || typeof payload !== 'object') return '';
  if (Array.isArray(payload)) {
    const valid = payload.filter((item) => item && typeof item === 'object');
    return valid.length > 0 ? formatCompactPromptKv(valid.slice(0, 6)) : '';
  }
  const rec = payload as Record<string, unknown>;
  if (Array.isArray(rec.summaries)) {
    const projected = rec.summaries
      .filter((s): s is Record<string, unknown> =>
        Boolean(s && typeof s === 'object' && !(s as { corruptPayload?: unknown }).corruptPayload),
      )
      .slice(0, 6)
      .map((s) => {
        const res = (s.result && typeof s.result === 'object' ? s.result : undefined) as
          | Record<string, unknown>
          | undefined;
        const findings = Array.isArray(res?.findings)
          ? res.findings
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
              .slice(0, 8)
          : [];
        return {
          ...(typeof s.arcRef === 'string' ? { arcRef: s.arcRef } : {}),
          ...(typeof s.arcKind === 'string' ? { arcKind: s.arcKind } : {}),
          ...(typeof s.auditKind === 'string' ? { auditKind: s.auditKind } : {}),
          ...(typeof res?.arcSummary === 'string' && res.arcSummary.trim()
            ? { arcSummary: res.arcSummary.trim() }
            : {}),
          ...(findings.length > 0 ? { findings } : {}),
        };
      })
      .filter((item) => Object.keys(item).length > 0);
    return projected.length > 0 ? formatCompactPromptKv(projected) : '';
  }
  const hasContent =
    (typeof rec.arcSummary === 'string' && rec.arcSummary.trim().length > 0) ||
    (Array.isArray(rec.findings) && rec.findings.length > 0) ||
    Object.keys(rec).length > 0;
  return hasContent ? formatCompactPromptKv(rec) : '';
}

export function resolveDirectorArcFeedback(
  prevFeedback: PrevEpisodeFeedback | undefined,
  initialArtifacts: Record<string, unknown>,
): string {
  const fromArtifact = formatArcFeedbackPayload(
    initialArtifacts['arc_audit'] ??
      initialArtifacts['arc_audit_result'] ??
      initialArtifacts['arc_feedback'],
  );
  if (fromArtifact) return fromArtifact;
  return formatArcFeedbackPayload(prevFeedback?.arcAuditFeedback);
}

export async function resolveAuthorInfoReleaseDecisions(args: {
  directorContent: string;
  initialArtifacts: Record<string, unknown>;
  episodeId: string;
  autoApplyFlag: boolean;
  ctx: ToolContext;
}): Promise<{ storyDecisionPatch: unknown; decisionNote: string | null }> {
  const existingDecisionIds = new Set(
    ((args.initialArtifacts['story_decisions'] as { id?: unknown }[] | undefined) ?? [])
      .filter((d) => d && typeof d === 'object' && typeof d.id === 'string')
      .map((d) => d.id as string),
  );
  const directorDecisions = parseDirectorStoryDecisions(args.directorContent, existingDecisionIds);
  if (directorDecisions.length === 0) return { storyDecisionPatch: null, decisionNote: null };

  const permissionMode = getSession(args.ctx.sessionId)?.permissionMode ?? 'suggest';
  if (permissionMode === 'readonly' || permissionMode === 'discussion') {
    const summaries = directorDecisions
      .map((d) => `${d.id}（${d.status}）：${d.summary}`)
      .join('；');
    logger.info(
      { episodeId: args.episodeId, permissionMode, decisionCount: directorDecisions.length },
      'write_chapter: Director storyDecisions readonly/discussion 档 → 文字建议（不调工具不 stage）',
    );
    return {
      storyDecisionPatch: null,
      decisionNote: `导演建议登记 ${directorDecisions.length} 条创作决策（${permissionMode} 档只呈现不落盘）：${summaries}`,
    };
  }
  const tool = registry.get('story_decisions_update');
  if (!tool) {
    logger.warn(
      { episodeId: args.episodeId },
      'write_chapter: story_decisions_update 未注册 → graceful skip Director decision 登记',
    );
    return { storyDecisionPatch: null, decisionNote: null };
  }
  try {
    const res = await executeChainToolCall({
      tool,
      toolId: 'story_decisions_update',
      params: {
        actions: directorDecisions.map((decision) => ({ op: 'register' as const, decision })),
        autoApply: args.autoApplyFlag,
      },
      ctx: {
        sessionId: args.ctx.sessionId,
        projectPath: args.ctx.projectPath,
        abort: args.ctx.abort,
      },
      grant: { workflowId: 'chapter-chain', stage: 'director-decisions' },
    });
    const meta = res.metadata as { applied?: boolean; type?: string; field?: string } | undefined;
    if (args.autoApplyFlag && meta?.applied === true) {
      logger.info(
        { episodeId: args.episodeId, decisionCount: directorDecisions.length },
        'write_chapter: Director storyDecisions auto 落盘（novel.story_decisions）',
      );
      return { storyDecisionPatch: null, decisionNote: null };
    }
    if (!args.autoApplyFlag && meta?.type === 'field_patch') {
      return { storyDecisionPatch: meta, decisionNote: null };
    }
    logger.warn(
      { episodeId: args.episodeId, output: res.output },
      'write_chapter: Director storyDecisions 登记被拒（guard / 落盘失败）',
    );
    return { storyDecisionPatch: null, decisionNote: `导演创作决策登记未落盘：${res.output}` };
  } catch (err) {
    logger.warn(
      { autoApply: args.autoApplyFlag, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: story_decisions_update handler 调用失败 → graceful skip Director decision 登记',
    );
    return {
      storyDecisionPatch: null,
      decisionNote: '导演创作决策登记未落盘（handler 调用失败，详见日志）',
    };
  }
}

export function buildDirectorAtomicEdits(args: {
  directorContent: string;
  episodeId: string;
  chapterSceneIds: Set<string>;
  initialArtifacts: Record<string, unknown>;
  episodeOutlines: ChapterChainProjectInput['episode_outlines'];
}): DirectorAtomicEditResult | null {
  const atomicProposals = parseDirectorAtomicEdits(args.directorContent);
  if (atomicProposals.length === 0) return null;

  const sceneGraph = args.initialArtifacts['scene_graph'] as SceneGraph | undefined;
  const allSceneIds = new Set<string>(args.chapterSceneIds);
  if (sceneGraph?.nodes) {
    for (const n of sceneGraph.nodes) allSceneIds.add(n.id);
  }
  for (const id of collectCreatedSceneIds(atomicProposals.map((p) => p.op))) allSceneIds.add(id);
  const validProposals = atomicProposals.filter((p) =>
    proposalAnchorsExistingScene(p, allSceneIds),
  );
  if (validProposals.length < atomicProposals.length) {
    logger.warn(
      {
        episodeId: args.episodeId,
        droppedAtomicCount: atomicProposals.length - validProposals.length,
        total: atomicProposals.length,
      },
      'write_chapter: dropped Director atomicEditProposals anchoring non-existent scene (hallucinated sceneId)',
    );
  }
  if (validProposals.length === 0) return null;

  const ops = validProposals.map((p) => p.op);
  const twistFreedomCtx = resolveDirectorEpisodeOutlineContext({
    episodeId: args.episodeId,
    episodeOutlines: args.episodeOutlines,
    initialArtifacts: args.initialArtifacts,
  });
  const promiseRegistryForAtomic = args.initialArtifacts['promise_registry'] as
    | PromiseRegistry
    | undefined;
  const assetCardsForAtomic = Array.isArray(args.initialArtifacts['asset_cards'])
    ? (args.initialArtifacts['asset_cards'] as CharacterCardForTwistAudit[])
    : undefined;
  const effectiveTwistFreeform =
    twistFreedomCtx.freeformOverride || twistFreedomCtx.structureStrictness === 'literary_freeform';
  const validationCtx = {
    sceneGraph: sceneGraph ?? {
      nodes: [],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent' as const,
    },
    ...(promiseRegistryForAtomic ? { promiseRegistry: promiseRegistryForAtomic } : {}),
    ...(assetCardsForAtomic ? { assetCards: assetCardsForAtomic } : {}),
    enforceTwistFairness: true,
    channel: 'director' as const,
    ...(effectiveTwistFreeform ? { freeformOverride: true } : {}),
    ...(twistFreedomCtx.intentionalVarianceReason
      ? { intentionalVarianceReason: twistFreedomCtx.intentionalVarianceReason }
      : {}),
  };
  const validation = validateAtomicEditOps(ops, validationCtx);
  const expansions = ops.map((op) => expandAtomicEditOp(op, validationCtx));
  if (validation.blockingIssues.length > 0) {
    logger.warn(
      {
        episodeId: args.episodeId,
        blockingCount: validation.blockingIssues.length,
        codes: validation.blockingIssues.map((i) => i.code),
        ...(validation.twistDiagnostics?.length
          ? { twistDiagnostics: validation.twistDiagnostics }
          : {}),
      },
      'write_chapter: Director atomicEditProposals 展开后引入图约束或反转公平性违规（blocking）——不落盘，待 Director 重提议/补伏笔/art_override/人审',
    );
  }
  return {
    proposals: validProposals,
    sceneGraphActions: expansions.flatMap((e) => e.sceneGraphActions),
    promiseActions: expansions.flatMap((e) => e.promiseActions),
    validation,
  };
}
