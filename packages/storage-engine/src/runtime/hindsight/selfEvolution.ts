import { randomUUID } from 'node:crypto';
import {
  HINDSIGHT_SOURCE_PRIORITY,
  selfRevisionLessonInputSchema,
  type AuthorOpinionReceiptPill,
  type HindsightDomain,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
  type SelfRevisionLessonInput,
  type SelfRevisionLessonResult,
} from '@closure/shared-contracts';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { reflectMentalModelsInDb } from './reflect';
import { normalizeHindsightFingerprint, redactSecretsAndPii } from './retain';
import {
  acquireGlobalHindsightDbForRead,
  computeSummaryLabel,
  dedupeTrimmedStrings,
  mapDomainToMentalModelKeys,
  markMentalModelsDirty,
  openProjectHindsightDb,
  rowToMemoryUnit,
  safeParseStringArray,
  upsertMemoryVector,
  type HindsightStoreOptions,
  type HsMemoryUnitRow,
} from './store';

export interface SelfRevisionLessonOptions extends HindsightStoreOptions {
  readonly modelSig?: string;
}

export function normalizePatternSignature(raw: string): string {
  return normalizeHindsightFingerprint(raw);
}

function inferDomainFromDefectKind(defectKind: string): HindsightDomain {
  const lower = defectKind.trim().toLowerCase();
  if (/voice|dialogue|character|ooc|persona|人设|对话|声线|口癖/.test(lower)) {
    return 'character_voice';
  }
  if (/opening|hook|chapter1|first_chapter|开篇|黄金三章|钩子/.test(lower)) {
    return 'opening_hook';
  }
  if (/world|canon|lore|timeline|continuity|设定|世界观|时间线|硬伤/.test(lower)) {
    return 'world_canon';
  }
  if (/pacing|plot|tension|structure|arc|foreshadow|节奏|情节|伏笔|张力|结构/.test(lower)) {
    return 'narrative_craft';
  }
  return 'prose_style';
}

function trimExcerpt(raw: string, maxLen = 72): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`;
}

function buildLessonContent(params: {
  defectKind: string;
  summary?: string;
  beforeExcerpt: string;
  afterExcerpt: string;
  proofCount: number;
}): string {
  const title = params.summary?.trim() || `避免「${params.defectKind}」类改稿缺陷`;
  const before = trimExcerpt(params.beforeExcerpt);
  const after = trimExcerpt(params.afterExcerpt);
  const countBadge = params.proofCount >= 2 ? `（已验证×${params.proofCount}）` : '';
  return `${title}${countBadge}｜改前：「${before}」→ 改后：「${after}」`;
}

/**
 * Autonomous Craft Self-Evolution Engine (`recordSelfRevisionLesson`).
 *
 * Accepts verified revision lessons discovered by L1-L4 judges, multi-review, or
 * revision-optimizer and applies strict graduated promotion with author sovereignty:
 * 1. Retracted fingerprint tombstone (`hs_retracted_fingerprints`) -> skip permanently.
 * 2. Unverified improvement (`verifiedImproved !== true`) -> never promote / skip.
 * 3. Active locked or higher-priority author rule conflict -> skip (never override author).
 * 4. `proof_count === 1` -> silent soft `experience` unit (no charter churn).
 * 5. `proof_count === 2` -> auto-merge & upgrade to project `observation` (`×2` + before/after contrast).
 * 6. `proof_count >= 3` & `avgCounterfactualDelta > 0` & unlocked -> mark `craft_evolution_ledger`
 *    dirty and immediately run incremental `reflect` so standing charter guides the next chapter!
 */
export function recordSelfRevisionLesson(
  projectPath: string,
  rawLesson: SelfRevisionLessonInput,
  options: SelfRevisionLessonOptions = {},
): SelfRevisionLessonResult {
  assertNotShowcaseSandboxWrite(projectPath);
  const lesson = selfRevisionLessonInputSchema.parse(rawLesson);

  const normalizedSig = normalizePatternSignature(lesson.patternSignature);
  if (!normalizedSig) {
    throw new Error('hindsight/empty-pattern-signature');
  }

  // Rule 2 (BEFORE opening/creating any DB): must be empirically verified AND have strictly positive delta
  if (lesson.verifiedImproved !== true || lesson.counterfactualDelta <= 0) {
    return {
      outcome: 'skipped_unverified',
      unit: null,
      proofCount: 0,
      avgCounterfactualDelta: lesson.counterfactualDelta,
      rebuiltModels: [],
      receipt: null,
    };
  }

  const domain: HindsightDomain = lesson.domain ?? inferDomainFromDefectKind(lesson.defectKind);
  const ratingScope: HindsightRatingScope = lesson.ratingScope ?? 'general';
  const canonicalKey = `self_evo:${normalizedSig}`;
  const selfPriority = HINDSIGHT_SOURCE_PRIORITY.self_revision_lesson;

  // Pure-read check on existing cross-book global DB (NEVER lazily creates globalDb or projectDb)
  const globalRead = acquireGlobalHindsightDbForRead(options.globalDbPath, {
    busyTimeoutMs: options.busyTimeoutMs,
  });
  try {
    if (globalRead) {
      const globalTombstone = globalRead.db
        .prepare(
          'SELECT fingerprint FROM hs_retracted_fingerprints WHERE fingerprint = ? OR fingerprint = ? LIMIT 1',
        )
        .get(normalizedSig, lesson.patternSignature.trim());
      if (globalTombstone) {
        return {
          outcome: 'skipped_retracted_fingerprint',
          unit: null,
          proofCount: 0,
          avgCounterfactualDelta: 0,
          rebuiltModels: [],
          receipt: null,
        };
      }
      const globalLockedDir = globalRead.db
        .prepare(
          `SELECT directive_id FROM hs_directives
           WHERE status = 'active'
             AND rating_scope = 'general'
             AND (canonical_key = ? OR canonical_key = ?)
             AND (locked = 1 OR priority > ?)
           LIMIT 1`,
        )
        .get(canonicalKey, normalizedSig, selfPriority);
      const globalLockedUnit = globalRead.db
        .prepare(
          `SELECT unit_id FROM hs_memory_units
           WHERE status = 'active'
             AND rating_scope = 'general'
             AND (canonical_key = ? OR pattern_signature = ?)
             AND (
               locked = 1
               OR source IN ('author_explicit', 'opening_arena_feedback', 'author_edit_diff')
             )
           LIMIT 1`,
        )
        .get(canonicalKey, normalizedSig);
      if (globalLockedDir || globalLockedUnit) {
        return {
          outcome: 'skipped_locked_conflict',
          unit: null,
          proofCount: 0,
          avgCounterfactualDelta: 0,
          rebuiltModels: [],
          receipt: null,
        };
      }
    }
  } finally {
    globalRead?.dispose();
  }

  const db = openProjectHindsightDb(projectPath, { busyTimeoutMs: options.busyTimeoutMs });

  // Rule 1: Retracted fingerprint tombstone -> permanently skip (never re-learn!)
  const tombstone = db
    .prepare(
      'SELECT fingerprint FROM hs_retracted_fingerprints WHERE fingerprint = ? OR fingerprint = ? LIMIT 1',
    )
    .get(normalizedSig, lesson.patternSignature.trim());
  if (tombstone) {
    return {
      outcome: 'skipped_retracted_fingerprint',
      unit: null,
      proofCount: 0,
      avgCounterfactualDelta: 0,
      rebuiltModels: [],
      receipt: null,
    };
  }

  // Rule 6 (Hard Priority Invariant): Author explicit / higher-priority or locked rules ALWAYS win.
  // When ratingScope === 'adult_only', also guard against locked/author 'general' rules in the same project.
  const conflictScopesJson = JSON.stringify(
    ratingScope === 'adult_only' ? ['general', 'adult_only'] : ['general'],
  );

  const conflictingDir = db
    .prepare(
      `SELECT directive_id, priority, locked, source
       FROM hs_directives
       WHERE status = 'active'
         AND rating_scope IN (SELECT value FROM json_each(?))
         AND (canonical_key = ? OR canonical_key = ?)
         AND (locked = 1 OR priority > ?)
       LIMIT 1`,
    )
    .get(conflictScopesJson, canonicalKey, normalizedSig, selfPriority);

  const conflictingUnit = db
    .prepare(
      `SELECT unit_id, source, locked
       FROM hs_memory_units
       WHERE status = 'active'
         AND rating_scope IN (SELECT value FROM json_each(?))
         AND (canonical_key = ? OR pattern_signature = ?)
         AND (
           locked = 1
           OR source IN ('author_explicit', 'opening_arena_feedback', 'author_edit_diff')
         )
       LIMIT 1`,
    )
    .get(conflictScopesJson, canonicalKey, normalizedSig);

  if (conflictingDir || conflictingUnit) {
    return {
      outcome: 'skipped_locked_conflict',
      unit: null,
      proofCount: 0,
      avgCounterfactualDelta: 0,
      rebuiltModels: [],
      receipt: null,
    };
  }

  // Redact PII / secrets before persisting excerpts
  const cleanBefore = redactSecretsAndPii(lesson.beforeExcerpt).text;
  const cleanAfter = redactSecretsAndPii(lesson.afterExcerpt).text;
  const cleanSummary = lesson.summary ? redactSecretsAndPii(lesson.summary).text : undefined;
  const cleanReplacement = lesson.positiveReplacement
    ? redactSecretsAndPii(lesson.positiveReplacement.trim()).text
    : trimExcerpt(cleanAfter, 120);

  const now = Date.now();
  const incomingEntities = dedupeTrimmedStrings(lesson.entityRefs);
  const incomingEvidence = lesson.evidenceId?.trim() ? [lesson.evidenceId.trim()] : [];
  const chapterId = lesson.chapterId?.trim() || null;

  const existingRow = db
    .prepare(
      `SELECT * FROM hs_memory_units
       WHERE status = 'active'
         AND source = 'self_revision_lesson'
         AND rating_scope = ?
         AND pattern_signature = ?
       ORDER BY updated_at_ms DESC
       LIMIT 1`,
    )
    .get(ratingScope, normalizedSig) as HsMemoryUnitRow | undefined;

  if (existingRow && Number(existingRow.locked) === 1) {
    return {
      outcome: 'skipped_locked_conflict',
      unit: null,
      proofCount: Number(existingRow.proof_count) || 1,
      avgCounterfactualDelta: Number(existingRow.avg_counterfactual_delta ?? 0),
      rebuiltModels: [],
      receipt: null,
    };
  }

  let unitId: string;
  let nextProofCount: number;
  let nextAvgDelta: number;
  let outcome: SelfRevisionLessonResult['outcome'];
  let shouldReflectCharter = false;

  const tx = db.transaction(() => {
    if (!existingRow) {
      // Proof 1: silent soft experience
      unitId = `hsu_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      nextProofCount = 1;
      nextAvgDelta = lesson.counterfactualDelta;
      outcome = 'recorded_experience';
      const content = buildLessonContent({
        defectKind: lesson.defectKind,
        summary: cleanSummary,
        beforeExcerpt: cleanBefore,
        afterExcerpt: cleanAfter,
        proofCount: 1,
      });

      db.prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, chapter_id,
           entity_refs_json, canonical_key, content, positive_replacement, status,
           proof_count, confidence, evidence_ids_json, superseded_by, locked,
           pattern_signature, avg_counterfactual_delta, created_at_ms, updated_at_ms
         ) VALUES (?, 'experience', 'self_revision_lesson', ?, 'project', ?, ?, ?, ?, ?, ?, 'active', 1, 0.45, ?, NULL, 0, ?, ?, ?, ?)`,
      ).run(
        unitId,
        domain,
        ratingScope,
        chapterId,
        JSON.stringify(incomingEntities),
        canonicalKey,
        content,
        cleanReplacement,
        JSON.stringify(incomingEvidence),
        normalizedSig,
        nextAvgDelta,
        now,
        now,
      );

      if (lesson.embedding && lesson.embedding.length > 0) {
        upsertMemoryVector(db, unitId, lesson.embedding, options.modelSig ?? '');
      }
      return;
    }

    // Proof 2+: merge & upgrade into observation
    unitId = existingRow.unit_id;
    const prevCount = Math.max(1, Number(existingRow.proof_count) || 1);
    const prevAvg =
      typeof existingRow.avg_counterfactual_delta === 'number' &&
      Number.isFinite(existingRow.avg_counterfactual_delta)
        ? existingRow.avg_counterfactual_delta
        : 0;
    nextProofCount = prevCount + 1;
    nextAvgDelta = Number(
      ((prevAvg * prevCount + lesson.counterfactualDelta) / nextProofCount).toFixed(6),
    );

    const mergedEntities = dedupeTrimmedStrings([
      ...safeParseStringArray(existingRow.entity_refs_json),
      ...incomingEntities,
    ]);
    const mergedEvidence = dedupeTrimmedStrings([
      ...safeParseStringArray(existingRow.evidence_ids_json),
      ...incomingEvidence,
    ]);
    const nextConfidence = Number(Math.min(0.95, 0.5 + nextProofCount * 0.12).toFixed(4));
    const content = buildLessonContent({
      defectKind: lesson.defectKind,
      summary: cleanSummary,
      beforeExcerpt: cleanBefore,
      afterExcerpt: cleanAfter,
      proofCount: nextProofCount,
    });

    db.prepare(
      `UPDATE hs_memory_units
       SET fact_type = 'observation',
           domain = ?,
           chapter_id = COALESCE(?, chapter_id),
           entity_refs_json = ?,
           content = ?,
           positive_replacement = ?,
           proof_count = ?,
           confidence = ?,
           evidence_ids_json = ?,
           avg_counterfactual_delta = ?,
           updated_at_ms = ?
       WHERE unit_id = ?`,
    ).run(
      domain,
      chapterId,
      JSON.stringify(mergedEntities),
      content,
      cleanReplacement,
      nextProofCount,
      nextConfidence,
      JSON.stringify(mergedEvidence),
      nextAvgDelta,
      now,
      unitId,
    );

    if (lesson.embedding && lesson.embedding.length > 0) {
      upsertMemoryVector(db, unitId, lesson.embedding, options.modelSig ?? '');
    }

    if (nextProofCount >= 3 && nextAvgDelta > 0) {
      shouldReflectCharter = true;
      outcome = 'promoted_charter';
      const dirtyKeys = mapDomainToMentalModelKeys(domain, 'self_revision_lesson');
      markMentalModelsDirty(db, dirtyKeys, ratingScope);
    } else {
      outcome = 'promoted_observation';
    }
  });

  tx();

  const rebuiltModels: HindsightMentalModelKey[] = [];
  if (shouldReflectCharter) {
    const targetModels = mapDomainToMentalModelKeys(domain, 'self_revision_lesson');
    const reflected = reflectMentalModelsInDb(db, {
      modelKeys: targetModels,
      ratingScopes: [ratingScope],
      forceRebuild: false,
    });
    for (const model of reflected.rebuiltModels) {
      rebuiltModels.push(model.modelKey);
    }
  }

  const finalRow = db
    .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
    .get(unitId!) as HsMemoryUnitRow;
  const unit = rowToMemoryUnit(finalRow);

  const receipt: AuthorOpinionReceiptPill = {
    receiptId: `hsr_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    unitId: unit.unitId,
    directiveId: null,
    domain: unit.domain,
    scope: unit.scope,
    ratingScope: unit.ratingScope,
    source: unit.source,
    summary: computeSummaryLabel(unit.content),
    supersededCount: 0,
    retractable: true,
    createdAtMs: now,
  };

  return {
    outcome: outcome!,
    unit,
    proofCount: nextProofCount!,
    avgCounterfactualDelta: nextAvgDelta!,
    rebuiltModels: [...new Set(rebuiltModels)],
    receipt,
  };
}
