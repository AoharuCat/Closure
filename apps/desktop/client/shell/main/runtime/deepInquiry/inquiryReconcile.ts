import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { TextRepetitionGuard } from '@closure/desktop-agent';
import {
  contradictionCategorySchema,
  contradictionDispositionSchema,
  inquiryAnchorRefSchema,
  type DeepInquiryRoleModels,
  type DeepInquiryRuntimeLimits,
  type InquiryEdgeView,
  type InquiryNodeView,
  type InquiryPathEntry,
  type InquiryPendingAuthorPrompt,
  type ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import { loadProject } from '../../sync';
import { normalizeInquiryPathKey } from '@closure/creative-domains/runtime/deepInquiry/livingGapTree';
import {
  DynamicRequestLeaseTracker,
  estimateTextTokens,
  extractStructuredJson,
  type InquiryModelDriver,
  type InquiryModelRole,
  type InquiryModelTraceContext,
  type LeaseBudgetCategory,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import type { DeepInquirySqliteStore } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

// ── Strict Zod Schemas for All Critical State Transitions (Zero Silent Template Fabrication) ──

export const planSubtaskItemSchema = z.object({
  title: z.string().trim().min(1),
  question: z.string().trim().min(1),
  sisterId: z.string().trim().min(1).optional(),
  sisterPersona: z.string().trim().min(1).optional(),
  anchorRef: inquiryAnchorRefSchema.optional(),
});

export const planSubtasksOutputSchema = z.object({
  subtasks: z.array(planSubtaskItemSchema).min(1),
  reframedQuestion: z
    .object({
      summary: z.string().trim().min(1),
      proposedQuestion: z.string().trim().min(1).optional(),
      reason: z.string().trim().min(1).optional(),
    })
    .optional(),
});
export type PlanSubtasksOutput = z.infer<typeof planSubtasksOutputSchema>;

const claimSchema = z.union([
  z.object({
    text: z.string().trim().min(1),
    sourceRef: z.string().trim().optional(),
  }),
  z
    .string()
    .trim()
    .min(1)
    .transform((text) => ({ text, sourceRef: undefined as string | undefined })),
]);

export const redTeamContradictionItemSchema = z.object({
  category: contradictionCategorySchema,
  severity: z.enum(['high', 'medium', 'low']).default('medium'),
  title: z.string().trim().min(1),
  claimA: claimSchema,
  claimB: claimSchema,
  nwmDomainHint: z
    .enum(['public_canon', 'character_belief', 'unspoken_subtext', 'author_hidden_truth'])
    .optional(),
  recommendedDisposition: contradictionDispositionSchema.optional(),
  touchesLockedCanon: z.boolean().optional(),
  lockedFieldKeys: z.array(z.string().trim().min(1)).optional(),
});

export const redTeamCritiqueOutputSchema = z.object({
  contradictions: z.array(redTeamContradictionItemSchema).default([]),
  reframedQuestion: z
    .object({
      summary: z.string().trim().min(1),
      proposedQuestion: z.string().trim().min(1).optional(),
      reason: z.string().trim().min(1).optional(),
    })
    .optional(),
});
export type RedTeamCritiqueOutput = z.infer<typeof redTeamCritiqueOutputSchema>;

export const nodeGapItemSchema = z.object({
  title: z.string().trim().min(1),
  question: z.string().trim().min(1),
  sisterId: z.string().trim().min(1).optional(),
  sisterPersona: z.string().trim().min(1).optional(),
  severity: z.enum(['high', 'medium', 'low']).optional(),
});

export const proposedPossibilitySchema = z.object({
  title: z.string().trim().min(1),
  question: z.string().trim().min(1),
  pathKey: z.string().trim().min(1).optional(),
  rebuttalToReason: z.string().trim().optional(),
  anchorRef: inquiryAnchorRefSchema.optional(),
  summary: z.string().trim().optional(),
  pros: z.array(z.string().trim().min(1)).optional(),
  cons: z.array(z.string().trim().min(1)).optional(),
  affectedChaptersHint: z.string().trim().optional(),
  recommended: z.boolean().optional(),
  touchesLockedCanon: z.boolean().optional(),
  lockedFieldKeys: z.array(z.string().trim().min(1)).optional(),
  reframesRootQuestion: z.boolean().optional(),
  dissolutionReason: z.string().trim().optional(),
});

export const divergenceOptionItemSchema = z.object({
  title: z.string().trim().min(1),
  summary: z.string().trim().default(''),
  pros: z.array(z.string().trim().min(1)).default([]),
  cons: z.array(z.string().trim().min(1)).default([]),
  affectedChaptersHint: z.string().trim().optional(),
  recommended: z.boolean().optional(),
});

export const divergenceAndGapsOutputSchema = z
  .object({
    gaps: z.array(nodeGapItemSchema).default([]),
    possibilities: z.array(proposedPossibilitySchema).default([]),
    options: z.array(divergenceOptionItemSchema).optional(),
    reframedQuestion: z
      .object({
        summary: z.string().trim().min(1),
        proposedQuestion: z.string().trim().min(1).optional(),
        reason: z.string().trim().min(1).optional(),
      })
      .optional(),
  })
  .refine(
    (v) =>
      v.gaps.length > 0 ||
      v.possibilities.length > 0 ||
      Array.isArray(v.options) ||
      v.reframedQuestion !== undefined,
    {
      message: '输出必须包含 gaps、possibilities、options 或 reframedQuestion 中的至少一个结构字段',
    },
  );
export type DivergenceAndGapsOutput = z.infer<typeof divergenceAndGapsOutputSchema>;

export const sandboxBranchesOutputSchema = z.object({
  branches: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        summary: z.string().trim().min(1),
        pros: z.array(z.string().trim().min(1)).default([]),
        cons: z.array(z.string().trim().min(1)).default([]),
        recommended: z.boolean().optional(),
        affectedChaptersHint: z.string().trim().optional(),
        actorSteps: z.array(z.record(z.string(), z.unknown())).optional(),
        factionClocks: z.array(z.record(z.string(), z.unknown())).optional(),
        causalRipples: z.array(z.record(z.string(), z.unknown())).optional(),
        simEdges: z.array(z.record(z.string(), z.unknown())).optional(),
      }),
    )
    .min(1),
});

export class InquirySchemaValidationError extends Error {
  readonly stage: string;
  readonly attempts: number;
  readonly diagnostics: string;
  readonly lastRawOutput: string;

  constructor(input: {
    readonly stage: string;
    readonly attempts: number;
    readonly diagnostics: string;
    readonly lastRawOutput: string;
  }) {
    super(
      `[schema-validation-failed:${input.stage}] 经过 ${input.attempts} 次校验/自修仍未产出合法结构化 JSON：${input.diagnostics}`,
    );
    this.name = 'InquirySchemaValidationError';
    this.stage = input.stage;
    this.attempts = input.attempts;
    this.diagnostics = input.diagnostics;
    this.lastRawOutput = input.lastRawOutput;
  }
}

export class InquiryBudgetExhaustedError extends Error {
  readonly leasedTokens: number;
  readonly settledTokens: number;

  constructor(leasedTokens: number, settledTokens: number) {
    super(`budget-soft-ceiling-reached (settled=${settledTokens}, requested=${leasedTokens})`);
    this.name = 'InquiryBudgetExhaustedError';
    this.leasedTokens = leasedTokens;
    this.settledTokens = settledTokens;
  }
}

export interface CompleteWithStrictSchemaInput<T extends z.ZodTypeAny> {
  readonly stage: string;
  readonly schema: T;
  readonly driver: InquiryModelDriver;
  readonly projectPath: string;
  readonly runId: string;
  readonly role: InquiryModelRole;
  readonly leaseCategory?: LeaseBudgetCategory;
  readonly traceContext?: InquiryModelTraceContext;
  readonly roleModels?: DeepInquiryRoleModels;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxOutputTokens?: number;
  readonly requestedLeaseOutputTokens?: number;
  readonly leaseTracker: DynamicRequestLeaseTracker;
  readonly store: DeepInquirySqliteStore;
  readonly signal?: AbortSignal;
  readonly retryTargetId?: string;
  readonly onRetry?: (event: ModelRetryStatusEvent) => void;
  /** Optional per-node TextRepetitionGuard (isolated per node; defaults to fresh stage-local guard). */
  readonly textRepetitionGuard?: TextRepetitionGuard;
  readonly maxRepairAttempts?: number;
}

export interface CompleteWithStrictSchemaResult<TOutput> {
  readonly data: TOutput;
  readonly rawText: string;
  readonly attempts: number;
  readonly totalTokens: number;
}

function formatZodIssues(err: z.ZodError): string {
  return err.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
}

function defaultCategoryForRole(role: InquiryModelRole): LeaseBudgetCategory {
  if (role === 'coordinator') return 'leader';
  if (role === 'review') return 'red_team';
  return 'sister';
}

/**
 * Strictly validates critical DAG state transitions against a Zod schema.
 * Uses category-aware `leaseTracker.reserve(...)`, propagates `traceContext`,
 * checks valid Zod schema BEFORE `TextRepetitionGuard` (so valid structured JSON
 * is never false-killed during self-repair or concurrent node execution), and
 * feeds exact diagnostics back for up to `maxRepairAttempts` (default 2) self-repairs.
 */
export async function completeWithStrictSchema<TSchema extends z.ZodTypeAny>(
  input: CompleteWithStrictSchemaInput<TSchema>,
): Promise<CompleteWithStrictSchemaResult<z.infer<TSchema>>> {
  const maxRepairs = Math.max(0, Math.min(2, input.maxRepairAttempts ?? 2));
  const category: LeaseBudgetCategory = input.leaseCategory ?? defaultCategoryForRole(input.role);
  const localRepetitionGuard = input.textRepetitionGuard ?? new TextRepetitionGuard();
  let currentPrompt = input.userPrompt;
  let lastRawText = '';
  let lastDiagnostics = 'empty-response';
  let cumulativeTokens = 0;

  for (let attempt = 1; attempt <= 1 + maxRepairs; attempt += 1) {
    const reservation = input.leaseTracker.reserve({
      category,
      estimatedInputTokens: estimateTextTokens(`${input.systemPrompt}\n${currentPrompt}`),
      requestedMaxOutputTokens: input.requestedLeaseOutputTokens ?? 1600,
    });
    if (!reservation.ok) {
      throw new InquiryBudgetExhaustedError(reservation.leasedTokens, reservation.settledTokens);
    }

    let rawText = '';
    try {
      const res = await input.driver.complete({
        projectPath: input.projectPath,
        role: input.role,
        roleModels: input.roleModels,
        systemPrompt: input.systemPrompt,
        userPrompt: currentPrompt,
        maxOutputTokens: input.maxOutputTokens ?? 6144,
        signal: input.signal,
        retryTargetId: input.retryTargetId,
        onRetry: input.onRetry,
        leaseCategory: category,
        traceContext: {
          runId: input.runId,
          ...(input.retryTargetId ? { nodeId: input.retryTargetId } : {}),
          ...input.traceContext,
          idempotencyKey:
            input.traceContext?.idempotencyKey ??
            `${input.runId}:${input.stage}:attempt-${attempt}`,
        },
      });
      const snap = input.leaseTracker.settle(reservation.leaseId, res.totalTokens, category);
      cumulativeTokens += res.totalTokens;
      if (input.store.isOpen()) {
        input.store.updateRun(input.runId, {
          tokensSettled: snap.settledTokens,
          leaseHealth: snap.leaseHealth,
        });
      }
      rawText = res.text;
      lastRawText = rawText;
    } catch (err) {
      input.leaseTracker.releaseWithoutCharge(reservation.leaseId);
      throw err;
    }

    // Validate structured JSON FIRST so valid schema outputs are NEVER false-killed by TextRepetitionGuard.
    const extracted = extractStructuredJson<unknown>(rawText);
    if (extracted !== undefined && extracted !== null) {
      const parsed = input.schema.safeParse(extracted);
      if (parsed.success) {
        return {
          data: parsed.data,
          rawText,
          attempts: attempt,
          totalTokens: cumulativeTokens,
        };
      }
      lastDiagnostics = formatZodIssues(parsed.error);
    } else {
      lastDiagnostics = '未能解析出有效 JSON 对象（输出非合法 JSON 或缺少大括号结构）';
    }

    // Only apply per-node/stage TextRepetitionGuard on invalid/unstructured outputs to break degenerate prose loops.
    const repVerdict = localRepetitionGuard.check(rawText);
    if (repVerdict.status === 'repetition_detected') {
      lastDiagnostics = `${lastDiagnostics}; ${repVerdict.message ?? 'text-repetition-detected'}`;
      if (attempt <= maxRepairs) {
        currentPrompt = [
          input.userPrompt,
          '',
          `【病理守卫提醒】上一次输出未通过校验且触发复读检测（${lastDiagnostics}）。请停止重复，直接输出紧凑合法的 JSON 对象，不要夹带多余解释。`,
        ].join('\n');
        continue;
      }
      break;
    }

    if (attempt <= maxRepairs) {
      currentPrompt = [
        input.userPrompt,
        '',
        `【结构化校验自修 · 第 ${attempt}/${maxRepairs} 次】你上一次的输出未通过严格 Schema 校验：`,
        `- 错误诊断：${lastDiagnostics}`,
        `- 上次原始输出片段：${rawText.slice(0, 600)}`,
        '请严格按照系统提示规定的 JSON 结构原地修正并仅输出合法的 ```json 代码块，严禁省略必填字段或输出空模板。',
      ].join('\n');
    }
  }

  throw new InquirySchemaValidationError({
    stage: input.stage,
    attempts: 1 + maxRepairs,
    diagnostics: lastDiagnostics,
    lastRawOutput: lastRawText.slice(0, 800),
  });
}

// ── Project `field_metadata.locked` Reader (Pure Read-Only) ──

export function readLockedProjectFieldKeys(projectRoot: string): Set<string> {
  const locked = new Set<string>();
  try {
    const doc = loadProject(projectRoot) as { field_metadata?: Record<string, unknown> } | null;
    const meta = doc?.field_metadata;
    if (!meta || typeof meta !== 'object') return locked;
    for (const [key, entry] of Object.entries(meta)) {
      if (entry && typeof entry === 'object' && (entry as { locked?: unknown }).locked === true) {
        locked.add(key);
      }
    }
  } catch {
    // Pure read-only best-effort; missing project.yaml yields empty locked set.
  }
  return locked;
}

// ── Cross-Level `_reconcile`: Dedup, Rejection Ledger Guard, Multi-Parent Join & Soft Limits ──

export interface ProposedPossibilityCandidate {
  readonly parentNodeId: string;
  readonly parentDepth: number;
  readonly parentUserInstructions: readonly string[];
  readonly title: string;
  readonly question: string;
  readonly pathKey?: string;
  readonly rebuttalToReason?: string;
  readonly anchorRef?: { domain: string; entityId?: string; label: string };
  readonly summary?: string;
  readonly touchesLockedCanon?: boolean;
  readonly lockedFieldKeys?: readonly string[];
  readonly reframesRootQuestion?: boolean;
  readonly dissolutionReason?: string;
}

export interface ReconcilePossibilitiesResult {
  readonly createdNodes: InquiryNodeView[];
  readonly mergedJoinNodes: InquiryNodeView[];
  readonly suspendedForAuthorNodes: InquiryNodeView[];
  readonly blockedRejected: Array<{
    readonly pathKey: string;
    readonly topic: string;
    readonly rejectedReason: string;
  }>;
  readonly deduplicated: Array<{ readonly pathKey: string; readonly existingNodeId: string }>;
  readonly deferredByLimits: InquiryPathEntry[];
  readonly hitSoftLimit: boolean;
}

function dedupeList(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const t = item.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function isNodeMarkedCompleted(node: InquiryNodeView): boolean {
  return node.lifecycleState ? node.lifecycleState === 'completed' : node.status === 'completed';
}

/**
 * Returns true if adding directed edge `incomingParentId -> targetNodeId` would introduce
 * a self-loop or cycle (i.e. `incomingParentId === targetNodeId` or `incomingParentId` is
 * already reachable as a descendant of `targetNodeId`).
 */
function wouldCreateDagCycle(
  targetNodeId: string,
  incomingParentId: string,
  nodes: readonly InquiryNodeView[],
  edges: readonly InquiryEdgeView[],
): boolean {
  if (targetNodeId === incomingParentId) return true;
  const childrenMap = new Map<string, Set<string>>();
  const addLink = (fromId: string, toId: string) => {
    let set = childrenMap.get(fromId);
    if (!set) {
      set = new Set<string>();
      childrenMap.set(fromId, set);
    }
    set.add(toId);
  };
  for (const e of edges) addLink(e.fromNodeId, e.toNodeId);
  for (const n of nodes) {
    for (const pid of n.parentNodeIds ?? []) addLink(pid, n.nodeId);
  }
  const visited = new Set<string>([targetNodeId]);
  const queue = [targetNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const kids = childrenMap.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (kid === incomingParentId) return true;
      if (!visited.has(kid)) {
        visited.add(kid);
        queue.push(kid);
      }
    }
  }
  return false;
}

function buildMandatoryBranchPrompt(input: {
  readonly title: string;
  readonly question: string;
  readonly childDepth: number;
  readonly isJoin: boolean;
  readonly parentCount: number;
  readonly reframesRootQuestion: boolean;
  readonly dissolutionReason?: string;
  readonly hitsLockedCanon: boolean;
  readonly matchedLockedFields: readonly string[];
  readonly candidateLockedFields: readonly string[];
  readonly executionMode: DeepInquiryRuntimeLimits['executionMode'];
  readonly nowMs: number;
}): InquiryPendingAuthorPrompt | undefined {
  if (input.reframesRootQuestion) {
    return {
      kind: 'reframe',
      summary:
        input.dissolutionReason ||
        `子分支「${input.title}」将重塑或动摇原始根问题前提，需作者确认是否按新前提推进。`,
      candidateImpact: `可能改写根议题方向：${input.question.slice(0, 160)}`,
      createdAtMs: input.nowMs,
    };
  }
  if (input.hitsLockedCanon) {
    return {
      kind: 'locked_canon',
      summary: `子分支「${input.title}」涉及已锁定核心设定（${input.matchedLockedFields.join('、') || 'field_metadata.locked'}），严禁静默改写，请作者拍板授权或否决。`,
      lockedFieldKeys:
        input.matchedLockedFields.length > 0
          ? [...input.matchedLockedFields]
          : [...input.candidateLockedFields],
      candidateImpact: input.question.slice(0, 160),
      createdAtMs: input.nowMs,
    };
  }
  if (input.executionMode === 'guided_per_level' || input.executionMode === 'step_approval') {
    return {
      kind: 'level_approval',
      summary: `逐层审批模式：已派生第 ${input.childDepth} 层新分支「${input.title}」${input.isJoin ? `（多父汇聚 Join×${input.parentCount}）` : ''}，请确认放行、剪枝或切换全自动推进。`,
      candidateImpact: input.question.slice(0, 160),
      createdAtMs: input.nowMs,
    };
  }
  return undefined;
}

function computeTopicNodeCount(nodes: readonly InquiryNodeView[]): number {
  return nodes.filter(
    (n) => n.lifecycleState !== 'cancelled' && n.kind !== 'report' && n.kind !== 'decision',
  ).length;
}

export function reconcileProposedPossibilities(input: {
  readonly store: DeepInquirySqliteStore;
  readonly runId: string;
  readonly proposals: readonly ProposedPossibilityCandidate[];
  readonly limits: DeepInquiryRuntimeLimits;
  readonly projectLockedFieldKeys: ReadonlySet<string>;
  readonly nowMs?: number;
}): ReconcilePossibilitiesResult {
  const nowMs = input.nowMs ?? Date.now();
  const runUserInstructions = input.store.getRunUserInstructions(input.runId);
  const createdNodes: InquiryNodeView[] = [];
  const mergedJoinNodes: InquiryNodeView[] = [];
  const suspendedForAuthorNodes: InquiryNodeView[] = [];
  const blockedRejected: Array<{ pathKey: string; topic: string; rejectedReason: string }> = [];
  const deduplicated: Array<{ pathKey: string; existingNodeId: string }> = [];
  const deferredByLimits: InquiryPathEntry[] = [];
  let hitSoftLimit = false;

  if (input.proposals.length === 0) {
    return {
      createdNodes,
      mergedJoinNodes,
      suspendedForAuthorNodes,
      blockedRejected,
      deduplicated,
      deferredByLimits,
      hitSoftLimit,
    };
  }

  // 1. Group proposals by canonical `pathKey` so multiple parents converging on one topic merge into a Multi-Parent Join node!
  interface GroupedCandidate {
    readonly pathKey: string;
    title: string;
    question: string;
    parentNodeIds: string[];
    maxParentDepth: number;
    inheritedInstructions: string[];
    rebuttalToReason?: string;
    anchorRef?: { domain: string; entityId?: string; label: string };
    summary?: string;
    touchesLockedCanon: boolean;
    lockedFieldKeys: string[];
    reframesRootQuestion: boolean;
    dissolutionReason?: string;
  }

  const grouped = new Map<string, GroupedCandidate>();
  for (const prop of input.proposals) {
    const pathKey = normalizeInquiryPathKey(prop.pathKey || prop.title);
    const existing = grouped.get(pathKey);
    if (!existing) {
      grouped.set(pathKey, {
        pathKey,
        title: prop.title.trim(),
        question: prop.question.trim(),
        parentNodeIds: [prop.parentNodeId],
        maxParentDepth: prop.parentDepth,
        inheritedInstructions: dedupeList([...runUserInstructions, ...prop.parentUserInstructions]),
        ...(prop.rebuttalToReason?.trim()
          ? { rebuttalToReason: prop.rebuttalToReason.trim() }
          : {}),
        ...(prop.anchorRef ? { anchorRef: prop.anchorRef } : {}),
        ...(prop.summary?.trim() ? { summary: prop.summary.trim() } : {}),
        touchesLockedCanon: Boolean(prop.touchesLockedCanon),
        lockedFieldKeys: [...(prop.lockedFieldKeys ?? [])],
        reframesRootQuestion: Boolean(prop.reframesRootQuestion || prop.dissolutionReason),
        ...(prop.dissolutionReason?.trim()
          ? { dissolutionReason: prop.dissolutionReason.trim() }
          : {}),
      });
    } else {
      if (!existing.parentNodeIds.includes(prop.parentNodeId)) {
        existing.parentNodeIds.push(prop.parentNodeId);
      }
      if (prop.parentDepth > existing.maxParentDepth) {
        existing.maxParentDepth = prop.parentDepth;
      }
      existing.inheritedInstructions = dedupeList([
        ...existing.inheritedInstructions,
        ...prop.parentUserInstructions,
      ]);
      if (!existing.rebuttalToReason && prop.rebuttalToReason?.trim()) {
        existing.rebuttalToReason = prop.rebuttalToReason.trim();
      }
      if (!existing.anchorRef && prop.anchorRef) {
        existing.anchorRef = prop.anchorRef;
      }
      if (prop.touchesLockedCanon) existing.touchesLockedCanon = true;
      if (prop.lockedFieldKeys?.length) {
        existing.lockedFieldKeys = dedupeList([
          ...existing.lockedFieldKeys,
          ...prop.lockedFieldKeys,
        ]);
      }
      if (prop.reframesRootQuestion || prop.dissolutionReason) {
        existing.reframesRootQuestion = true;
        if (!existing.dissolutionReason && prop.dissolutionReason?.trim()) {
          existing.dissolutionReason = prop.dissolutionReason.trim();
        }
      }
    }
  }

  let currentNodes = input.store.listNodes(input.runId);
  let currentEdges = input.store.listEdges(input.runId);
  let activeTopicCount = computeTopicNodeCount(currentNodes);

  for (const cand of grouped.values()) {
    // 2. Rejection ledger gate: block re-proposing any `rejected_with_reason` path unless explicit rebuttal is supplied!
    const rejectCheck = input.store.isRejectedPathWithoutRebuttal(
      input.runId,
      cand.pathKey,
      cand.rebuttalToReason,
    );
    if (rejectCheck.blocked) {
      blockedRejected.push({
        pathKey: cand.pathKey,
        topic: cand.title,
        rejectedReason: rejectCheck.matchedEntry?.reason ?? '此前已被作者/系统否决',
      });
      continue;
    }

    const matchedLockedFields = cand.lockedFieldKeys.filter((k) =>
      input.projectLockedFieldKeys.has(k),
    );
    const hitsLockedCanon = cand.touchesLockedCanon || matchedLockedFields.length > 0;
    const reopenedAuthorConstraint = rejectCheck.matchedEntry?.authorConstraint?.trim();
    const inheritedWithRebuttal = dedupeList([
      ...cand.inheritedInstructions,
      ...(reopenedAuthorConstraint ? [reopenedAuthorConstraint] : []),
      ...(cand.rebuttalToReason ? [`重开拒否分支反驳理由：${cand.rebuttalToReason}`] : []),
    ]);

    // 3. Cross-level dedup / late multi-parent Join against existing active/completed nodes
    //    (skip `cancelled` and `failed` nodes so new parents NEVER hang onto dead failed nodes!)
    const existingNode = currentNodes.find(
      (n) =>
        n.lifecycleState !== 'cancelled' &&
        n.lifecycleState !== 'failed' &&
        n.status !== 'error' &&
        (n.pathKey === cand.pathKey || normalizeInquiryPathKey(n.title) === cand.pathKey),
    );
    if (existingNode) {
      if (isNodeMarkedCompleted(existingNode)) {
        deduplicated.push({ pathKey: cand.pathKey, existingNodeId: existingNode.nodeId });
        continue;
      }

      // Cycle prevention (self-loop & reachability check) before adding any incoming parent edge
      const safeIncomingParents = cand.parentNodeIds.filter(
        (pid) => !wouldCreateDagCycle(existingNode.nodeId, pid, currentNodes, currentEdges),
      );
      if (safeIncomingParents.length === 0) {
        deduplicated.push({ pathKey: cand.pathKey, existingNodeId: existingNode.nodeId });
        continue;
      }

      // Depth recomputation & maxDepth guard (prevent depth inversion & maxDepth bypass)
      const existingDepth = existingNode.realDepth ?? existingNode.depth ?? 0;
      const incomingMaxParentDepth = Math.max(
        ...safeIncomingParents.map((pid) => {
          const p = currentNodes.find((n) => n.nodeId === pid);
          return p ? (p.realDepth ?? p.depth ?? 0) : cand.maxParentDepth;
        }),
      );
      const nextRealDepth = Math.max(existingDepth, incomingMaxParentDepth + 1);
      if (nextRealDepth > input.limits.maxDepth) {
        hitSoftLimit = true;
        const deferred = input.store.upsertInquiryPath({
          runId: input.runId,
          pathKey: `${cand.pathKey}-depth-${nextRealDepth}`,
          topic: cand.title,
          kind: 'possibility',
          status: 'deferred',
          reason: `limit_reached:maxDepth(${nextRealDepth}>${input.limits.maxDepth})|parents=${safeIncomingParents.join(',')}|q=${cand.question.slice(0, 220)}`,
          updatedAtMs: nowMs,
        });
        deferredByLimits.push(deferred);
        continue;
      }

      const mergedParents = dedupeList([
        ...(existingNode.parentNodeIds ?? []),
        ...safeIncomingParents,
      ]);
      const isJoin = mergedParents.length > 1;
      const mergedInstructions = dedupeList([
        ...(existingNode.userInstructions ?? []),
        ...inheritedWithRebuttal,
      ]);
      let updated = input.store.upsertNode({
        ...existingNode,
        kind: isJoin ? 'join_merge' : existingNode.kind,
        nodeKind: isJoin ? 'join' : (existingNode.nodeKind ?? 'possibility'),
        depth: nextRealDepth,
        realDepth: nextRealDepth,
        parentNodeIds: mergedParents,
        userInstructions: mergedInstructions,
        updatedAtMs: nowMs,
      });
      for (const pid of safeIncomingParents) {
        input.store.insertEdge(input.runId, {
          fromNodeId: pid,
          toNodeId: existingNode.nodeId,
          edgeKind: isJoin ? 'join' : 'fork',
        });
      }

      // Late-arriving branch carrying reframe / locked_canon MUST still enforce mandatory author suspension!
      if ((cand.reframesRootQuestion || hitsLockedCanon) && !updated.canonicalRuling) {
        const latePrompt = buildMandatoryBranchPrompt({
          title: cand.title,
          question: cand.question,
          childDepth: nextRealDepth,
          isJoin,
          parentCount: mergedParents.length,
          reframesRootQuestion: cand.reframesRootQuestion,
          dissolutionReason: cand.dissolutionReason,
          hitsLockedCanon,
          matchedLockedFields,
          candidateLockedFields: cand.lockedFieldKeys,
          executionMode: 'autonomous',
          nowMs,
        });
        if (latePrompt) {
          const suspended = input.store.suspendBranchForAuthor(
            input.runId,
            existingNode.nodeId,
            latePrompt,
            nowMs,
          );
          if (suspended.node) {
            updated = suspended.node;
            suspendedForAuthorNodes.push(suspended.node);
          }
        }
      }

      if (isJoin) {
        mergedJoinNodes.push(updated);
      } else {
        deduplicated.push({ pathKey: cand.pathKey, existingNodeId: existingNode.nodeId });
      }
      currentNodes = input.store.listNodes(input.runId);
      currentEdges = input.store.listEdges(input.runId);
      continue;
    }

    // 4. Soft limits check (`maxDepth` / `maxNodes`): NEVER silently drop — defer into `inquiry_paths`!
    const childDepth = cand.maxParentDepth + 1;
    if (childDepth > input.limits.maxDepth || activeTopicCount >= input.limits.maxNodes) {
      hitSoftLimit = true;
      const limitTag =
        childDepth > input.limits.maxDepth
          ? `limit_reached:maxDepth(${childDepth}>${input.limits.maxDepth})`
          : `limit_reached:maxNodes(${activeTopicCount}>=${input.limits.maxNodes})`;
      const deferred = input.store.upsertInquiryPath({
        runId: input.runId,
        pathKey: cand.pathKey,
        topic: cand.title,
        kind: 'possibility',
        status: 'deferred',
        reason: `${limitTag}|parents=${cand.parentNodeIds.join(',')}|q=${cand.question.slice(0, 220)}`,
        updatedAtMs: nowMs,
      });
      deferredByLimits.push(deferred);
      continue;
    }

    // 5. Create new child node (single-parent `possibility` or multi-parent `join`)
    const isJoin = cand.parentNodeIds.length > 1;
    const nodeKind = isJoin ? 'join' : 'possibility';
    const nodeId = `node-${nodeKind}-d${childDepth}-${randomUUID().slice(0, 6)}`;

    let created = input.store.upsertNode(
      {
        nodeId,
        runId: input.runId,
        kind: isJoin ? 'join_merge' : 'fork_branch',
        depth: childDepth,
        realDepth: childDepth,
        nodeKind,
        lifecycleState: 'planning',
        status: 'pending',
        title: cand.title,
        question: cand.question,
        coveredByCardIds: [],
        coverageStatus: 'gap',
        parentNodeIds: cand.parentNodeIds,
        blockedByNodeIds: [],
        ...(cand.anchorRef ? { anchorRef: cand.anchorRef } : {}),
        userInstructions: inheritedWithRebuttal,
        pathKey: cand.pathKey,
        ...(cand.summary ? { summaryExcerpt: cand.summary.slice(0, 180) } : {}),
        updatedAtMs: nowMs,
      },
      currentNodes.length,
    );

    for (const pid of cand.parentNodeIds) {
      input.store.insertEdge(input.runId, {
        fromNodeId: pid,
        toNodeId: nodeId,
        edgeKind: isJoin ? 'join' : 'fork',
      });
    }

    input.store.upsertInquiryPath({
      runId: input.runId,
      pathKey: cand.pathKey,
      topic: cand.title,
      kind: 'possibility',
      status: 'active',
      ...(cand.rebuttalToReason ? { reason: `带反驳理由重开：${cand.rebuttalToReason}` } : {}),
      ...(reopenedAuthorConstraint ? { authorConstraint: reopenedAuthorConstraint } : {}),
      nodeId,
      updatedAtMs: nowMs,
    });

    // 6. Mandatory single-branch author suspension check (even in `autonomous` mode for reframe / locked canon!)
    const mandatoryPrompt = buildMandatoryBranchPrompt({
      title: cand.title,
      question: cand.question,
      childDepth,
      isJoin,
      parentCount: cand.parentNodeIds.length,
      reframesRootQuestion: cand.reframesRootQuestion,
      dissolutionReason: cand.dissolutionReason,
      hitsLockedCanon,
      matchedLockedFields,
      candidateLockedFields: cand.lockedFieldKeys,
      executionMode: input.limits.executionMode,
      nowMs,
    });

    if (mandatoryPrompt) {
      const suspended = input.store.suspendBranchForAuthor(
        input.runId,
        nodeId,
        mandatoryPrompt,
        nowMs,
      );
      if (suspended.node) {
        created = suspended.node;
        suspendedForAuthorNodes.push(suspended.node);
      }
    }

    createdNodes.push(created);
    if (isJoin) mergedJoinNodes.push(created);
    activeTopicCount += 1;
    currentNodes = input.store.listNodes(input.runId);
    currentEdges = input.store.listEdges(input.runId);
  }

  return {
    createdNodes,
    mergedJoinNodes,
    suspendedForAuthorNodes,
    blockedRejected,
    deduplicated,
    deferredByLimits,
    hitSoftLimit,
  };
}

/**
 * Re-activates `inquiry_paths(status='deferred')` entries that were previously
 * postponed due to `limit_reached` when the author/Leader raises `maxDepth` or `maxNodes`.
 */
export function promoteDeferredPathsAfterLimitIncrease(input: {
  readonly store: DeepInquirySqliteStore;
  readonly runId: string;
  readonly limits: DeepInquiryRuntimeLimits;
  readonly projectLockedFieldKeys: ReadonlySet<string>;
  readonly nowMs?: number;
}): InquiryNodeView[] {
  const deferred = input.store
    .listInquiryPaths(input.runId, { status: 'deferred' })
    .filter((p) => p.reason?.startsWith('limit_reached'));
  if (deferred.length === 0) return [];

  const allNodes = input.store.listNodes(input.runId);
  const proposals: ProposedPossibilityCandidate[] = [];

  for (const entry of deferred) {
    const reason = entry.reason ?? '';
    const parentsMatch = /\|parents=([^|]+)/.exec(reason);
    const qMatch = /\|q=([\s\S]+)$/.exec(reason);
    const rawParentIds = parentsMatch?.[1]
      ? parentsMatch[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const validParents = rawParentIds
      .map((pid) => allNodes.find((n) => n.nodeId === pid))
      .filter((n): n is InquiryNodeView => Boolean(n));
    const fallbackParent =
      validParents[0] ?? allNodes.find((n) => (n.realDepth ?? n.depth) === 0) ?? allNodes[0];
    if (!fallbackParent) continue;

    const parentList = validParents.length > 0 ? validParents : [fallbackParent];
    const maxParentDepth = Math.max(...parentList.map((p) => p.realDepth ?? p.depth));
    if (maxParentDepth + 1 > input.limits.maxDepth) continue;

    const question = qMatch?.[1]?.trim() || entry.topic;
    for (const parent of parentList) {
      proposals.push({
        parentNodeId: parent.nodeId,
        parentDepth: parent.realDepth ?? parent.depth,
        parentUserInstructions: parent.userInstructions ?? [],
        title: entry.topic,
        question,
        pathKey: entry.pathKey,
      });
    }
  }

  if (proposals.length === 0) return [];
  const res = reconcileProposedPossibilities({
    store: input.store,
    runId: input.runId,
    proposals,
    limits: input.limits,
    projectLockedFieldKeys: input.projectLockedFieldKeys,
    nowMs: input.nowMs,
  });
  return res.createdNodes;
}
