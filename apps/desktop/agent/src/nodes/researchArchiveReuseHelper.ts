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

/**
 * Fail-closed gate for reusing a verified prior research_brief when the author
 * explicitly overrides a `research_contradiction` suspension (`source: 'research-suspension'`).
 * Native operations MUST go exclusively through verified `native-proof` (never editable JSON
 * `source-fingerprint`). Rejects reuse immediately on any source drift, `cardChanged`, missing
 * override, `verifyDegraded`, `verify_exhausted`, `escalate`, `fact_error`, unapproved
 * blocking deviations, or cross-operation proof replay. Non-blocking `archive_issues` maintenance
 * reminders do NOT veto reuse when `verdict.pass === true && contradictions_zero === true && !escalate`.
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
  if (archived.episodeId !== args.episodeId) return { reuse: false };
  if (archived.briefHash !== args.briefHash) return { reuse: false };
  if (archived.verifyDegraded === true) return { reuse: false };
  if (archived.suspension?.kind !== 'research_contradiction') return { reuse: false };
  if (
    !planOverrideAck ||
    planOverrideAck.planOverrideAcknowledged !== true ||
    planOverrideAck.source !== 'research-suspension' ||
    planOverrideAck.episodeId !== args.episodeId
  ) {
    return { reuse: false };
  }

  let candidateBrief: unknown;
  let candidateVerdict: VerificationVerdict | undefined;
  let reusePath: 'native-proof' | 'source-fingerprint';

  if (
    args.sourceCurrent &&
    args.retainedProof &&
    args.retainedProof.disposition.coverage === 'verified' &&
    args.retainedProof.disposition.outcome === 'pass'
  ) {
    if (
      (args.hasNativeOperation || args.currentOperation !== undefined) &&
      !sameOperationRef(args.currentOperation, args.retainedProof.locator.operation)
    ) {
      return { reuse: false };
    }
    const sourceOp = archivedSourceOperation(archived.source);
    if (sourceOp && !sameOperationRef(sourceOp, args.retainedProof.locator.operation)) {
      return { reuse: false };
    }
    candidateBrief = args.retainedProof.brief;
    candidateVerdict = args.retainedProof.disposition.verdict;
    reusePath = 'native-proof';
  } else if (
    !args.hasNativeOperation &&
    archived.source === undefined &&
    archived.sourceFingerprint !== undefined
  ) {
    if (archived.sourceFingerprint.sourceRevision !== args.currentSourceRevision) {
      return { reuse: false };
    }
    candidateBrief = archived.brief;
    candidateVerdict = archived.verdict ?? archived.suspension.evidence?.verdict;
    reusePath = 'source-fingerprint';
  } else {
    return { reuse: false };
  }

  if (
    !candidateVerdict ||
    candidateVerdict.pass !== true ||
    candidateVerdict.checklist?.contradictions_zero !== true ||
    candidateVerdict.escalate === true ||
    candidateVerdict.contradictionCategory === 'fact_error'
  ) {
    return { reuse: false };
  }

  const parsed = researchBriefSchema.safeParse(candidateBrief);
  if (!parsed.success) return { reuse: false };
  if (
    !canHonorAuthorPlanOverride(
      parsed.data,
      { kind: 'pass', verdict: candidateVerdict },
      planOverrideAck,
    )
  ) {
    return { reuse: false };
  }

  const mergedApproved = mergeApprovedDeviations(
    args.approvedDeviations,
    planOverrideAck.approvedDeviations,
  );
  if (findUnapprovedBlockingDeviations(parsed.data.deviations, mergedApproved).length > 0) {
    return { reuse: false };
  }

  return {
    reuse: true,
    path: reusePath,
    brief: parsed.data,
    verdict: candidateVerdict,
    approvedDeviations: mergedApproved,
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
