import { existsSync } from 'node:fs';
import type Database from 'better-sqlite3';
import {
  HINDSIGHT_SOURCE_PRIORITY,
  hindsightRetractInputSchema,
  type HindsightDirective,
  type HindsightMemoryUnit,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
  type HindsightRetractInput,
  type HindsightRetractResult,
} from '@closure/shared-contracts';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { reflectMentalModelsInDb } from './reflect';
import { HindsightLockedConflictError, isSameScopeConflictTarget } from './retain';
import { normalizePatternSignature } from './selfEvolution';
import {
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

export interface RetractOptions extends HindsightStoreOptions {
  /** Also check and retract matching IDs in the global author DB if it exists. Default: true. */
  readonly includeGlobal?: boolean;
}

export interface RestoreSupersededResult {
  readonly restoredUnit: HindsightMemoryUnit;
  readonly restoredDirective: HindsightDirective | null;
  readonly displacedUnitIds: string[];
  readonly displacedDirectiveIds: string[];
  readonly rebuiltMentalModels: HindsightMentalModelKey[];
}

function retractInSingleDb(
  db: Database.Database,
  input: HindsightRetractInput,
): HindsightRetractResult {
  const now = Date.now();
  const retractedUnitIds = new Set<string>();
  const retractedDirectiveIds = new Set<string>();
  const recordedFingerprints = new Set<string>();
  const restoredUnitIds = new Set<string>();
  const restoredDirectiveIds = new Set<string>();
  const dirtyPairs = new Map<
    string,
    { modelKey: HindsightMentalModelKey; ratingScope: HindsightRatingScope }
  >();

  const addDirtyPair = (modelKey: HindsightMentalModelKey, ratingScope: HindsightRatingScope) => {
    dirtyPairs.set(`${modelKey}::${ratingScope}`, { modelKey, ratingScope });
  };

  db.transaction(() => {
    const unitRowsToRetract: HsMemoryUnitRow[] = [];
    const dirRowsToRetract: HsDirectiveRow[] = [];

    if (input.unitId) {
      const u = db.prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?').get(input.unitId) as
        | HsMemoryUnitRow
        | undefined;
      if (u) unitRowsToRetract.push(u);

      const linkedDirs = db
        .prepare('SELECT * FROM hs_directives WHERE unit_id = ?')
        .all(input.unitId) as HsDirectiveRow[];
      dirRowsToRetract.push(...linkedDirs);
    }

    if (input.directiveId) {
      const d = db
        .prepare('SELECT * FROM hs_directives WHERE directive_id = ?')
        .get(input.directiveId) as HsDirectiveRow | undefined;
      if (d) {
        if (!dirRowsToRetract.some((x) => x.directive_id === d.directive_id)) {
          dirRowsToRetract.push(d);
        }
        if (d.unit_id && !unitRowsToRetract.some((u) => u.unit_id === d.unit_id)) {
          const backingUnit = db
            .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
            .get(d.unit_id) as HsMemoryUnitRow | undefined;
          if (backingUnit) unitRowsToRetract.push(backingUnit);
        }
      }
    }

    const retractUnitStmt = db.prepare(
      `UPDATE hs_memory_units
       SET status = 'retracted', updated_at_ms = ?
       WHERE unit_id = ?`,
    );
    const retractDirStmt = db.prepare(
      `UPDATE hs_directives
       SET status = 'retracted', updated_at_ms = ?
       WHERE directive_id = ?`,
    );
    const insertTombstoneStmt = db.prepare(
      `INSERT OR REPLACE INTO hs_retracted_fingerprints (
         fingerprint, source_unit_id, reason, created_at_ms
       ) VALUES (?, ?, ?, ?)`,
    );

    for (const u of unitRowsToRetract) {
      retractUnitStmt.run(now, u.unit_id);
      retractedUnitIds.add(u.unit_id);

      // Record anti-relearn tombstone for AI self-revision lessons (or explicit request)
      const shouldTombstone =
        input.recordAntiRelearnTombstone === true ||
        (input.recordAntiRelearnTombstone !== false && u.source === 'self_revision_lesson');
      if (shouldTombstone) {
        const rawFp =
          u.pattern_signature?.trim() ||
          (u.canonical_key.startsWith('self_evo:')
            ? u.canonical_key.slice('self_evo:'.length)
            : u.canonical_key);
        const normFp = normalizePatternSignature(rawFp);
        if (normFp) {
          insertTombstoneStmt.run(normFp, u.unit_id, input.reason ?? 'author_retracted', now);
          recordedFingerprints.add(normFp);
        }
      }

      for (const mk of mapDomainToMentalModelKeys(u.domain, u.source)) {
        addDirtyPair(mk, u.rating_scope);
      }
    }

    for (const d of dirRowsToRetract) {
      retractDirStmt.run(now, d.directive_id);
      retractedDirectiveIds.add(d.directive_id);
      for (const mk of mapDomainToMentalModelKeys(d.domain, d.source)) {
        addDirtyPair(mk, d.rating_scope);
      }
    }

    // Scan ALL Mental Models whose `based_on_unit_ids_json` references any retracted unitId
    if (retractedUnitIds.size > 0) {
      const allModels = db.prepare('SELECT * FROM hs_mental_models').all() as HsMentalModelRow[];
      for (const model of allModels) {
        const basedOn = safeParseStringArray(model.based_on_unit_ids_json);
        if (basedOn.some((id) => retractedUnitIds.has(id))) {
          addDirtyPair(model.model_key, model.rating_scope);
        }
      }
    }

    // Optional conflict-timeline restoration in the same atomic transaction
    if (input.restoreSupersededId) {
      const priorUnit = db
        .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
        .get(input.restoreSupersededId) as HsMemoryUnitRow | undefined;
      if (priorUnit && priorUnit.status === 'superseded') {
        const retractedScopes = new Set<HindsightRatingScope>([
          ...unitRowsToRetract.map((u) => u.rating_scope),
          ...dirRowsToRetract.map((d) => d.rating_scope),
        ]);
        if (retractedScopes.size > 0 && !retractedScopes.has(priorUnit.rating_scope)) {
          throw new Error(`hindsight/restore-rating-scope-mismatch:${priorUnit.unit_id}`);
        }

        // Reject reactivation if an active conflicting unit or directive still occupies the same scope slot
        const activeUnitConflicts = (
          db
            .prepare(
              `SELECT * FROM hs_memory_units
               WHERE status = 'active'
                 AND domain = ?
                 AND rating_scope = ?
                 AND canonical_key = ?
                 AND unit_id != ?`,
            )
            .all(
              priorUnit.domain,
              priorUnit.rating_scope,
              priorUnit.canonical_key,
              priorUnit.unit_id,
            ) as HsMemoryUnitRow[]
        ).filter((u) =>
          isSameScopeConflictTarget(u.scope, u.chapter_id, priorUnit.scope, priorUnit.chapter_id),
        );

        const activeDirConflicts = (
          db
            .prepare(
              `SELECT * FROM hs_directives
               WHERE status = 'active'
                 AND domain = ?
                 AND rating_scope = ?
                 AND canonical_key = ?
                 AND (unit_id IS NULL OR unit_id != ?)`,
            )
            .all(
              priorUnit.domain,
              priorUnit.rating_scope,
              priorUnit.canonical_key,
              priorUnit.unit_id,
            ) as HsDirectiveRow[]
        ).filter((d) =>
          isSameScopeConflictTarget(d.scope, d.chapter_id, priorUnit.scope, priorUnit.chapter_id),
        );

        if (activeUnitConflicts.length > 0 || activeDirConflicts.length > 0) {
          throw new HindsightLockedConflictError([
            ...activeUnitConflicts.map((u) => u.unit_id),
            ...activeDirConflicts.map((d) => d.directive_id),
          ]);
        }

        db.prepare(
          `UPDATE hs_memory_units
           SET status = 'active', superseded_by = NULL, updated_at_ms = ?
           WHERE unit_id = ?`,
        ).run(now, priorUnit.unit_id);
        restoredUnitIds.add(priorUnit.unit_id);
        for (const mk of mapDomainToMentalModelKeys(priorUnit.domain, priorUnit.source)) {
          addDirtyPair(mk, priorUnit.rating_scope);
        }

        const priorDirs = db
          .prepare("SELECT * FROM hs_directives WHERE unit_id = ? AND status = 'superseded'")
          .all(priorUnit.unit_id) as HsDirectiveRow[];
        for (const pd of priorDirs) {
          db.prepare(
            `UPDATE hs_directives
             SET status = 'active', superseded_by = NULL, updated_at_ms = ?
             WHERE directive_id = ?`,
          ).run(now, pd.directive_id);
          restoredDirectiveIds.add(pd.directive_id);
        }
      }
    }

    // Mark every affected (model_key, rating_scope) dirty in SQLite
    const byScope = new Map<HindsightRatingScope, HindsightMentalModelKey[]>();
    for (const pair of dirtyPairs.values()) {
      const list = byScope.get(pair.ratingScope);
      if (list) list.push(pair.modelKey);
      else byScope.set(pair.ratingScope, [pair.modelKey]);
    }
    for (const [scope, keys] of byScope.entries()) {
      markMentalModelsDirty(db, keys, scope);
    }
  })();

  // Synchronously rebuild every dirty Mental Model to purge derived clauses immediately
  const rebuiltModels = new Set<HindsightMentalModelKey>();
  for (const pair of dirtyPairs.values()) {
    const res = reflectMentalModelsInDb(db, {
      modelKeys: [pair.modelKey],
      ratingScopes: [pair.ratingScope],
      forceRebuild: true,
    });
    for (const m of res.rebuiltModels) {
      rebuiltModels.add(m.modelKey);
    }
  }

  return {
    retractedUnitIds: [...retractedUnitIds],
    retractedDirectiveIds: [...retractedDirectiveIds],
    recordedFingerprints: [...recordedFingerprints],
    rebuiltMentalModels: [...rebuiltModels],
    restoredUnitIds: [...restoredUnitIds],
    restoredDirectiveIds: [...restoredDirectiveIds],
  };
}

/**
 * Retract any memory unit or directive with surgical self-healing:
 * 1. Atomically marks matching units & directives `status = 'retracted'`.
 * 2. Records anti-relearn tombstones in `hs_retracted_fingerprints` for AI self-revision lessons.
 * 3. Scans `hs_mental_models.based_on_unit_ids_json`, marks all affected models dirty, and
 *    immediately rebuilds them so ZERO ghost clauses survive.
 * 4. Optionally restores a previously superseded opinion in the same transaction.
 */
export function retractHindsightMemory(
  projectPath: string,
  rawInput: HindsightRetractInput,
  options: RetractOptions = {},
): HindsightRetractResult {
  assertNotShowcaseSandboxWrite(projectPath);
  const input = hindsightRetractInputSchema.parse(rawInput);
  if (!input.unitId && !input.directiveId) {
    throw new Error('hindsight/retract-requires-unit-or-directive-id');
  }

  const projectDb = openProjectHindsightDb(projectPath, { busyTimeoutMs: options.busyTimeoutMs });
  const projectRes = retractInSingleDb(projectDb, input);

  const checkGlobal = options.includeGlobal !== false;
  const globalPath = resolveGlobalHindsightDbPath(options.globalDbPath);
  if (!checkGlobal || (!isGlobalHindsightDbOpen(options.globalDbPath) && !existsSync(globalPath))) {
    return projectRes;
  }

  const globalDb = openGlobalHindsightDb(options.globalDbPath, {
    busyTimeoutMs: options.busyTimeoutMs,
    callerProjectPath: projectPath,
  });
  const globalRes = retractInSingleDb(globalDb, input);

  return {
    retractedUnitIds: [...new Set([...projectRes.retractedUnitIds, ...globalRes.retractedUnitIds])],
    retractedDirectiveIds: [
      ...new Set([...projectRes.retractedDirectiveIds, ...globalRes.retractedDirectiveIds]),
    ],
    recordedFingerprints: [
      ...new Set([...projectRes.recordedFingerprints, ...globalRes.recordedFingerprints]),
    ],
    rebuiltMentalModels: [
      ...new Set([...projectRes.rebuiltMentalModels, ...globalRes.rebuiltMentalModels]),
    ],
    restoredUnitIds: [...new Set([...projectRes.restoredUnitIds, ...globalRes.restoredUnitIds])],
    restoredDirectiveIds: [
      ...new Set([...projectRes.restoredDirectiveIds, ...globalRes.restoredDirectiveIds]),
    ],
  };
}

export interface RestoreSupersededOptions extends HindsightStoreOptions {
  /** Must be explicitly true to displace a locked active successor rule. */
  readonly allowOverwriteLocked?: boolean;
}

/**
 * One-click rollback along a conflict-evolution (`supersedes`) timeline:
 * reactivates a previously superseded memory unit (and its directive) while
 * cleanly displacing the active same-scope successor rule and rebuilding all
 * citing standing Mental Models (zero ghost clauses).
 */
export function restoreSupersededHindsightMemory(
  projectPath: string,
  targetUnitId: string,
  options: RestoreSupersededOptions = {},
): RestoreSupersededResult {
  assertNotShowcaseSandboxWrite(projectPath);
  const db = openProjectHindsightDb(projectPath, { busyTimeoutMs: options.busyTimeoutMs });
  const target = db.prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?').get(targetUnitId) as
    | HsMemoryUnitRow
    | undefined;

  if (!target) {
    throw new Error(`hindsight/unit-not-found:${targetUnitId}`);
  }
  if (target.status !== 'superseded') {
    throw new Error(`hindsight/unit-not-superseded:${targetUnitId}:${target.status}`);
  }

  const now = Date.now();
  const displacedUnitIds: string[] = [];
  const displacedDirectiveIds: string[] = [];
  const dirtyPairs = new Map<
    string,
    { modelKey: HindsightMentalModelKey; ratingScope: HindsightRatingScope }
  >();
  const addDirtyPair = (modelKey: HindsightMentalModelKey, ratingScope: HindsightRatingScope) => {
    dirtyPairs.set(`${modelKey}::${ratingScope}`, { modelKey, ratingScope });
  };
  for (const mk of mapDomainToMentalModelKeys(target.domain, target.source)) {
    addDirtyPair(mk, target.rating_scope);
  }

  const targetAuthority = HINDSIGHT_SOURCE_PRIORITY[target.source] ?? 0;

  db.transaction(() => {
    // Displace ONLY same-scope active units with the same canonical_key (or explicit superseder)
    const rawActiveConflictUnits = db
      .prepare(
        `SELECT * FROM hs_memory_units
         WHERE status = 'active'
           AND domain = ?
           AND rating_scope = ?
           AND (canonical_key = ? OR unit_id = ?)
           AND unit_id != ?`,
      )
      .all(
        target.domain,
        target.rating_scope,
        target.canonical_key,
        target.superseded_by ?? '',
        target.unit_id,
      ) as HsMemoryUnitRow[];

    const activeConflictUnits = rawActiveConflictUnits.filter((row) =>
      isSameScopeConflictTarget(row.scope, row.chapter_id, target.scope, target.chapter_id),
    );

    const rawActiveCanonicalDirs = db
      .prepare(
        `SELECT * FROM hs_directives
         WHERE status = 'active'
           AND domain = ?
           AND rating_scope = ?
           AND canonical_key = ?
           AND (unit_id IS NULL OR unit_id != ?)`,
      )
      .all(
        target.domain,
        target.rating_scope,
        target.canonical_key,
        target.unit_id,
      ) as HsDirectiveRow[];

    const activeCanonicalDirs = rawActiveCanonicalDirs.filter((d) =>
      isSameScopeConflictTarget(d.scope, d.chapter_id, target.scope, target.chapter_id),
    );

    // Collect linked directives on displaced units for unified lock/authority checks
    const linkedDirsById = new Map<string, HsDirectiveRow>();
    for (const d of activeCanonicalDirs) {
      linkedDirsById.set(d.directive_id, d);
    }
    for (const row of activeConflictUnits) {
      const linked = db
        .prepare("SELECT * FROM hs_directives WHERE unit_id = ? AND status = 'active'")
        .all(row.unit_id) as HsDirectiveRow[];
      for (const d of linked) {
        if (isSameScopeConflictTarget(d.scope, d.chapter_id, target.scope, target.chapter_id)) {
          linkedDirsById.set(d.directive_id, d);
        }
      }
    }

    // Enforce lock & higher-priority author sovereignty before displacing any successor
    const blockedIds: string[] = [];
    for (const u of activeConflictUnits) {
      const isLockedProtected = Number(u.locked) === 1 && options.allowOverwriteLocked !== true;
      const isHigherAuthor = (HINDSIGHT_SOURCE_PRIORITY[u.source] ?? 0) > targetAuthority;
      if (isLockedProtected || isHigherAuthor) {
        blockedIds.push(u.unit_id);
      }
    }
    for (const d of linkedDirsById.values()) {
      const isLockedProtected = Number(d.locked) === 1 && options.allowOverwriteLocked !== true;
      const isHigherAuthor = (HINDSIGHT_SOURCE_PRIORITY[d.source] ?? 0) > targetAuthority;
      if (isLockedProtected || isHigherAuthor) {
        blockedIds.push(d.directive_id);
      }
    }
    if (blockedIds.length > 0) {
      throw new HindsightLockedConflictError(blockedIds);
    }

    const displaceUnitStmt = db.prepare(
      `UPDATE hs_memory_units
       SET status = 'superseded', superseded_by = ?, updated_at_ms = ?
       WHERE unit_id = ?`,
    );
    const displaceDirStmt = db.prepare(
      `UPDATE hs_directives
       SET status = 'superseded', superseded_by = ?, updated_at_ms = ?
       WHERE directive_id = ?`,
    );

    for (const row of activeConflictUnits) {
      displaceUnitStmt.run(target.unit_id, now, row.unit_id);
      displacedUnitIds.push(row.unit_id);
      for (const mk of mapDomainToMentalModelKeys(row.domain, row.source)) {
        addDirtyPair(mk, row.rating_scope);
      }
    }
    for (const d of linkedDirsById.values()) {
      displaceDirStmt.run(target.unit_id, now, d.directive_id);
      displacedDirectiveIds.push(d.directive_id);
      for (const mk of mapDomainToMentalModelKeys(d.domain, d.source)) {
        addDirtyPair(mk, d.rating_scope);
      }
    }

    // Scan ALL Mental Models citing any displaced unitId so zero ghost clauses survive
    if (displacedUnitIds.length > 0) {
      const displacedSet = new Set(displacedUnitIds);
      const allModels = db.prepare('SELECT * FROM hs_mental_models').all() as HsMentalModelRow[];
      for (const model of allModels) {
        const basedOn = safeParseStringArray(model.based_on_unit_ids_json);
        if (basedOn.some((id) => displacedSet.has(id))) {
          addDirtyPair(model.model_key, model.rating_scope);
        }
      }
    }

    // Reactivate the target unit and its linked directive
    db.prepare(
      `UPDATE hs_memory_units
       SET status = 'active', superseded_by = NULL, updated_at_ms = ?
       WHERE unit_id = ?`,
    ).run(now, target.unit_id);

    db.prepare(
      `UPDATE hs_directives
       SET status = 'active', superseded_by = NULL, updated_at_ms = ?
       WHERE unit_id = ? AND status = 'superseded'`,
    ).run(now, target.unit_id);

    const byScope = new Map<HindsightRatingScope, HindsightMentalModelKey[]>();
    for (const pair of dirtyPairs.values()) {
      const list = byScope.get(pair.ratingScope);
      if (list) list.push(pair.modelKey);
      else byScope.set(pair.ratingScope, [pair.modelKey]);
    }
    for (const [scope, keys] of byScope.entries()) {
      markMentalModelsDirty(db, keys, scope);
    }
  })();

  const rebuiltModels = new Set<HindsightMentalModelKey>();
  for (const pair of dirtyPairs.values()) {
    const reflected = reflectMentalModelsInDb(db, {
      modelKeys: [pair.modelKey],
      ratingScopes: [pair.ratingScope],
      forceRebuild: true,
    });
    for (const m of reflected.rebuiltModels) {
      rebuiltModels.add(m.modelKey);
    }
  }

  const restoredRow = db
    .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
    .get(target.unit_id) as HsMemoryUnitRow;
  const restoredDirRow = db
    .prepare("SELECT * FROM hs_directives WHERE unit_id = ? AND status = 'active' LIMIT 1")
    .get(target.unit_id) as HsDirectiveRow | undefined;

  return {
    restoredUnit: rowToMemoryUnit(restoredRow),
    restoredDirective: restoredDirRow ? rowToDirective(restoredDirRow) : null,
    displacedUnitIds,
    displacedDirectiveIds,
    rebuiltMentalModels: [...rebuiltModels],
  };
}
