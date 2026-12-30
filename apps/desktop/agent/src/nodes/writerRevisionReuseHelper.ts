import { createHash, randomUUID } from 'node:crypto';
import {
  researchBriefSchema,
  verificationVerdictSchema,
  type PiNativeOperationRef,
  type ResearchBrief,
  type RevisionIntent,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { MID_RUN_STEERING_DIRECTIVES_KEY } from '../runtime/runSteering';
import { invalidateSessionReadCacheOnCompaction } from '../tool/readCacheAndRange';
import type { SessionMessage } from '../types';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  NATIVE_CHAPTER_SOURCE_REVISION,
  type NativeChapterOperation,
} from './native-chapter-operation';
import { annotateParagraphsForSurgicalRewrite } from './paragraphSurgicalRewrite';
import { extractUniqueDialogueQuotes } from './protectedQuotesRevision';
import { nativeChapterSourceRevision } from './researchArchiveReuseHelper';

export const SAME_RUN_RESEARCH_BASELINE_ARTIFACT_KEY = 'research_brief_same_run_baseline' as const;
type OpId = Pick<PiNativeOperationRef, 'projectPath' | 'sessionId' | 'originalRequestId'>;

export interface SameRunResearchBaseline {
  readonly runId: string;
  readonly episodeId: string;
  readonly coreChapterBriefHash: string;
  readonly sourceRevision: string;
  readonly nativeSourceRevision?: string;
  readonly steeringHash: string;
  readonly nativeOperation?: OpId;
}

export type SameRunRevisionReuseDecision =
  | {
      readonly reused: true;
      readonly brief: ResearchBrief;
      readonly verdict: VerificationVerdict;
      readonly priorMessages: SessionMessage[];
    }
  | { readonly reused: false; readonly reason: string };

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const steeringHashOf = (artifacts: Readonly<Record<string, unknown>>): string => {
  const raw = artifacts[MID_RUN_STEERING_DIRECTIVES_KEY];
  return Array.isArray(raw) && raw.length > 0
    ? createHash('sha256').update(JSON.stringify(raw)).digest('hex')
    : 'none';
};

const stampedSourceRevisionOf = (
  artifacts: Readonly<Record<string, unknown>>,
): string | undefined => {
  const raw = artifacts[NATIVE_CHAPTER_SOURCE_REVISION];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
};

const pickOp = (raw: unknown): OpId | undefined => {
  const o = asRec(raw);
  if (!o) return undefined;
  const { projectPath, sessionId, originalRequestId } = o;
  if (
    typeof projectPath !== 'string' ||
    typeof sessionId !== 'string' ||
    typeof originalRequestId !== 'string'
  )
    return undefined;
  return { projectPath, sessionId, originalRequestId };
};

const sameOp = (a: OpId | undefined, b: OpId | undefined): boolean =>
  Boolean(
    a &&
      b &&
      a.projectPath === b.projectPath &&
      a.sessionId === b.sessionId &&
      a.originalRequestId === b.originalRequestId,
  );

function readBaseline(raw: unknown): SameRunResearchBaseline | undefined {
  const r = asRec(raw);
  if (
    !r ||
    !nonEmpty(r.runId) ||
    !nonEmpty(r.episodeId) ||
    !nonEmpty(r.coreChapterBriefHash) ||
    !nonEmpty(r.sourceRevision) ||
    !nonEmpty(r.steeringHash)
  )
    return undefined;
  const nativeOperation = r.nativeOperation !== undefined ? pickOp(r.nativeOperation) : undefined;
  if (r.nativeOperation !== undefined && !nativeOperation) return undefined;
  const nativeSourceRevision =
    r.nativeSourceRevision !== undefined
      ? nonEmpty(r.nativeSourceRevision)
        ? r.nativeSourceRevision.trim()
        : undefined
      : undefined;
  if (r.nativeSourceRevision !== undefined && !nativeSourceRevision) return undefined;
  return {
    runId: r.runId,
    episodeId: r.episodeId,
    coreChapterBriefHash: r.coreChapterBriefHash,
    sourceRevision: r.sourceRevision,
    ...(nativeSourceRevision ? { nativeSourceRevision } : {}),
    steeringHash: r.steeringHash,
    ...(nativeOperation ? { nativeOperation } : {}),
  };
}

export function buildSameRunResearchBaseline(args: {
  readonly run: Pick<RunSnapshot, 'runId' | 'artifacts'>;
  readonly episodeId: string;
  readonly coreChapterBriefHash: string;
  readonly nativeOperation?: OpId;
}): SameRunResearchBaseline {
  const nativeOperation = args.nativeOperation ? pickOp(args.nativeOperation) : undefined;
  const nativeSourceRevision = stampedSourceRevisionOf(args.run.artifacts);
  return {
    runId: args.run.runId,
    episodeId: args.episodeId,
    coreChapterBriefHash: args.coreChapterBriefHash,
    sourceRevision: nativeChapterSourceRevision(args.run.artifacts, args.episodeId),
    ...(nativeSourceRevision ? { nativeSourceRevision } : {}),
    steeringHash: steeringHashOf(args.run.artifacts),
    ...(nativeOperation ? { nativeOperation } : {}),
  };
}

/** Fail-closed gate for reusing this run's verified Phase-1 research on same-run audit revisions. */
export function resolveSameRunVerifiedRevisionResearch(args: {
  readonly run: Pick<RunSnapshot, 'runId' | 'artifacts'>;
  readonly episodeId: string | undefined;
  readonly coreChapterBriefHash: string;
  readonly activeRevisionIntent: RevisionIntent | undefined;
  readonly hasRevisionFeedback: boolean;
  readonly hasNativeOperation: boolean;
  readonly currentOperation?: OpId;
  readonly hadPriorSuspension?: boolean;
}): SameRunRevisionReuseDecision {
  const { run, episodeId, activeRevisionIntent: intent } = args;
  const deny = (reason: string): SameRunRevisionReuseDecision => ({ reused: false, reason });
  if (!nonEmpty(episodeId)) return deny('missing_episode_id');
  if (!nonEmpty(run.runId)) return deny('missing_run_id');
  if (args.hadPriorSuspension) return deny('prior_suspended');
  if (args.hasRevisionFeedback) return deny('new_revision_feedback');
  if (!intent) return deny('missing_revision_intent');
  if (intent.rationale.source !== 'audit-finding')
    return deny(`non_audit_source:${intent.rationale.source}`);
  if (intent.revisionScope === 'whole_chapter_reshape') return deny('whole_chapter_reshape');
  if (intent.structuralEdit === true) return deny('structural_edit');
  const priorDraft = asRec(run.artifacts['draft.initial']);
  if (!priorDraft || priorDraft.error === true || !nonEmpty(priorDraft.text))
    return deny('missing_prior_draft');
  const base = readBaseline(run.artifacts[SAME_RUN_RESEARCH_BASELINE_ARTIFACT_KEY]);
  if (!base) return deny('missing_baseline');
  if (base.runId !== run.runId) return deny('run_id_mismatch');
  if (base.episodeId !== episodeId) return deny('episode_mismatch');
  const currentNativeSourceRevision = stampedSourceRevisionOf(run.artifacts);
  if (args.hasNativeOperation) {
    if (!sameOp(base.nativeOperation, args.currentOperation))
      return deny('native_operation_mismatch');
    if (!base.nativeSourceRevision || !currentNativeSourceRevision)
      return deny('missing_native_source_revision');
    if (base.nativeSourceRevision !== currentNativeSourceRevision)
      return deny('native_source_revision_changed');
  } else {
    if (base.nativeOperation) return deny('native_operation_missing');
    if (base.nativeSourceRevision !== currentNativeSourceRevision)
      return deny('native_source_revision_changed');
  }
  if (base.coreChapterBriefHash !== args.coreChapterBriefHash) return deny('chapter_brief_changed');
  if (base.sourceRevision !== nativeChapterSourceRevision(run.artifacts, episodeId))
    return deny('source_revision_changed');
  if (base.steeringHash !== steeringHashOf(run.artifacts)) return deny('new_steering_directive');
  const rb = asRec(run.artifacts['research_brief']);
  if (
    !rb ||
    rb.verified !== true ||
    rb.verifyDegraded === true ||
    rb.degraded === true ||
    rb.failed === true ||
    rb.suspended !== undefined ||
    rb.residualGapsCaution !== undefined
  )
    return deny('prior_research_not_clean_verified');
  const parsedBrief = researchBriefSchema.safeParse(rb.brief);
  if (!parsedBrief.success) return deny('invalid_research_brief');
  const parsedVerdict = verificationVerdictSchema.safeParse(rb.verdict);
  if (!parsedVerdict.success) return deny('missing_or_invalid_verdict');
  const v = parsedVerdict.data;
  const c = v.checklist;
  if (
    !v.pass ||
    !c.entities_checked ||
    !c.sources_grounded ||
    !c.gaps_cleared ||
    !c.contradictions_zero ||
    v.escalate === true ||
    v.contradictionCategory === 'fact_error'
  )
    return deny('verdict_not_clean_pass');
  return {
    reused: true,
    brief: parsedBrief.data,
    verdict: v,
    priorMessages: [
      {
        id: randomUUID(),
        role: 'user',
        content: `【同次运行审稿修订·复用已核实调查简报】本章任务卡、设定真源与中途指令均未变更，上一步已通过独立核查（4/4 零事实矛盾），现直接按本次审稿修订意图进入定向改稿（如需复核局部细节，仍可随时调用只读工具）：\n${formatCompactPromptKv(parsedBrief.data)}`,
        createdAt: Date.now(),
      },
    ],
  };
}

export function invalidateWriterReadCacheForFollowUp(
  sessionKey: string | undefined,
  native: NativeChapterOperation | null,
): void {
  const sids = new Set<string>();
  const rawKey = sessionKey?.trim();
  if (rawKey) {
    sids.add(rawKey);
    const m = /^chain:(.+):writer$/.exec(rawKey);
    if (m?.[1]) sids.add(m[1]);
  }
  if (native?.operation?.sessionId) sids.add(native.operation.sessionId);
  if (native?.writerToolScope?.childConversationId)
    sids.add(native.writerToolScope.childConversationId);
  try {
    const ctx = native?.readToolContext();
    if (ctx?.sessionId) sids.add(ctx.sessionId);
    if (ctx?.nativeTurnReference?.sessionId) sids.add(ctx.nativeTurnReference.sessionId);
  } catch {
    // readToolContext may be unavailable when no continuation abort is bound.
  }
  for (const sid of sids) invalidateSessionReadCacheOnCompaction(sid);
}

/**
 * Inject `[P#]`-annotated prior draft text and protected dialogue quotes into Phase-2
 * when running a whole-draft targeted revision (`scope.anchor` absent).
 */
export function buildWholeDraftTargetedRevisionContext(
  run: Pick<RunSnapshot, 'artifacts'>,
  activeRevisionIntent: RevisionIntent | undefined,
): string | undefined {
  if (activeRevisionIntent?.scope?.anchor) return undefined;
  const priorDraft = asRec(run.artifacts['draft.initial']);
  if (!priorDraft || priorDraft.error === true || !nonEmpty(priorDraft.text)) return undefined;
  const priorDraftText = priorDraft.text;
  const { annotatedText } = annotateParagraphsForSurgicalRewrite(priorDraftText);
  const protectedPlan = asRec(run.artifacts['revision_protected_quotes_plan']);
  const planQuotes = Array.isArray(protectedPlan?.protectedQuotes)
    ? protectedPlan.protectedQuotes.filter(
        (q): q is string => typeof q === 'string' && q.trim().length > 0,
      )
    : undefined;
  const protectedQuotes =
    planQuotes && planQuotes.length > 0 ? planQuotes : extractUniqueDialogueQuotes(priorDraftText);
  const sections = [
    '【全稿定向修订原文（带 [P#] 段标）】',
    '以下为待修订章稿全文（段首 `[P#]` 仅作定位标号，输出正文时严禁保留 `[P#]` 标签）。请仅修改 RevisionIntent / 审稿意见点名涉及的 `[P#]` 目标段落与缺陷，保持其余未涉缺陷的 `[P#]` 段落与下方受保护对白原句一字不差，并将修订后的完整章节正文写入 `text`（纯正文模式下直接输出完整修订正文）。',
    annotatedText,
  ];
  if (protectedQuotes.length > 0) {
    sections.push(
      '【受保护对白原句（严禁改写、删减或重复）】',
      protectedQuotes.slice(0, 24).join('\n'),
    );
  }
  return sections.join('\n\n');
}

const ANCHORED_REVISION_CONTRACT_NOTE =
  '【局部选区修订契约】本次为段落级局部修订：保持 JSON 的 `text` 字段为空串 `""`，仅将修订后的完整选区写入 `passageText` 字段以供下游拼回正文。';

export function resolveRevisionTargetPhase2Supplement(
  run: Pick<RunSnapshot, 'artifacts'>,
  ctx: { isRevisionFlow?: boolean; anchoredRevision?: boolean },
  activeRevisionIntent: RevisionIntent | undefined,
): string | undefined {
  if (!ctx.isRevisionFlow) return undefined;
  return ctx.anchoredRevision
    ? ANCHORED_REVISION_CONTRACT_NOTE
    : buildWholeDraftTargetedRevisionContext(run, activeRevisionIntent);
}
