import { z } from 'zod';
import {
  detectConservativeRatingScope,
  hindsightDomainSchema,
  hindsightRatingScopeSchema,
  hindsightScopeSchema,
  type AuthorOpinionReceiptPill,
  type CompiledAuthorOpinionsBlock,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightMentalModel,
  type HindsightMentalModelKey,
  type HindsightPromoteScopeResult,
  type HindsightRatingScope,
  type HindsightRecalledUnit,
  type HindsightRetractResult,
  type HindsightScope,
} from '@closure/shared-contracts';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  SecurityMiddlewareError,
  isAuthorizedDirectWriteMode,
  type SessionPermissionMode,
} from '@closure/shell-core/security/securityAndScopeMiddleware';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import {
  HindsightDualTrackViolationError,
  acquireProjectHindsightDbForRead,
  compileEffectiveAuthorOpinionsBlock,
  promoteScopeAndReflect,
  recallHindsightMemories,
  reflectHindsightMentalModels,
  retainHindsightMemory,
  retractHindsightMemory,
  rowToMemoryUnit,
} from '@closure/storage-engine/runtime/hindsight';

const recordAuthorOpinionToolArgsSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('retain'),
    content: z.string().trim().min(1).max(2000),
    positiveReplacement: z.string().trim().min(1).max(500).nullable().optional(),
    domain: hindsightDomainSchema.default('prose_style'),
    scope: hindsightScopeSchema.default('project'),
    ratingScope: hindsightRatingScopeSchema.optional(),
    chapterId: z.string().trim().min(1).nullable().optional(),
    entityRefs: z.array(z.string().trim().min(1)).max(16).optional(),
    canonicalKey: z.string().trim().min(1).max(160).optional(),
    locked: z.boolean().optional(),
    asDirective: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('retract'),
    unitId: z.string().trim().min(1).optional(),
    directiveId: z.string().trim().min(1).optional(),
    reason: z.string().trim().max(500).optional(),
    recordAntiRelearnTombstone: z.boolean().optional(),
    restoreSupersededId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal('promote_scope'),
    unitId: z.string().trim().min(1),
    targetScope: hindsightScopeSchema,
    chapterId: z.string().trim().min(1).nullable().optional(),
  }),
]);

export type RecordAuthorOpinionToolArgs = z.input<typeof recordAuthorOpinionToolArgsSchema>;

export interface RecordAuthorOpinionToolContext {
  readonly permissionMode?: SessionPermissionMode;
  readonly chapterId?: string | null;
  readonly readContext?: unknown;
  readonly sessionId?: string;
  readonly globalDbPath?: string;
  readonly senderEvent?: { readonly sender?: { readonly id?: number } } | null;
}

export interface RecordAuthorOpinionToolResult {
  readonly ok: true;
  readonly action: 'retain' | 'retract' | 'promote_scope';
  readonly receiptPill: AuthorOpinionReceiptPill;
  readonly supersededUnitIds?: string[];
  readonly rebuiltModels: HindsightMentalModelKey[];
  readonly retractResult?: HindsightRetractResult;
  readonly promoteResult?: HindsightPromoteScopeResult;
}

export interface HindsightReadFacadeQueryOptions {
  readonly allowAdult: boolean;
  readonly domain?: HindsightDomain | readonly HindsightDomain[];
  readonly query?: string;
  readonly chapterId?: string | null;
  readonly readContext?: unknown;
  readonly presentEntityIds?: readonly string[];
  readonly topK?: number;
  readonly maxChars?: number;
  readonly includeGlobal?: boolean;
  readonly globalDbPath?: string;
}

export interface SelfEvolutionLedgerSummaryItem {
  readonly unitId: string;
  readonly canonicalKey: string;
  readonly domain: HindsightDomain;
  readonly ratingScope: HindsightRatingScope;
  readonly content: string;
  readonly proofCount: number;
  readonly avgCounterfactualDelta: number | null;
  readonly status: 'active' | 'superseded' | 'retracted';
  readonly locked: boolean;
  readonly updatedAtMs: number;
}

export interface HindsightReadFacadeSummary {
  readonly sandboxShortCircuited: boolean;
  readonly effectiveAllowAdult: boolean;
  readonly hasHindsightData: boolean;
  readonly compiledBlock: CompiledAuthorOpinionsBlock;
  readonly directives: HindsightDirective[];
  readonly mentalModels: HindsightMentalModel[];
  readonly recalledUnits: HindsightRecalledUnit[];
  readonly selfEvolutionLedger: SelfEvolutionLedgerSummaryItem[];
}

function assertExistingTargetAuthorizedForTrack(
  projectPath: string,
  allowAdult: boolean,
  ids: { readonly unitId?: string; readonly directiveId?: string },
): {
  readonly domain: HindsightDomain;
  readonly scope: HindsightScope;
  readonly ratingScope: HindsightRatingScope;
} | null {
  const readHandle = acquireProjectHindsightDbForRead(projectPath);
  if (!readHandle) return null;
  try {
    let row:
      | { domain: HindsightDomain; scope: HindsightScope; rating_scope: HindsightRatingScope }
      | undefined;
    if (ids.unitId) {
      row = readHandle.db
        .prepare(
          'SELECT domain, scope, rating_scope FROM hs_memory_units WHERE unit_id = ? LIMIT 1',
        )
        .get(ids.unitId) as typeof row;
    } else if (ids.directiveId) {
      row = readHandle.db
        .prepare(
          'SELECT domain, scope, rating_scope FROM hs_directives WHERE directive_id = ? LIMIT 1',
        )
        .get(ids.directiveId) as typeof row;
    }
    if (!row) return null;
    if (!allowAdult && row.rating_scope === 'adult_only') {
      throw new HindsightDualTrackViolationError(
        'adult_only memories are not accessible on an all-ages rating track.',
      );
    }
    return { domain: row.domain, scope: row.scope, ratingScope: row.rating_scope };
  } finally {
    if (readHandle.owned) readHandle.db.close();
  }
}

/**
 * Backend implementation for the Level-2 deferred `record_author_opinion` tool.
 * Enforces:
 * - `00000` Showcase Sandbox Fail-Closed
 * - `execution | auto` permission mode hard lock (blocks `readonly` / `discussion` / `suggest`)
 * - Authoritative `EffectiveRatingTrack` R18/all-ages Fail-Closed isolation
 * - `assertNoSecretLeakInDto` post-condition
 */
export function handleRecordAuthorOpinionTool(
  projectPath: string,
  rawArgs: unknown,
  context: RecordAuthorOpinionToolContext = {},
): RecordAuthorOpinionToolResult {
  const trimmedPath = projectPath?.trim();
  if (!trimmedPath) {
    throw new Error('hindsight/empty-project-path');
  }

  assertNotShowcaseSandboxWrite({
    projectPath: trimmedPath,
    event: context.senderEvent ?? undefined,
  });

  const effectivePermissionMode: SessionPermissionMode = context.permissionMode ?? 'discussion';
  if (!isAuthorizedDirectWriteMode(effectivePermissionMode)) {
    throw new SecurityMiddlewareError(
      'permission-denied',
      'permission',
      `record_author_opinion requires execution or auto mode (received: ${effectivePermissionMode}).`,
      'execution-mode-required',
    );
  }

  const normalizedRaw =
    rawArgs && typeof rawArgs === 'object' && !('action' in rawArgs)
      ? { action: 'retain', ...(rawArgs as Record<string, unknown>) }
      : rawArgs;
  const parsed = recordAuthorOpinionToolArgsSchema.parse(normalizedRaw);

  const sessionTrack = resolveProjectEffectiveRatingTrack(trimmedPath, {
    readContext: context.readContext,
  });
  const parsedChapterId = 'chapterId' in parsed ? parsed.chapterId : undefined;
  const effectiveTargetChapterId = parsedChapterId ?? context.chapterId ?? undefined;
  const targetTrack = effectiveTargetChapterId
    ? resolveProjectEffectiveRatingTrack(trimmedPath, { targetChapterId: effectiveTargetChapterId })
    : sessionTrack;
  const effectiveAllowAdult = sessionTrack.allowAdult && targetTrack.allowAdult;
  const effectiveTrackRatingScope: HindsightRatingScope =
    effectiveAllowAdult &&
    (sessionTrack.ratingScope === 'adult_only' || targetTrack.ratingScope === 'adult_only')
      ? 'adult_only'
      : 'general';

  if (parsed.action === 'retain') {
    const ratingProbeText = parsed.positiveReplacement
      ? `${parsed.content}\n${parsed.positiveReplacement}`
      : parsed.content;
    const wantsAdult =
      parsed.ratingScope === 'adult_only' ||
      detectConservativeRatingScope({ text: ratingProbeText }) === 'adult_only';
    if (!effectiveAllowAdult && wantsAdult) {
      throw new HindsightDualTrackViolationError(
        'Cannot retain adult_only opinion on an all-ages project track.',
      );
    }
    const effectiveRatingScope: HindsightRatingScope =
      effectiveAllowAdult &&
      (wantsAdult ||
        (effectiveTrackRatingScope === 'adult_only' && parsed.ratingScope !== 'general'))
        ? 'adult_only'
        : 'general';
    if (effectiveRatingScope === 'adult_only' && parsed.scope === 'global') {
      throw new HindsightDualTrackViolationError(
        'adult_only memories cannot be retained into the cross-book global pool.',
      );
    }

    const retained = retainHindsightMemory(
      trimmedPath,
      {
        content: parsed.content,
        positiveReplacement: parsed.positiveReplacement ?? null,
        source: 'author_explicit',
        domain: parsed.domain,
        scope: parsed.scope,
        ratingScope: effectiveRatingScope,
        chapterId:
          parsed.scope === 'chapter' ? (parsed.chapterId ?? context.chapterId ?? null) : null,
        entityRefs: parsed.entityRefs,
        canonicalKey: parsed.canonicalKey,
        locked: parsed.locked,
        asDirective: parsed.asDirective ?? true,
        evidenceIds: context.sessionId ? [`tool:${context.sessionId}`] : [],
      },
      { globalDbPath: context.globalDbPath },
    );

    const reflected = reflectHindsightMentalModels(
      trimmedPath,
      {
        modelKeys: retained.markedDirtyModels.length > 0 ? retained.markedDirtyModels : undefined,
        ratingScopes: [effectiveRatingScope],
        includeGlobal: parsed.scope === 'global',
      },
      { globalDbPath: context.globalDbPath },
    );

    const output: RecordAuthorOpinionToolResult = {
      ok: true,
      action: 'retain',
      receiptPill: retained.receipt,
      supersededUnitIds: retained.supersededUnitIds,
      rebuiltModels: reflected.rebuiltModels.map((m) => m.modelKey),
    };
    assertNoSecretLeakInDto(output);
    notifyUI({ type: 'hindsight:changed', projectPath: trimmedPath });
    return output;
  }

  if (parsed.action === 'retract') {
    if (!parsed.unitId && !parsed.directiveId) {
      throw new Error('hindsight/retract-target-required');
    }
    const existingMeta = assertExistingTargetAuthorizedForTrack(trimmedPath, effectiveAllowAdult, {
      unitId: parsed.unitId,
      directiveId: parsed.directiveId,
    });
    if (parsed.restoreSupersededId) {
      assertExistingTargetAuthorizedForTrack(trimmedPath, effectiveAllowAdult, {
        unitId: parsed.restoreSupersededId,
      });
    }
    const retractResult = retractHindsightMemory(
      trimmedPath,
      {
        unitId: parsed.unitId,
        directiveId: parsed.directiveId,
        reason: parsed.reason,
        recordAntiRelearnTombstone: parsed.recordAntiRelearnTombstone,
        restoreSupersededId: parsed.restoreSupersededId,
      },
      { globalDbPath: context.globalDbPath },
    );
    const now = Date.now();
    const receiptPill: AuthorOpinionReceiptPill = {
      receiptId: `rcpt-retract-${parsed.unitId ?? parsed.directiveId}-${now}`,
      unitId: retractResult.retractedUnitIds[0] ?? parsed.unitId ?? parsed.directiveId ?? 'unknown',
      directiveId: retractResult.retractedDirectiveIds[0] ?? parsed.directiveId ?? null,
      domain: existingMeta?.domain ?? 'prose_style',
      scope: existingMeta?.scope ?? 'project',
      ratingScope: existingMeta?.ratingScope ?? 'general',
      source: 'author_explicit',
      summary: `已撤回 ${Math.max(retractResult.retractedUnitIds.length, retractResult.retractedDirectiveIds.length)} 条偏好规则`,
      supersededCount: 0,
      retractable: false,
      createdAtMs: now,
    };
    const output: RecordAuthorOpinionToolResult = {
      ok: true,
      action: 'retract',
      receiptPill,
      rebuiltModels: retractResult.rebuiltMentalModels,
      retractResult,
    };
    assertNoSecretLeakInDto(output);
    notifyUI({ type: 'hindsight:changed', projectPath: trimmedPath });
    return output;
  }

  // action === 'promote_scope'
  assertExistingTargetAuthorizedForTrack(trimmedPath, effectiveAllowAdult, {
    unitId: parsed.unitId,
  });
  const promoteResult = promoteScopeAndReflect(
    trimmedPath,
    {
      unitId: parsed.unitId,
      targetScope: parsed.targetScope,
      chapterId: parsed.chapterId ?? context.chapterId ?? null,
    },
    { globalDbPath: context.globalDbPath },
  );
  const now = Date.now();
  const receiptPill: AuthorOpinionReceiptPill = {
    receiptId: `rcpt-scope-${promoteResult.unit.unitId}-${now}`,
    unitId: promoteResult.unit.unitId,
    directiveId: promoteResult.directive?.directiveId ?? null,
    domain: promoteResult.unit.domain,
    scope: promoteResult.unit.scope,
    ratingScope: promoteResult.unit.ratingScope,
    source: promoteResult.unit.source,
    summary: `已调整生效范围为 ${promoteResult.unit.scope}`,
    supersededCount: 0,
    retractable: true,
    createdAtMs: now,
  };
  const output: RecordAuthorOpinionToolResult = {
    ok: true,
    action: 'promote_scope',
    receiptPill,
    rebuiltModels: promoteResult.rebuiltModels,
    promoteResult,
  };
  assertNoSecretLeakInDto(output);
  notifyUI({ type: 'hindsight:changed', projectPath: trimmedPath });
  return output;
}

/**
 * Pure read-only Hindsight facade query for `inspect_world(mode="writing_rules")` and
 * `recall_story(mode="memory")`.
 * ZERO SQLite file creation if `hindsight.sqlite` does not yet exist!
 */
export async function queryHindsightSummaryForReadFacade(
  projectPath: string,
  options: HindsightReadFacadeQueryOptions,
): Promise<HindsightReadFacadeSummary> {
  const trimmedPath = projectPath?.trim();
  const emptyBlock: CompiledAuthorOpinionsBlock = {
    markdown: '',
    charCount: 0,
    tokenEstimate: 0,
    truncated: false,
    effectiveAllowAdult: false,
    activeDirectiveIds: [],
    includedMentalModelKeys: [],
    recalledUnitIds: [],
    fromGlobalCount: 0,
    fromProjectCount: 0,
    sandboxShortCircuited: true,
  };

  if (!trimmedPath || isShowcaseSandboxTarget(trimmedPath)) {
    return {
      sandboxShortCircuited: true,
      effectiveAllowAdult: false,
      hasHindsightData: false,
      compiledBlock: emptyBlock,
      directives: [],
      mentalModels: [],
      recalledUnits: [],
      selfEvolutionLedger: [],
    };
  }

  // Unconditionally Fail-Closed clamp via main-process EffectiveRatingTrack (checks settings/writing-rules.json & project.yaml).
  const sessionTrack = resolveProjectEffectiveRatingTrack(trimmedPath, {
    readContext: options.readContext,
  });
  const targetTrack = options.chapterId
    ? resolveProjectEffectiveRatingTrack(trimmedPath, { targetChapterId: options.chapterId })
    : sessionTrack;
  const authoritativeAllowAdult =
    options.readContext !== undefined
      ? sessionTrack.allowAdult && targetTrack.allowAdult
      : targetTrack.allowAdult;
  const effectiveAllowAdult = Boolean(options.allowAdult) && authoritativeAllowAdult;

  const domains: HindsightDomain[] | undefined = Array.isArray(options.domain)
    ? [...options.domain]
    : options.domain
      ? [options.domain]
      : undefined;

  const recall = await recallHindsightMemories(
    trimmedPath,
    {
      query: options.query,
      chapterId: options.chapterId ?? null,
      presentEntityIds: options.presentEntityIds ? [...options.presentEntityIds] : undefined,
      domains,
      effectiveAllowAdult,
      topK: options.topK ?? 12,
      includeGlobal: options.includeGlobal ?? true,
      includeMentalModels: true,
      includeDirectives: true,
      maxChars: options.maxChars ?? 3200,
    },
    { globalDbPath: options.globalDbPath },
  );

  const compiledBlock = await compileEffectiveAuthorOpinionsBlock({
    projectPath: trimmedPath,
    query: options.query,
    chapterId: options.chapterId ?? null,
    presentEntityIds: options.presentEntityIds ? [...options.presentEntityIds] : undefined,
    effectiveAllowAdult,
    topK: options.topK ?? 10,
    maxChars: options.maxChars ?? 3200,
    includeGlobal: options.includeGlobal ?? true,
    globalDbPath: options.globalDbPath,
  });

  // Pure read of self-evolution ledger items (never lazily creates hindsight.sqlite)
  const selfEvolutionLedger: SelfEvolutionLedgerSummaryItem[] = [];
  const readHandle = acquireProjectHindsightDbForRead(trimmedPath);
  if (readHandle) {
    try {
      const allowedScopes = effectiveAllowAdult ? ['general', 'adult_only'] : ['general'];
      const placeholders = allowedScopes.map(() => '?').join(', ');
      const rows = readHandle.db
        .prepare(
          `SELECT * FROM hs_memory_units
           WHERE source = 'self_revision_lesson'
             AND status = 'active'
             AND rating_scope IN (${placeholders})
           ORDER BY proof_count DESC, updated_at_ms DESC
           LIMIT 30`,
        )
        .all(...allowedScopes) as Parameters<typeof rowToMemoryUnit>[0][];
      for (const row of rows) {
        const u = rowToMemoryUnit(row);
        if (domains && domains.length > 0 && !domains.includes(u.domain)) continue;
        selfEvolutionLedger.push({
          unitId: u.unitId,
          canonicalKey: u.canonicalKey,
          domain: u.domain,
          ratingScope: u.ratingScope,
          content: u.content,
          proofCount: u.proofCount,
          avgCounterfactualDelta: u.avgCounterfactualDelta ?? null,
          status: u.status,
          locked: u.locked,
          updatedAtMs: u.updatedAtMs,
        });
      }
    } finally {
      if (readHandle.owned) readHandle.db.close();
    }
  }

  const hasHindsightData =
    recall.directives.length > 0 ||
    recall.mentalModels.length > 0 ||
    recall.recalledUnits.length > 0 ||
    selfEvolutionLedger.length > 0;

  const summary: HindsightReadFacadeSummary = {
    sandboxShortCircuited: false,
    effectiveAllowAdult,
    hasHindsightData,
    compiledBlock,
    directives: recall.directives,
    mentalModels: recall.mentalModels,
    recalledUnits: recall.recalledUnits,
    selfEvolutionLedger,
  };
  assertNoSecretLeakInDto(summary);
  return summary;
}
