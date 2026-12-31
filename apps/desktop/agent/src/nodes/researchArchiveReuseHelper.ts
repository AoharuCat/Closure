import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  researchBriefDeviationSchema,
  researchBriefSchema,
  researchSuspensionSchema,
  verificationVerdictSchema,
  type PiNativeOperationRef,
  type PiNativeResearchManifestProjection,
  type ResearchBrief,
  type ResearchBriefDeviation,
  type ResearchSuspension,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import { researchArchiveDependencySchema } from '@closure/shared-contracts/server';
import type { SessionMessage } from '../types';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  canHonorAuthorPlanOverride,
  findUnapprovedBlockingDeviations,
  formatAuthorPlanOverridePhase1Notice,
  type AuthorPlanOverrideAck,
} from './writerNodeAuthorialHelper';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function parseArchiveParamsRecord(params: unknown): Record<string, unknown> | undefined {
  let candidate = params;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? (candidate as Record<string, unknown>)
    : undefined;
}

export function nativeChapterSourceRevision(
  input: Record<string, unknown>,
  episodeId: string,
): string {
  const meta = input.meta as { theme?: unknown } | undefined;
  const novel = input.novel as { story_decisions?: unknown } | undefined;
  const outline = input.outline as { phases?: unknown } | undefined;
  const fields = [
    'creative_brief',
    'world_setting',
    'asset_cards',
    'scene_graph',
    'info_release_map',
    'emotion_curve',
    'growth_curve',
    'episode_outlines',
  ] as const;
  const values = Object.fromEntries(
    fields.map((field) => [
      field,
      { present: Object.hasOwn(input, field), value: input[field] ?? null },
    ]),
  );
  const snapshot = {
    episodeId,
    values,
    promiseRegistry: input.promise_registry ?? input.foreshadow_registry ?? null,
    theme: input.project_theme ?? meta?.theme ?? null,
    outlinePhases: input.outlinePhases ?? outline?.phases ?? null,
    storyDecisions: input.story_decisions ?? novel?.story_decisions ?? null,
    style: input.native_chapter_style_source ?? { state: 'not-captured' },
  };
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)]),
      );
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(snapshot)))
    .digest('hex');
}

const operationRefSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  originalRequestId: z.string().min(1),
});

const archiveSourceFingerprintSchema = z.object({
  sourceRevision: z.string().regex(SHA256_HEX_RE),
});

export type ResearchArchiveSourceFingerprint = z.infer<typeof archiveSourceFingerprintSchema>;

export const archivedResearchBriefSchema = z.object({
  episodeId: z.string().min(1),
  briefHash: z.string().min(1),
  brief: researchBriefSchema,
  verified: z.boolean(),
  source: z
    .object({
      version: z.literal(3),
      manifest: z
        .object({ operation: operationRefSchema, phaseOperation: operationRefSchema })
        .optional(),
      disposition: z
        .union([
          z.object({ coverage: z.literal('research-only') }),
          z.object({
            coverage: z.literal('verified'),
            outcome: z.enum(['pass', 'gaps', 'escalate']),
            verdict: verificationVerdictSchema,
          }),
        ])
        .optional(),
      dependencies: z.array(researchArchiveDependencySchema),
      preparedInputSha256: z.string().regex(SHA256_HEX_RE),
      operation: operationRefSchema,
      contextSha256: z.string().regex(SHA256_HEX_RE),
      sourceWitnessSha256: z.string().regex(SHA256_HEX_RE),
      receiptsSha256: z.string().regex(SHA256_HEX_RE),
    })
    .optional(),
  sourceFingerprint: archiveSourceFingerprintSchema.optional(),
  verifyDegraded: z.literal(true).optional(),
  verdict: verificationVerdictSchema.optional(),
  suspension: researchSuspensionSchema.extend({ suspendedAt: z.string().min(1) }).optional(),
  decision: z
    .object({
      cardChanged: z.boolean(),
      decidedAt: z.string().min(1),
      approvedDeviations: z.array(researchBriefDeviationSchema).optional(),
    })
    .optional(),
  savedAt: z.string().min(1),
});

export function buildArchiveSourceFingerprint(args: {
  artifacts: Record<string, unknown>;
  episodeId: string;
}): ResearchArchiveSourceFingerprint {
  return {
    sourceRevision: nativeChapterSourceRevision(args.artifacts, args.episodeId),
  };
}

function mergeApprovedDeviations(
  base?: readonly ResearchBriefDeviation[],
  extra?: readonly ResearchBriefDeviation[],
): ResearchBriefDeviation[] {
  const seen = new Set<string>();
  const out: ResearchBriefDeviation[] = [];
  for (const list of [base, extra]) {
    if (!list) continue;
    for (const item of list) {
      const k = `${item.scene_ref}\u0000${item.plan_says}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

function sameOperationRef(
  a: PiNativeOperationRef | undefined,
  b: PiNativeOperationRef | undefined,
): boolean {
  return Boolean(
    a &&
      b &&
      a.projectPath === b.projectPath &&
      a.sessionId === b.sessionId &&
      a.originalRequestId === b.originalRequestId,
  );
}

function archivedSourceOperation(source: unknown): PiNativeOperationRef | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const parsed = operationRefSchema.safeParse((source as { operation?: unknown }).operation);
  return parsed.success ? parsed.data : undefined;
}

export type SuspendedArchiveReuseDecision =
  | {
      reuse: true;
      path: 'native-proof' | 'source-fingerprint';
      brief: ResearchBrief;
      verdict: VerificationVerdict;
      approvedDeviations: ResearchBriefDeviation[];
    }
  | { reuse: false };

function isMatchingSuspensionAck(
  ack: AuthorPlanOverrideAck | undefined,
  episodeId: string | undefined,
): ack is AuthorPlanOverrideAck {
  return Boolean(
    episodeId &&
      ack &&
      ack.planOverrideAcknowledged === true &&
      ack.source === 'research-suspension' &&
      ack.episodeId === episodeId,
  );
}

function validateOverriddenCleanBrief(
  rawBrief: unknown,
  rawVerdict: unknown,
  ack: AuthorPlanOverrideAck,
  baseApproved: readonly ResearchBriefDeviation[] | undefined,
  allowAckInDeviationCheck: boolean,
): {
  brief: ResearchBrief;
  verdict: VerificationVerdict;
  approvedDeviations: ResearchBriefDeviation[];
} | null {
  const pv = verificationVerdictSchema.safeParse(rawVerdict);
  if (
    !pv.success ||
    pv.data.pass !== true ||
    pv.data.checklist?.contradictions_zero !== true ||
    pv.data.escalate === true ||
    pv.data.contradictionCategory === 'fact_error'
  )
    return null;
  const pb = researchBriefSchema.safeParse(rawBrief);
  if (!pb.success) return null;
  if (!canHonorAuthorPlanOverride(pb.data, { kind: 'pass', verdict: pv.data }, ack)) return null;
  const approvedDeviations = mergeApprovedDeviations(baseApproved, ack.approvedDeviations);
  if (
    findUnapprovedBlockingDeviations(
      pb.data.deviations,
      approvedDeviations,
      allowAckInDeviationCheck ? ack : undefined,
    ).length > 0
  )
    return null;
  return { brief: pb.data, verdict: pv.data, approvedDeviations };
}

/**
 * Fail-closed gate for reusing a verified prior research_brief on `research-suspension` override.
 * Native mode uses verified `native-proof` only; rejects drift, degraded verify, or unapproved deviations.
 */
export function evaluateSuspendedResearchArchiveReuse(args: {
  episodeId: string;
  briefHash: string;
  archived: {
    episodeId: string;
    briefHash: string;
    brief: ResearchBrief;
    source?: unknown;
    sourceFingerprint?: ResearchArchiveSourceFingerprint;
    verifyDegraded?: boolean;
    verdict?: VerificationVerdict;
    suspension?: ResearchSuspension & { suspendedAt: string };
  };
  sourceCurrent: boolean;
  retainedProof?: PiNativeResearchManifestProjection;
  planOverrideAck?: AuthorPlanOverrideAck;
  hasNativeOperation: boolean;
  currentOperation?: PiNativeOperationRef;
  currentSourceRevision: string;
  approvedDeviations?: readonly ResearchBriefDeviation[];
}): SuspendedArchiveReuseDecision {
  const { archived, planOverrideAck } = args;
  if (
    archived.episodeId !== args.episodeId ||
    archived.briefHash !== args.briefHash ||
    archived.verifyDegraded === true ||
    archived.suspension?.kind !== 'research_contradiction' ||
    !isMatchingSuspensionAck(planOverrideAck, args.episodeId)
  )
    return { reuse: false };

  let candidateBrief: unknown;
  let candidateVerdict: VerificationVerdict | undefined;
  let reusePath: 'native-proof' | 'source-fingerprint';
  if (
    args.sourceCurrent &&
    args.retainedProof?.disposition.coverage === 'verified' &&
    args.retainedProof.disposition.outcome === 'pass'
  ) {
    if (
      (args.hasNativeOperation || args.currentOperation !== undefined) &&
      !sameOperationRef(args.currentOperation, args.retainedProof.locator.operation)
    )
      return { reuse: false };
    const sourceOp = archivedSourceOperation(archived.source);
    if (sourceOp && !sameOperationRef(sourceOp, args.retainedProof.locator.operation))
      return { reuse: false };
    candidateBrief = args.retainedProof.brief;
    candidateVerdict = args.retainedProof.disposition.verdict;
    reusePath = 'native-proof';
  } else if (
    !args.hasNativeOperation &&
    archived.source === undefined &&
    archived.sourceFingerprint?.sourceRevision === args.currentSourceRevision
  ) {
    candidateBrief = archived.brief;
    candidateVerdict = archived.verdict ?? archived.suspension.evidence?.verdict;
    reusePath = 'source-fingerprint';
  } else {
    return { reuse: false };
  }

  const ok = validateOverriddenCleanBrief(
    candidateBrief,
    candidateVerdict,
    planOverrideAck,
    args.approvedDeviations,
    false,
  );
  return ok ? { reuse: true, path: reusePath, ...ok } : { reuse: false };
}

export type SameRunSuspendedReuseDecision =
  | {
      readonly reused: true;
      readonly brief: ResearchBrief;
      readonly verdict: VerificationVerdict;
      readonly approvedDeviations: ResearchBriefDeviation[];
      readonly priorMessages: SessionMessage[];
    }
  | { readonly reused: false; readonly reason: string };

/** Fail-closed same-run checkpoint reuse after author confirms `research-suspension` override. */
export function resolveSameRunSuspendedResearchReuse(args: {
  readonly runId: string;
  readonly episodeId: string | undefined;
  readonly briefHash: string;
  readonly artifacts: Record<string, unknown>;
  readonly planOverrideAck?: AuthorPlanOverrideAck;
  readonly hasNativeOperation: boolean;
  readonly currentOperation?: PiNativeOperationRef;
  readonly approvedDeviations?: readonly ResearchBriefDeviation[];
}): SameRunSuspendedReuseDecision {
  const deny = (reason: string): SameRunSuspendedReuseDecision => ({ reused: false, reason });
  const { planOverrideAck, episodeId } = args;
  if (!episodeId || !args.runId) return deny('missing_ids');
  if (!isMatchingSuspensionAck(planOverrideAck, episodeId))
    return deny('no_matching_suspension_override');
  const rawRb = args.artifacts['research_brief'];
  if (!rawRb || typeof rawRb !== 'object' || Array.isArray(rawRb))
    return deny('missing_research_brief');
  const rb = rawRb as Record<string, unknown>;
  if (rb.failed === true || rb.verifyDegraded === true || rb.degraded === true)
    return deny('research_brief_degraded_or_failed');
  if (rb.baselineRunId !== args.runId) return deny('run_id_mismatch');
  if (rb.briefHash !== args.briefHash) return deny('brief_hash_mismatch');
  if (rb.nativeSourceRevision !== nativeChapterSourceRevision(args.artifacts, episodeId))
    return deny('source_revision_mismatch');
  if (args.hasNativeOperation) {
    const op = operationRefSchema.safeParse(rb.nativeOperation);
    if (!op.success || !sameOperationRef(op.data, args.currentOperation))
      return deny('operation_mismatch');
  } else if (rb.nativeOperation !== undefined) return deny('native_operation_missing');
  const ok = validateOverriddenCleanBrief(
    rb.brief,
    rb.verdict,
    planOverrideAck,
    args.approvedDeviations,
    true,
  );
  if (!ok) return deny('brief_or_verdict_not_reusable');
  return {
    reused: true,
    ...ok,
    priorMessages: buildSuspendedReusePriorMessages(ok.brief, planOverrideAck),
  };
}

function buildSuspendedReusePriorMessages(
  brief: ResearchBrief,
  planOverrideAck: AuthorPlanOverrideAck,
): SessionMessage[] {
  return [
    {
      id: randomUUID(),
      role: 'user',
      content: [
        '【上轮已核实调查简报（作者确认放行后安全复用）】本章任务卡与磁盘档案真源均未变化，作者已明确认可规避方案并放行开写，跳过重复自查直接进入起草：',
        formatAuthorPlanOverridePhase1Notice(planOverrideAck),
        formatCompactPromptKv(brief),
      ].join('\n\n'),
      createdAt: Date.now(),
    },
  ];
}

export function resolveSuspendedArchiveReentry(args: {
  episodeId: string;
  briefHash: string;
  archived: {
    episodeId: string;
    briefHash: string;
    brief: ResearchBrief;
    source?: unknown;
    sourceFingerprint?: ResearchArchiveSourceFingerprint;
    verifyDegraded?: boolean;
    verdict?: VerificationVerdict;
    suspension: ResearchSuspension & { suspendedAt: string };
  };
  sourceCurrent: boolean;
  retainedProof?: PiNativeResearchManifestProjection;
  planOverrideAck?: AuthorPlanOverrideAck;
  artifacts: Record<string, unknown>;
  hasNativeOperation: boolean;
  currentOperation?: PiNativeOperationRef;
  approvedDeviations?: readonly ResearchBriefDeviation[];
  nowISO: () => string;
}): {
  decisionRecord: {
    cardChanged: boolean;
    decidedAt: string;
    approvedDeviations?: ResearchBriefDeviation[];
  };
  approvedDeviations?: readonly ResearchBriefDeviation[];
  reused?: {
    path: 'native-proof' | 'source-fingerprint';
    brief: ResearchBrief;
    verdict: VerificationVerdict;
    priorMessages: SessionMessage[];
  };
} {
  const cardChanged = args.archived.briefHash !== args.briefHash;
  const originalOperation = args.retainedProof?.locator.operation;
  const decision = evaluateSuspendedResearchArchiveReuse({
    episodeId: args.episodeId,
    briefHash: args.briefHash,
    archived: args.archived,
    sourceCurrent: args.sourceCurrent,
    retainedProof: args.retainedProof,
    planOverrideAck: args.planOverrideAck,
    hasNativeOperation: args.hasNativeOperation,
    currentOperation: args.currentOperation,
    currentSourceRevision: nativeChapterSourceRevision(args.artifacts, args.episodeId),
    approvedDeviations: args.approvedDeviations,
  });
  if (decision.reuse && args.planOverrideAck) {
    return {
      decisionRecord: {
        cardChanged: false,
        decidedAt: args.nowISO(),
        ...(decision.approvedDeviations.length > 0
          ? { approvedDeviations: decision.approvedDeviations }
          : {}),
      },
      approvedDeviations: decision.approvedDeviations,
      reused: {
        path: decision.path,
        brief: decision.brief,
        verdict: decision.verdict,
        priorMessages: buildSuspendedReusePriorMessages(decision.brief, args.planOverrideAck),
      },
    };
  }
  const hostVerifiedAckDeviations =
    args.planOverrideAck?.planOverrideAcknowledged === true &&
    args.planOverrideAck.episodeId === args.episodeId
      ? args.planOverrideAck.approvedDeviations
      : undefined;
  const hostVerifiedApproved = mergeApprovedDeviations(
    args.approvedDeviations,
    hostVerifiedAckDeviations,
  );
  const proofApproved =
    args.sourceCurrent && !cardChanged && sameOperationRef(args.currentOperation, originalOperation)
      ? args.retainedProof!.brief.deviations
      : [];
  const effectiveApproved = mergeApprovedDeviations(hostVerifiedApproved, proofApproved);
  return {
    decisionRecord: {
      cardChanged,
      decidedAt: args.nowISO(),
      ...(effectiveApproved.length > 0 ? { approvedDeviations: effectiveApproved } : {}),
    },
    ...(effectiveApproved.length > 0
      ? { approvedDeviations: effectiveApproved }
      : args.approvedDeviations !== undefined
        ? { approvedDeviations: args.approvedDeviations }
        : {}),
  };
}
