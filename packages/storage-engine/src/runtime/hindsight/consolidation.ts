import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type Database from 'better-sqlite3';
import {
  HINDSIGHT_SOURCE_PRIORITY,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightMemoryUnit,
  type HindsightMentalModelKey,
  type HindsightPromoteScopeInput,
  type HindsightPromoteScopeResult,
  type HindsightRatingScope,
} from '@closure/shared-contracts';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  HindsightDualTrackViolationError,
  HindsightLockedConflictError,
  HindsightRetractedTombstoneError,
  normalizeHindsightFingerprint,
} from './retain';
import {
  dedupeTrimmedStrings,
  isGlobalHindsightDbOpen,
  mapDomainToMentalModelKeys,
  markMentalModelsDirty,
  openGlobalHindsightDb,
  openProjectHindsightDb,
  resolveGlobalHindsightDbPath,
  rowToDirective,
  rowToMemoryUnit,
  safeParseStringArray,
  type HindsightStoreOptions,
  type HsDirectiveRow,
  type HsMemoryUnitRow,
  type HsMentalModelRow,
} from './store';

export interface ConsolidatedCluster {
  readonly canonicalKey: string;
  readonly domain: HindsightDomain;
  readonly ratingScope: HindsightRatingScope;
  readonly primaryUnit: HindsightMemoryUnit;
  readonly supportingUnitIds: readonly string[];
  readonly totalProofCount: number;
  readonly highestPriority: number;
  readonly entityRefs: readonly string[];
  readonly positiveReplacement: string | null;
}

/**
 * Consolidate fragmented active units and self-revision observations for a target
 * Mental Model + RatingScope into deduplicated, priority-ordered clusters.
 *
 * Enforces author sovereignty: `author_explicit` > `opening_arena_feedback` >
 * `author_edit_diff` > `self_revision_lesson` > `system_reflect`.
 */
export function consolidateUnitsForMentalModel(
  db: Database.Database,
  modelKey: HindsightMentalModelKey,
  ratingScope: HindsightRatingScope,
): ConsolidatedCluster[] {
  let rows: HsMemoryUnitRow[];

  if (modelKey === 'craft_evolution_ledger') {
    // Only include verified self-revision observations that reached promotion threshold (>= 3 proofs, positive avg delta)
    // or explicitly marked observation with proof_count >= 2 when promoted.
    rows = db
      .prepare(
        `SELECT * FROM hs_memory_units
         WHERE status = 'active'
           AND rating_scope = ?
           AND source = 'self_revision_lesson'
           AND fact_type = 'observation'
           AND proof_count >= 3
           AND COALESCE(avg_counterfactual_delta, 0) > 0
         ORDER BY proof_count DESC, avg_counterfactual_delta DESC, updated_at_ms DESC
         LIMIT 120`,
      )
      .all(ratingScope) as HsMemoryUnitRow[];
  } else {
    const domains = domainsForMentalModelKey(modelKey);
    const domainsJson = JSON.stringify(domains);
    rows = db
      .prepare(
        `SELECT * FROM hs_memory_units
         WHERE status = 'active'
           AND rating_scope = ?
           AND domain IN (SELECT value FROM json_each(?))
           AND (
             source != 'self_revision_lesson'
             OR (fact_type = 'observation' AND proof_count >= 3 AND COALESCE(avg_counterfactual_delta, 0) > 0)
           )
         ORDER BY updated_at_ms DESC
         LIMIT 200`,
      )
      .all(ratingScope, domainsJson) as HsMemoryUnitRow[];
  }

  const units = rows.map(rowToMemoryUnit);
  const byKey = new Map<string, HindsightMemoryUnit[]>();
  for (const u of units) {
    const bucketKey = `${u.domain}::${u.canonicalKey}`;
    const list = byKey.get(bucketKey);
    if (list) {
      list.push(u);
    } else {
      byKey.set(bucketKey, [u]);
    }
  }

  const clusters: ConsolidatedCluster[] = [];
  for (const group of byKey.values()) {
    group.sort((a, b) => {
      const lockDiff = Number(b.locked) - Number(a.locked);
      if (lockDiff !== 0) return lockDiff;
      const prioDiff =
        (HINDSIGHT_SOURCE_PRIORITY[b.source] ?? 0) - (HINDSIGHT_SOURCE_PRIORITY[a.source] ?? 0);
      if (prioDiff !== 0) return prioDiff;
      const proofDiff = b.proofCount - a.proofCount;
      if (proofDiff !== 0) return proofDiff;
      return b.updatedAtMs - a.updatedAtMs;
    });

    const primary = group[0]!;
    const supportingUnitIds = group.map((u) => u.unitId);
    const totalProofCount = group.reduce((acc, u) => acc + u.proofCount, 0);
    const entityRefs = dedupeTrimmedStrings(group.flatMap((u) => u.entityRefs));
    const positiveReplacement =
      primary.positiveReplacement ??
      group.find((u) => u.positiveReplacement)?.positiveReplacement ??
      null;

    clusters.push({
      canonicalKey: primary.canonicalKey,
      domain: primary.domain,
      ratingScope,
      primaryUnit: primary,
      supportingUnitIds,
      totalProofCount,
      highestPriority: HINDSIGHT_SOURCE_PRIORITY[primary.source] ?? 0,
      entityRefs,
      positiveReplacement,
    });
  }

  clusters.sort((a, b) => {
    const lockDiff = Number(b.primaryUnit.locked) - Number(a.primaryUnit.locked);
    if (lockDiff !== 0) return lockDiff;
    const prioDiff = b.highestPriority - a.highestPriority;
    if (prioDiff !== 0) return prioDiff;
    const proofDiff = b.totalProofCount - a.totalProofCount;
    if (proofDiff !== 0) return proofDiff;
    return b.primaryUnit.updatedAtMs - a.primaryUnit.updatedAtMs;
  });

  return clusters;
}

export function domainsForMentalModelKey(modelKey: HindsightMentalModelKey): HindsightDomain[] {
  switch (modelKey) {
    case 'prose_charter':
      return ['prose_style', 'global_habit'];
    case 'narrative_craft_charter':
      return ['narrative_craft', 'opening_hook', 'world_canon', 'author_taste'];
    case 'character_voice_charter':
      return ['character_voice'];
    case 'craft_evolution_ledger':
      return ['prose_style', 'narrative_craft', 'character_voice', 'opening_hook', 'global_habit'];
  }
}

/**
 * Promote or demote a memory unit's scope (`chapter` <-> `project` <-> `global`).
 *
 * Dual-track Fail-Closed boundary:
 * - An `adult_only` memory is STRICTLY FORBIDDEN from promoting to `global`
 *   (throws `HindsightDualTrackViolationError`), preventing cross-book leakage
 *   into any all-ages project.
 */
export function promoteHindsightScope(
  projectPath: string,
  input: HindsightPromoteScopeInput,
  options: HindsightStoreOptions & {
    readonly allowOverwriteLocked?: boolean;
    readonly rebuildDirtyModels?: (
      db: Database.Database,
      modelKeys: readonly HindsightMentalModelKey[],
      ratingScope: HindsightRatingScope,
    ) => HindsightMentalModelKey[];
  } = {},
): HindsightPromoteScopeResult {
  assertNotShowcaseSandboxWrite(projectPath);
  const projectDb = openProjectHindsightDb(projectPath, { busyTimeoutMs: options.busyTimeoutMs });
  const row = projectDb
    .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
    .get(input.unitId) as HsMemoryUnitRow | undefined;

  if (!row) {
    throw new Error(`hindsight/unit-not-found:${input.unitId}`);
  }
  if (row.status !== 'active') {
    throw new Error(`hindsight/cannot-promote-inactive-unit:${input.unitId}`);
  }

  if (input.targetScope === 'global' && row.rating_scope === 'adult_only') {
    throw new HindsightDualTrackViolationError(
      'Cannot promote an adult_only memory to the cross-book global pool.',
    );
  }

  const now = Date.now();
  const nextChapterId =
    input.targetScope === 'chapter' ? input.chapterId?.trim() || row.chapter_id || null : null;
  const affectedModels = mapDomainToMentalModelKeys(row.domain, row.source);
  const sourceAuthority = HINDSIGHT_SOURCE_PRIORITY[row.source] ?? 0;

  let promotedToGlobal = false;
  let globalDb: Database.Database | null = null;
  const globalDirtyModels = new Set<HindsightMentalModelKey>();

  // Step 1: When promoting to `global`, validate & write `globalDb` BEFORE mutating `projectDb`
  // so any lock/priority/tombstone rejection leaves `projectDb.scope` completely untouched.
  if (input.targetScope === 'global') {
    if (row.rating_scope !== 'general') {
      throw new HindsightDualTrackViolationError();
    }
    globalDb = openGlobalHindsightDb(options.globalDbPath, {
      busyTimeoutMs: options.busyTimeoutMs,
      callerProjectPath: projectPath,
    });
    const linkedDirective = projectDb
      .prepare("SELECT * FROM hs_directives WHERE unit_id = ? AND status = 'active' LIMIT 1")
      .get(row.unit_id) as HsDirectiveRow | undefined;

    globalDb.transaction(() => {
      // Check tombstones for non-author_explicit units
      if (row.source !== 'author_explicit') {
        const fpCandidates = dedupeTrimmedStrings([
          row.pattern_signature ?? '',
          row.pattern_signature ? normalizeHindsightFingerprint(row.pattern_signature) : '',
          row.canonical_key,
          normalizeHindsightFingerprint(row.canonical_key),
          row.canonical_key.startsWith('self_evo:')
            ? normalizeHindsightFingerprint(row.canonical_key.slice('self_evo:'.length))
            : '',
        ]);
        if (fpCandidates.length > 0) {
          const hit = globalDb!
            .prepare(
              `SELECT fingerprint FROM hs_retracted_fingerprints
               WHERE fingerprint IN (SELECT value FROM json_each(?))
               LIMIT 1`,
            )
            .get(JSON.stringify(fpCandidates)) as { fingerprint: string } | undefined;
          if (hit) {
            throw new HindsightRetractedTombstoneError(hit.fingerprint);
          }
        }
      }

      // Check existing global active units & directives for lock or higher-priority author sovereignty
      const conflictingGlobalUnits = globalDb!
        .prepare(
          `SELECT unit_id, source, locked, domain FROM hs_memory_units
           WHERE status = 'active'
             AND domain = ?
             AND canonical_key = ?
             AND unit_id != ?`,
        )
        .all(row.domain, row.canonical_key, row.unit_id) as Array<{
        unit_id: string;
        source: HindsightMemoryUnit['source'];
        locked: number;
        domain: HindsightDomain;
      }>;

      const conflictingGlobalDirs = globalDb!
        .prepare(
          `SELECT directive_id, source, locked, priority, domain FROM hs_directives
           WHERE status = 'active'
             AND domain = ?
             AND canonical_key = ?
             AND (unit_id IS NULL OR unit_id != ?)`,
        )
        .all(row.domain, row.canonical_key, row.unit_id) as Array<{
        directive_id: string;
        source: HindsightDirective['source'];
        locked: number;
        priority: number;
        domain: HindsightDomain;
      }>;

      const blockedIds: string[] = [];
      for (const u of conflictingGlobalUnits) {
        const isLocked = Number(u.locked) === 1 && options.allowOverwriteLocked !== true;
        const isHigherAuthor = (HINDSIGHT_SOURCE_PRIORITY[u.source] ?? 0) > sourceAuthority;
        if (isLocked || isHigherAuthor) blockedIds.push(u.unit_id);
      }
      for (const d of conflictingGlobalDirs) {
        const isLocked = Number(d.locked) === 1 && options.allowOverwriteLocked !== true;
        const isHigherAuthor = (HINDSIGHT_SOURCE_PRIORITY[d.source] ?? 0) > sourceAuthority;
        if (isLocked || isHigherAuthor) blockedIds.push(d.directive_id);
      }
      if (blockedIds.length > 0) {
        throw new HindsightLockedConflictError(blockedIds);
      }

      // Supersede allowed conflicting global units
      globalDb!
        .prepare(
          `UPDATE hs_memory_units
           SET status = 'superseded', superseded_by = ?, updated_at_ms = ?
           WHERE status = 'active' AND domain = ? AND canonical_key = ? AND unit_id != ?`,
        )
        .run(row.unit_id, now, row.domain, row.canonical_key, row.unit_id);

      globalDb!
        .prepare(
          `INSERT INTO hs_memory_units (
             unit_id, fact_type, source, domain, scope, rating_scope, chapter_id,
             entity_refs_json, canonical_key, content, positive_replacement, status,
             proof_count, confidence, evidence_ids_json, superseded_by, locked,
             pattern_signature, avg_counterfactual_delta, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, 'global', 'general', NULL, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?, ?, ?, ?)
           ON CONFLICT(unit_id) DO UPDATE SET
             scope = 'global',
             content = excluded.content,
             positive_replacement = excluded.positive_replacement,
             status = 'active',
             proof_count = excluded.proof_count,
             confidence = excluded.confidence,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          row.unit_id,
          row.fact_type,
          row.source,
          row.domain,
          row.entity_refs_json,
          row.canonical_key,
          row.content,
          row.positive_replacement,
          row.proof_count,
          row.confidence,
          row.evidence_ids_json,
          row.locked,
          row.pattern_signature,
          row.avg_counterfactual_delta,
          row.created_at_ms,
          now,
        );

      if (linkedDirective) {
        const globalDirId =
          linkedDirective.directive_id || `hsd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        globalDb!
          .prepare(
            `UPDATE hs_directives
             SET status = 'superseded', superseded_by = ?, updated_at_ms = ?
             WHERE status = 'active' AND domain = ? AND canonical_key = ? AND directive_id != ?`,
          )
          .run(
            globalDirId,
            now,
            linkedDirective.domain,
            linkedDirective.canonical_key,
            globalDirId,
          );

        globalDb!
          .prepare(
            `INSERT INTO hs_directives (
               directive_id, unit_id, domain, scope, rating_scope, chapter_id,
               entity_refs_json, canonical_key, content, positive_replacement,
               source, priority, status, superseded_by, locked, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, 'global', 'general', NULL, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)
             ON CONFLICT(directive_id) DO UPDATE SET
               scope = 'global',
               content = excluded.content,
               positive_replacement = excluded.positive_replacement,
               status = 'active',
               priority = excluded.priority,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(
            globalDirId,
            row.unit_id,
            linkedDirective.domain,
            linkedDirective.entity_refs_json,
            linkedDirective.canonical_key,
            linkedDirective.content,
            linkedDirective.positive_replacement,
            linkedDirective.source,
            linkedDirective.priority,
            linkedDirective.locked,
            linkedDirective.created_at_ms,
            now,
          );
      }

      const vec = projectDb
        .prepare(
          'SELECT embedding_blob, embedding_dim, model_sig FROM hs_memory_vectors WHERE unit_id = ?',
        )
        .get(row.unit_id) as
        | { embedding_blob: Buffer; embedding_dim: number; model_sig: string }
        | undefined;
      if (vec) {
        globalDb!
          .prepare(
            `INSERT INTO hs_memory_vectors (unit_id, embedding_blob, embedding_dim, model_sig, updated_at_ms)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(unit_id) DO UPDATE SET
               embedding_blob = excluded.embedding_blob,
               embedding_dim = excluded.embedding_dim,
               model_sig = excluded.model_sig,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(row.unit_id, vec.embedding_blob, vec.embedding_dim, vec.model_sig, now);
      }

      for (const mk of affectedModels) globalDirtyModels.add(mk);
      for (const u of conflictingGlobalUnits) {
        for (const mk of mapDomainToMentalModelKeys(u.domain, u.source)) globalDirtyModels.add(mk);
      }
      markMentalModelsDirty(globalDb!, [...globalDirtyModels], 'general');
    })();

    promotedToGlobal = true;
  } else if (row.scope === 'global') {
    // Demotion (`global` -> `project`/`chapter`): deactivate stale mirror in existing global DB
    // and mark every citing global Mental Model dirty so zero ghost clauses remain cross-book.
    const globalPath = resolveGlobalHindsightDbPath(options.globalDbPath);
    if (isGlobalHindsightDbOpen(options.globalDbPath) || existsSync(globalPath)) {
      globalDb = openGlobalHindsightDb(options.globalDbPath, {
        busyTimeoutMs: options.busyTimeoutMs,
        callerProjectPath: projectPath,
      });
      globalDb.transaction(() => {
        globalDb!
          .prepare(
            "UPDATE hs_memory_units SET status = 'retracted', updated_at_ms = ? WHERE unit_id = ?",
          )
          .run(now, row.unit_id);
        globalDb!
          .prepare(
            "UPDATE hs_directives SET status = 'retracted', updated_at_ms = ? WHERE unit_id = ?",
          )
          .run(now, row.unit_id);

        for (const mk of affectedModels) globalDirtyModels.add(mk);
        const allGlobalModels = globalDb!
          .prepare('SELECT * FROM hs_mental_models')
          .all() as HsMentalModelRow[];
        for (const m of allGlobalModels) {
          const basedOn = safeParseStringArray(m.based_on_unit_ids_json);
          if (basedOn.includes(row.unit_id)) {
            globalDirtyModels.add(m.model_key);
          }
        }
        if (globalDirtyModels.size > 0) {
          markMentalModelsDirty(globalDb!, [...globalDirtyModels], 'general');
        }
      })();
    }
  }

  // Step 2: Mutate `projectDb` only after global validation/write succeeded
  projectDb.transaction(() => {
    projectDb
      .prepare(
        `UPDATE hs_memory_units
         SET scope = ?, chapter_id = ?, updated_at_ms = ?
         WHERE unit_id = ?`,
      )
      .run(input.targetScope, nextChapterId, now, row.unit_id);

    projectDb
      .prepare(
        `UPDATE hs_directives
         SET scope = ?, chapter_id = ?, updated_at_ms = ?
         WHERE unit_id = ? AND status = 'active'`,
      )
      .run(input.targetScope, nextChapterId, now, row.unit_id);

    markMentalModelsDirty(projectDb, affectedModels, row.rating_scope);
  })();

  const rebuiltModels: HindsightMentalModelKey[] = [];
  if (options.rebuildDirtyModels) {
    rebuiltModels.push(...options.rebuildDirtyModels(projectDb, affectedModels, row.rating_scope));
    if (globalDb && globalDirtyModels.size > 0) {
      options.rebuildDirtyModels(globalDb, [...globalDirtyModels], 'general');
    }
  }

  const updatedUnitRow = projectDb
    .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
    .get(row.unit_id) as HsMemoryUnitRow;
  const updatedDirRow = projectDb
    .prepare("SELECT * FROM hs_directives WHERE unit_id = ? AND status = 'active' LIMIT 1")
    .get(row.unit_id) as HsDirectiveRow | undefined;

  const directive: HindsightDirective | null = updatedDirRow ? rowToDirective(updatedDirRow) : null;

  return {
    unit: rowToMemoryUnit(updatedUnitRow),
    directive,
    promotedToGlobal,
    rebuiltModels: [...new Set(rebuiltModels)],
  };
}
